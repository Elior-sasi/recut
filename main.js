// Recut - main process
const { app, BrowserWindow, session, ipcMain, desktopCapturer, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');

app.setAppUserModelId('il.eliorsasi.recut');
// one bad reply from a device must not freeze the whole app behind an error box
process.on('uncaughtException', e => console.error('uncaught:', e));
process.on('unhandledRejection', e => console.error('unhandled rejection:', e));
const bg = require('./background');

// one Recut at a time - a second launch (desktop icon, wake timer) just shows the running one
if (!app.requestSingleInstanceLock()) { app.quit(); }
let mainWin = null, bgApi = null;
app.on('second-instance', (_e, argv) => {
  if (bgApi && bgApi.gcalArgv && bgApi.gcalArgv(argv)) return; // Google's sign-in coming back (custom scheme)
  if (argv.includes('--wake')) return; // woken for a recording - stay in the background
  if (bgApi) bgApi.show();
});

/* ---------- ffmpeg location ---------- */
function ffmpegPath() {
  if (process.env.RECUT_FFMPEG) return process.env.RECUT_FFMPEG;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const packed = path.join(process.resourcesPath || '', 'ffmpeg', exe);
  if (fs.existsSync(packed)) return packed;
  const dev = path.join(__dirname, 'resources', 'ffmpeg', exe);
  if (process.platform === 'win32' && fs.existsSync(dev)) return dev;
  return 'ffmpeg'; // dev on Linux/macOS: system ffmpeg
}
const FF = ffmpegPath();

/* temp workspace for the engine (replaces the in-browser virtual FS) */
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'recut-'));
const safe = n => {
  const b = path.basename(String(n));
  if (!b || b === '.' || b === '..') throw new Error('bad name');
  return path.join(WORK, b);
};
function cleanup() { try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (_) {} }

/* ---------- encoder capability probe ---------- */
let capsPromise = null;
function runQuick(args, ms = 20000) {
  return new Promise(res => {
    execFile(FF, args, { timeout: ms, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => res({ ok: !err, out: String(stdout || '') + String(stderr || '') }));
  });
}
async function probeCaps() {
  const list = await runQuick(['-hide_banner', '-encoders']);
  const has = n => new RegExp('\\s' + n + '\\s').test(list.out);
  // a listed NVENC encoder can still fail without an NVIDIA GPU/driver - test a tiny encode
  const works = async enc => {
    if (!has(enc)) return false;
    const r = await runQuick(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'color=black:s=256x256:d=0.2', '-c:v', enc, '-f', 'null', '-']);
    return r.ok;
  };
  const [h264n, hevcn, av1n] = [await works('h264_nvenc'), await works('hevc_nvenc'), await works('av1_nvenc')];
  return {
    ok: list.ok,
    h264: h264n ? 'h264_nvenc' : 'libx264',
    hevc: hevcn ? 'hevc_nvenc' : (has('libx265') ? 'libx265' : null),
    av1: av1n ? 'av1_nvenc' : (has('libsvtav1') ? 'libsvtav1' : null),
    gpu: h264n || hevcn || av1n
  };
}

/* ---------- running jobs ---------- */
const procs = new Map();
let nextJob = 1;
function parseTime(s) {
  const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : null;
}
function targetLength(args) {
  // -t LEN, or -to END minus -ss START, when given for the output
  const iT = args.lastIndexOf('-t');
  if (iT >= 0 && args[iT + 1]) return parseFloat(args[iT + 1]);
  const iTo = args.indexOf('-to'), iSs = args.indexOf('-ss');
  if (iTo >= 0) return parseFloat(args[iTo + 1]) - (iSs >= 0 ? parseFloat(args[iSs + 1]) : 0);
  return null;
}

function setupIpc() {
  // where the page's save folder is on disk: Electron no longer gives a path for files read through the folder handle,
  // so find the folder by its name + a few of its files (name and size), and remember it (userData/outdir.json)
  // "save to Drive" deletes the local copy after the upload - by path, inside the save folder only (2.12: files in the
  // series sub-folders stayed because the folder handle only knew the top folder)
  ipcMain.handle('fs:delUploaded', (_e, file) => {
    try {
      let root = ''; try { root = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'outdir.json'), 'utf8')).path || ''; } catch (_) {}
      const f = path.resolve(String(file || ''));
      if (!root || !/\.(mp4|m4v|mov|mkv|webm)$/i.test(f) || !f.toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep)) return { ok: false, err: 'outside' };
      if (fs.existsSync(f)) fs.unlinkSync(f);
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('fs:locateDir', (_e, name, probes) => {
    const ok = d => { try { return (probes || []).length > 0 && probes.every(p => { const st = fs.statSync(path.join(d, p.rel)); return st.isFile() && (!p.size || st.size === p.size); }); } catch (_) { return false; } };
    const memo = path.join(app.getPath('userData'), 'outdir.json');
    let saved = ''; try { saved = JSON.parse(fs.readFileSync(memo, 'utf8')).path || ''; } catch (_) {}
    const home = app.getPath('home'), cands = [saved];
    for (const k of ['videos', 'documents', 'desktop', 'downloads', 'music', 'pictures']) { try { cands.push(app.getPath(k)); } catch (_) {} }
    const roots = [home, path.join(home, 'OneDrive'), ...(fs.existsSync(home) ? fs.readdirSync(home).filter(n => /^OneDrive/i.test(n)).map(n => path.join(home, n)) : [])];
    for (const r of roots) { cands.push(path.join(r, name)); try { for (const n of fs.readdirSync(r)) cands.push(path.join(r, n, name)); } catch (_) {} }
    for (const drv of 'CDEFGH') cands.push(drv + ':\\' + name);
    const hit = cands.find(d => d && path.basename(d).toLowerCase() === String(name).toLowerCase() && ok(d));
    if (hit && hit !== saved) try { fs.writeFileSync(memo, JSON.stringify({ path: hit })); } catch (_) {}
    return hit || '';
  });
  // the save folder's permission doesn't survive a restart and asking for it needs a click: a call from here counts as one,
  // so the page can get it back by itself (phone library, scheduled recordings, uploads after a restart)
  // a re-recorded episode takes the broken one's place (same name, no "(2)") - only video files, both must exist
  ipcMain.handle('fs:replace', (_e, newPath, oldPath) => {
    try {
      const vid = /\.(mp4|m4v|mov|mkv|webm)$/i;
      if (!vid.test(newPath) || !vid.test(oldPath) || !fs.existsSync(newPath)) return { ok: false, err: 'missing' };
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      fs.renameSync(newPath, oldPath);
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('fs:regrant', e => e.sender.executeJavaScript('window.__recutRegrant ? window.__recutRegrant() : "none"', true).catch(err => 'err ' + (err && err.message)));
  ipcMain.handle('ff:caps', () => (capsPromise = capsPromise || probeCaps()));
  ipcMain.handle('ff:put', (_e, name, chunk, append) => {
    const p = safe(name);
    if (append) fs.appendFileSync(p, Buffer.from(chunk)); else fs.writeFileSync(p, Buffer.from(chunk));
    return true;
  });
  ipcMain.handle('ff:size', (_e, name) => fs.statSync(safe(name)).size);
  ipcMain.handle('ff:read', (_e, name, off, len) => {
    const fd = fs.openSync(safe(name), 'r');
    try {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, off);
      return new Uint8Array(buf.buffer, buf.byteOffset, n);
    } finally { fs.closeSync(fd); }
  });
  ipcMain.handle('ff:del', (_e, name) => { try { fs.unlinkSync(safe(name)); } catch (_) {} return true; });
  // series/episode/title + poster written into a saved MP4 (players like Infuse / Plex / VLC show them); in place, stream copy
  ipcMain.handle('ff:tag', async (_e, file, tags, posterUrl) => {
    try {
      if (!/\.(mp4|m4v|mov)$/i.test(file) || !fs.existsSync(file)) return { ok: false, err: 'לא MP4' };
      let cover = '';
      if (posterUrl && /^https:\/\/image\.tmdb\.org\//.test(posterUrl)) {
        cover = path.join(WORK, 'cover-' + Date.now() + '.jpg');
        const buf = await new Promise((res, rej) => require('https').get(posterUrl, r => { if (r.statusCode !== 200) { r.resume(); return rej(new Error('poster ' + r.statusCode)); } const ch = []; r.on('data', c => ch.push(c)); r.on('end', () => res(Buffer.concat(ch))); }).on('error', rej)).catch(() => null);
        if (buf && buf.length > 1000) fs.writeFileSync(cover, buf); else cover = '';
      }
      const tmp = file.replace(/(\.[^.]+)$/, '.tagging$1');
      const args = ['-hide_banner', '-nostdin', '-y', '-i', file];
      if (cover) args.push('-i', cover, '-map', '0', '-map', '1', '-disposition:v:1', 'attached_pic');
      else args.push('-map', '0');
      args.push('-c', 'copy', '-map_metadata', '0');
      for (const [k, v] of Object.entries(tags || {})) if (v != null && v !== '') args.push('-metadata', k + '=' + String(v).slice(0, 300));
      args.push('-movflags', '+faststart', tmp);
      const code = await new Promise(res => { const p = spawn(FF, args, { windowsHide: true }); p.on('error', () => res(1)); p.on('close', res); });
      if (cover) try { fs.unlinkSync(cover); } catch (_) {}
      if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < fs.statSync(file).size * 0.9) { try { fs.unlinkSync(tmp); } catch (_) {} return { ok: false, err: 'ffmpeg ' + code }; }
      fs.renameSync(tmp, file);
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // a saved episode checked (Elior 1.12, after episode 28 came out silent): length, silence and black, at low cost -
  // video keyframes only (scaled to 64x36), the whole audio track
  ipcMain.handle('ff:check', async (_e, file) => {
    try {
      if (!fs.existsSync(file)) return { ok: false, err: 'missing' };
      const run = args => new Promise(res => { let out = ''; const p = spawn(FF, ['-hide_banner', '-nostdin', ...args], { windowsHide: true }); p.stderr.on('data', d => { out += d.toString(); if (out.length > 4e6) out = out.slice(-2e6); }); p.on('error', () => res('')); p.on('close', () => res(out)); });
      const a = await run(['-vn', '-i', file, '-af', 'silencedetect=n=-55dB:d=5', '-f', 'null', '-']);
      const v = await run(['-skip_frame', 'nokey', '-an', '-i', file, '-vf', 'scale=64:36,blackdetect=d=5:pix_th=0.10', '-f', 'null', '-']);
      const dm = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(a || v); const dur = dm ? +dm[1] * 3600 + +dm[2] * 60 + +dm[3] : 0;
      let sil = 0, silMax = 0, open = null;
      for (const m of a.matchAll(/silence_(start|end): ([\d.]+)(?: \| silence_duration: ([\d.]+))?/g)) {
        if (m[1] === 'start') open = +m[2]; else { const d = +m[3]; sil += d; silMax = Math.max(silMax, d); open = null; }
      }
      if (open != null && dur) { const d = dur - open; sil += d; silMax = Math.max(silMax, d); }
      let blk = 0; for (const m of v.matchAll(/black_duration:([\d.]+)/g)) blk += +m[1];
      const hasAudio = /Stream #.*Audio/.test(a);
      return { ok: true, dur, sil, silMax, blk, hasAudio };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // the end of a saved episode (Elior 2.12: 57/64 ended with ~3s of STING+'s show page): black breaks in the last 30s
  // (every frame, 64x36) + a PNG of the picture after the last break, for OCR in the page
  ipcMain.handle('ff:tail', async (_e, file) => {
    try {
      if (!fs.existsSync(file)) return { ok: false, err: 'missing' };
      const run = (args, bin) => new Promise(res => { let out = ''; const ch = []; const p = spawn(FF, ['-hide_banner', '-nostdin', ...args], { windowsHide: true }); if (bin) p.stdout.on('data', d => ch.push(d)); p.stderr.on('data', d => { out += d.toString(); if (out.length > 2e6) out = out.slice(-1e6); }); p.on('error', () => res(bin ? null : '')); p.on('close', () => res(bin ? Buffer.concat(ch) : out)); });
      const pr = await run(['-i', file]);
      const dm = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(pr); const dur = dm ? +dm[1] * 3600 + +dm[2] * 60 + +dm[3] : 0;
      if (!dur) return { ok: false, err: 'no duration' };
      const from = Math.max(0, dur - 30);
      const v = await run(['-ss', String(from), '-an', '-i', file, '-vf', 'scale=64:36,blackdetect=d=0.08:pix_th=0.10', '-f', 'null', '-']);
      const blacks = [];
      for (const m of v.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)) blacks.push({ s: from + +m[1], e: from + +m[2] });
      const last = blacks.filter(b => b.e < dur - 0.5).pop();
      const at = last ? Math.min(dur - 0.6, last.e + 1.5) : dur - 1;
      const img = await run(['-ss', String(Math.max(0, at)), '-i', file, '-frames:v', '1', '-vf', 'scale=1280:-2', '-f', 'image2pipe', '-c:v', 'png', '-'], true);
      return { ok: true, dur, blacks, at, png: img && img.length > 100 ? 'data:image/png;base64,' + img.toString('base64') : '' };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // cut a saved file at t seconds (stream copy, in place) - only when the result is long enough
  // pieces of one broadcast recorded on both sides of a capture card that dropped out (Elior 2.12): joined into one file,
  // stream copy, in the same folder; the pieces stay until the page deletes them
  ipcMain.handle('ff:join', async (_e, files, out) => {
    try {
      const vid = /\.(mp4|m4v|mov|mkv|webm)$/i;
      if (!Array.isArray(files) || files.length < 2 || !vid.test(out) || !files.every(f => vid.test(f) && fs.existsSync(f))) return { ok: false, err: 'bad' };
      const dir = path.dirname(out); if (!files.every(f => path.dirname(f) === dir) || fs.existsSync(out)) return { ok: false, err: 'bad' };
      const list = path.join(WORK, 'join-' + Date.now() + '.txt');
      fs.writeFileSync(list, files.map(f => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n'));
      const code = await new Promise(res => { const p = spawn(FF, ['-hide_banner', '-nostdin', '-f', 'concat', '-safe', '0', '-i', list, '-map', '0', '-c', 'copy', '-movflags', '+faststart', out], { windowsHide: true }); p.on('close', c => res(c)); p.on('error', () => res(1)); });
      try { fs.unlinkSync(list); } catch (_) {}
      const sum = files.reduce((a, f) => a + fs.statSync(f).size, 0);
      if (code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < sum * 0.9) { try { fs.unlinkSync(out); } catch (_) {} return { ok: false, err: 'ffmpeg ' + code }; }
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('ff:trimEnd', async (_e, file, t) => {
    try {
      if (!/\.(mp4|m4v|mov|mkv)$/i.test(file) || !fs.existsSync(file) || !(t > 60)) return { ok: false, err: 'bad' };
      const tmp = file.replace(/(\.[^.]+)$/, '.trim$1');
      const code = await new Promise(res => { const p = spawn(FF, ['-hide_banner', '-nostdin', '-y', '-i', file, '-map', '0', '-c', 'copy', '-t', String(t), '-map_metadata', '0', '-movflags', '+faststart', tmp], { windowsHide: true }); p.on('error', () => res(1)); p.on('close', res); });
      if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < fs.statSync(file).size * 0.8) { try { fs.unlinkSync(tmp); } catch (_) {} return { ok: false, err: 'ffmpeg ' + code }; }
      fs.renameSync(tmp, file);
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('ff:cancel', (_e, id) => { const p = procs.get(id); if (p) p.kill(); return true; });

  ipcMain.handle('ff:exec', (e, args) => new Promise(resolve => {
    const id = nextJob++;
    const wc = e.sender;
    const want = targetLength(args);
    let dur = want;
    const p = spawn(FF, ['-hide_banner', '-nostdin', '-y', ...args.map(String)],
      { cwd: WORK, windowsHide: true });
    procs.set(id, p);
    let buf = '';
    p.stderr.on('data', d => {
      buf += d.toString();
      const lines = buf.split(/\r|\n/);
      buf = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        if (!wc.isDestroyed()) wc.send('ff:log', line);
        if (dur == null) { const m = /Duration:\s*([\d:.]+)/.exec(line); if (m) dur = parseTime(m[1]); }
        const t = /time=\s*([\d:.]+)/.exec(line);
        if (t && dur) {
          const pr = Math.max(0, Math.min(1, parseTime(t[1]) / dur));
          if (!wc.isDestroyed()) wc.send('ff:progress', pr);
        }
      }
    });
    p.on('error', err => { procs.delete(id); if (!wc.isDestroyed()) wc.send('ff:log', String(err)); resolve(1); });
    p.on('close', code => {
      procs.delete(id);
      if (buf && !wc.isDestroyed()) wc.send('ff:log', buf);
      if (!wc.isDestroyed()) wc.send('ff:progress', 1);
      resolve(code == null ? 1 : code);
    });
  }));

  ipcMain.handle('app:version', () => { try { return require('./package.json').version; } catch { return app.getVersion(); } });
  ipcMain.handle('app:openExternal', (_e, url) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
  });
}

/* ---------- recording indicator: icon turns white with a blinking red dot ---------- */
const ICON_DIR = path.join(__dirname, 'build', 'icons');
const img = n => nativeImage.createFromPath(path.join(ICON_DIR, n + '.png'));
function reducedMotion() {
  try { const { systemPreferences } = require('electron'); return !!systemPreferences.getAnimationSettings().prefersReducedMotion; } catch (_) { return false; }
}

function webContentsOf(req) {
  const w = BrowserWindow.getAllWindows().find(x => x.webContents.mainFrame === req.frame.top);
  return (w || BrowserWindow.getAllWindows()[0]).webContents;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600,
    show: false,
    backgroundColor: '#1d1d1d',
    title: 'Recut',
    icon: path.join(__dirname, 'build', 'icons', 'normal.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false // keep recording timers accurate when minimized
    }
  });
  win.removeMenu();

  const icons = { normal: img('normal'), on: img('rec_on'), off: img('rec_off'), badge: img('badge') };
  let blink = null;
  win.on('page-title-updated', (ev, title) => {
    const rec = /^🔴/.test(title);
    if (rec === !!win.__rec) return;
    win.__rec = rec;
    clearInterval(blink); blink = null;
    if (rec) {
      win.setIcon(icons.on);
      if (process.platform === 'win32') win.setOverlayIcon(icons.badge, 'מקליט'); // also shows when the app is pinned
      if (!reducedMotion()) {
        let on = true;
        blink = setInterval(() => { on = !on; if (!win.isDestroyed()) win.setIcon(on ? icons.on : icons.off); }, 700);
      }
    } else {
      win.setIcon(icons.normal);
      if (process.platform === 'win32') win.setOverlayIcon(null, '');
    }
  });
  win.on('closed', () => clearInterval(blink));

  // links open in the real browser, not inside Recut
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (ev, url) => {
    if (!url.startsWith('file://')) { ev.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); }
  });

  win.loadFile(path.join(__dirname, 'app', 'index.html'));
  win.once('ready-to-show', () => { if (!(bgApi && bgApi.startHidden)) win.show(); });
  win.webContents.on('did-finish-load', () => setTimeout(() => win.webContents.executeJavaScript('window.__recutRegrant ? window.__recutRegrant() : "none"', true).catch(() => {}), 800));
  if (process.env.RECUT_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
  return win;
}

app.whenReady().then(() => {
  const ses = session.defaultSession;
  // the app only ever loads its own local page - allow camera/mic/screen/folder access without prompts
  const allowed = new Set(['media', 'display-capture', 'fileSystem', 'fullscreen', 'clipboard-sanitized-write', 'mediaKeySystem']);
  ses.setPermissionRequestHandler((wc, perm, cb, details) => {
    const local = (details && (details.requestingUrl || '')).startsWith('file://');
    cb(local && allowed.has(perm));
  });
  ses.setPermissionCheckHandler((wc, perm, origin) => allowed.has(perm));
  ses.setDevicePermissionHandler(() => true);

  // screen recording: let the user pick a screen or a window (with thumbnails) inside Recut
  let pickSeq = 0;
  ses.setDisplayMediaRequestHandler(async (req, cb) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false
      });
      if (process.env.RECUT_DEBUG) console.log('picker: sources', sources.length);
      const wc = req.frame && req.frame.top ? webContentsOf(req) : BrowserWindow.getAllWindows()[0].webContents;
      const own = BrowserWindow.getAllWindows().map(w => w.getMediaSourceId());
      const list = sources
        .filter(s => !own.includes(s.id)) // never offer Recut's own window
        .map(s => ({ id: s.id, name: s.name, screen: s.id.startsWith('screen:'), thumb: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL() }));

      const token = ++pickSeq;
      const choice = await new Promise(resolve => {
        const h = (_e, t, c) => { if (t === token) { ipcMain.removeListener('pick-source-reply', h); resolve(c); } };
        ipcMain.on('pick-source-reply', h);
        if (process.env.RECUT_DEBUG) console.log('picker: sending', list.length);
        wc.send('pick-source', token, list);
      });
      const src = choice && sources.find(s => s.id === choice.id);
      if (!src) { cb({}); return; }
      const grant = { video: src };
      if (choice.audio && process.platform === 'win32') grant.audio = 'loopback'; // system sound
      cb(grant);
    } catch (err) { console.error('display picker failed:', err); cb({}); }
  });

  setupIpc();
  bgApi = bg.setup(() => mainWin, path.join(__dirname, 'build', 'icons'));
  const win = createWindow();
  mainWin = win;
  bgApi.hookWindow(win);
  setupUpdates(win);
});

/* ---------- self-update from GitHub releases (public repo - no token needed) ---------- */
function setupUpdates(win) {
  if (!app.isPackaged) return;
  let updater;
  try { updater = require('electron-updater').autoUpdater; } catch (_) { return; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true; // a downloaded update installs the next time Recut closes
  const send = (ch, v) => { if (!win.isDestroyed()) win.webContents.send(ch, v); };
  updater.on('update-downloaded', info => send('update-ready', info.version));
  updater.on('error', err => console.warn('update check failed:', err && err.message));
  ipcMain.handle('update:install', () => {
    if (win.__rec) return false; // never restart in the middle of a recording
    setImmediate(() => updater.quitAndInstall(true, true));
    return true;
  });
  const check = () => updater.checkForUpdates().catch(() => {});
  ipcMain.handle('update:check', () => { check(); return true; });
  setTimeout(check, 8000);
  setInterval(check, 20 * 60 * 1000); // a new version is found within ~20 minutes, no restart needed
}

app.on('window-all-closed', () => { for (const p of procs.values()) { try { p.kill(); } catch (_) {} } cleanup(); app.quit(); });
app.on('before-quit', cleanup);
