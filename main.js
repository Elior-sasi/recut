// Recut - main process
const { app, BrowserWindow, session, ipcMain, desktopCapturer, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');

app.setAppUserModelId('il.eliorsasi.recut');
// one bad reply from a device must not freeze the whole app behind an error box
const recFiles = new Map(); // recordings being written straight to disk (rec:*)
const closeRecFiles = () => { for (const [id, r] of recFiles) { try { fs.fsyncSync(r.fd); } catch (_) {} try { fs.closeSync(r.fd); } catch (_) {} recFiles.delete(id); } };
let wd = null; // the guard (watchdog.js): crash log, reload + resume
const mainErr = (what, e) => { console.error(what + ':', e); try { if (wd) wd.log(what, { err: String((e && e.stack) || e).slice(0, 1500) }); } catch (_) {} };
process.on('uncaughtException', e => mainErr('main-uncaught', e));
process.on('unhandledRejection', e => mainErr('main-rejection', e));
const bg = require('./background');

// one Recut at a time - a second launch (desktop icon, wake timer) just shows the running one
// (6.12 live: a second launch still ran the whole start - the guard read the first one's alive.json, logged a false
// "app-died" and counted a crash - so it leaves at once and nothing below starts in it)
const FIRST = app.requestSingleInstanceLock();
if (!FIRST) { app.exit(0); }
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
// the workspace may vanish under a long-running Recut (Elior 29.12: every save failed "ff:put ENOENT …\\recut-jrvTEI\\in.mp4"
// after 4 days up - something cleaned %TEMP%) - made again before every use
const work = () => { try { fs.mkdirSync(WORK, { recursive: true }); } catch (_) {} return WORK; };
const safe = n => {
  const b = path.basename(String(n));
  if (!b || b === '.' || b === '..') throw new Error('bad name');
  return path.join(work(), b);
};
function cleanup() { try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (_) {} }
// workspaces left by a Recut that didn't close normally (a crash, an update, power) - Elior 8.12: one from 3.12 held 2.1GB
// on a full disk. Only Recut's own "recut-XXXXXX" folders, never this run's; 20s after start
setTimeout(() => {
  try {
    const T = os.tmpdir();
    for (const n of fs.readdirSync(T)) {
      if (!/^recut-[A-Za-z0-9]{6}$/.test(n)) continue;
      const d = path.join(T, n); if (d === WORK) continue;
      try { if (fs.statSync(d).isDirectory()) fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
    }
  } catch (_) {}
}, 20000).unref();
// half-written files of an in-place step (tags / start or end cut / loudness: "<name>.tagging.mp4", ".trim", ".loud") left by a
// Recut that died in the middle (Elior 9.12: 3GB "סביב העולם בשמונים יום (2026).tagging.mp4") - the save folder and its
// series sub-folders (2 levels), only files untouched for 10 minutes; 25s after start
setTimeout(() => {
  try {
    let root = ''; try { root = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'outdir.json'), 'utf8')).path || ''; } catch (_) {}
    if (!root || !fs.existsSync(root)) return;
    const walk = (d, depth) => {
      let ns = []; try { ns = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ns) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) { if (depth < 2) walk(f, depth + 1); continue; }
        if (!/\.(tagging|trim|loud)\.(mp4|m4v|mov)$/i.test(e.name)) continue;
        try { if (Date.now() - fs.statSync(f).mtimeMs > 10 * 60e3) fs.unlinkSync(f); } catch (_) {}
      }
    };
    walk(root, 0);
  } catch (_) {}
}, 25000).unref();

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
  ipcMain.handle('fs:exists', (_e, file) => { try { return /\.(mp4|m4v|mov|mkv|webm|ts|srt)$/i.test(String(file)) && fs.statSync(String(file)).isFile(); } catch (_) { return false; } }); // a save cut off by a crash: is the file still there
  ipcMain.handle('fs:delUploaded', (_e, file) => {
    try {
      let root = ''; try { root = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'outdir.json'), 'utf8')).path || ''; } catch (_) {}
      const f = path.resolve(String(file || ''));
      if (!root || !/\.(mp4|m4v|mov|mkv|webm)$/i.test(f) || !f.toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep)) return { ok: false, err: 'outside' };
      if (fs.existsSync(f)) fs.unlinkSync(f);
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // a second folder for when the save disk is full (Elior 8.12): picked by path, so Recut knows its drive and free space
  ipcMain.handle('fs:pickDir', async e => {
    const { dialog, BrowserWindow: BW } = require('electron');
    const r = await dialog.showOpenDialog(BW.fromWebContents(e.sender), { title: 'תיקייה חלופית לשמירה כשהדיסק מלא', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled || !r.filePaths[0] ? '' : r.filePaths[0];
  });
  ipcMain.handle('fs:mkdirp', (_e, root, sub) => {
    try {
      const d = path.join(String(root), ...String(sub || '').split('/').filter(Boolean).map(x => x.replace(/[\\:*?"<>|]/g, '_')));
      fs.mkdirSync(d, { recursive: true }); return d;
    } catch (_) { return ''; }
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
  // a part that was still open when Recut died sits as "<name>.partN.ext.crswap" (the browser engine's write-then-rename):
  // it holds everything written until the crash - give it its real name so the join takes it too (never one being written now)
  ipcMain.handle('fs:swapRecover', (_e, anyPath, skip) => {
    const out = [];
    try {
      let d = String(anyPath || ''); if (!d) return out;
      try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch (_) { d = path.dirname(d); }
      const skipB = (Array.isArray(skip) ? skip : []).map(String);
      for (const n of fs.readdirSync(d)) {
        const m = /^(.*)\.part(\d+)\.(mp4|webm)\.crswap$/i.exec(n); if (!m) continue;
        if (skipB.includes(m[1])) continue;
        const from = path.join(d, n), to = path.join(d, n.replace(/\.crswap$/i, ''));
        try {
          const st = fs.statSync(from);
          if (!st.size) { fs.unlinkSync(from); continue; }
          if (fs.existsSync(to)) { if (fs.statSync(to).size >= st.size) { fs.unlinkSync(from); continue; } fs.unlinkSync(to); }
          fs.renameSync(from, to); out.push({ name: path.basename(to), size: st.size });
        } catch (_) {}
      }
    } catch (_) {}
    return out;
  });
  // the recording written straight into its final file (Elior 5.12): every chunk is appended here, in the main process - no
  // parts to join at the end, and a crash loses a second, not the open part. The page falls back to parts when this fails
  ipcMain.handle('rec:open', (_e, anyPath, base, ext) => {
    try {
      let d = String(anyPath || ''); if (!d) return { ok: false };
      try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch (_) { d = path.dirname(d); }
      ext = /^(mp4|webm)$/.test(ext) ? ext : 'mp4';
      base = String(base || 'הקלטה').replace(/[\\/:*?"<>|]/g, '_').trim() || 'הקלטה';
      let name = base + '.' + ext; for (let k = 2; fs.existsSync(path.join(d, name)) && k < 500; k++) name = base + ' (' + k + ').' + ext;
      const full = path.join(d, name), fd = fs.openSync(full, 'wx'), id = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      recFiles.set(id, { fd, full, size: 0, sync: Date.now() });
      return { ok: true, id, name, path: full };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('rec:write', (_e, id, buf) => {
    const r = recFiles.get(id); if (!r) return false;
    try { const b = Buffer.from(buf); let o = 0; while (o < b.length) { const n = fs.writeSync(r.fd, b, o, b.length - o); if (!(n > 0)) throw new Error('short write'); o += n; } r.size += b.length; if (Date.now() - r.sync > 10e3) { r.sync = Date.now(); try { fs.fdatasyncSync(r.fd); } catch (_) {} } return true; } catch (_) { return false; }
  });
  // close: a failed flush / close is reported (it looked like a good save - 8.12 review). With `expect` (a file whose whole
  // size is known - the second folder's saves) a failure or another size on disk deletes the file: never a partial MP4 under
  // the final name. A recording (no expect) is never deleted here - what it holds is worth keeping
  ipcMain.handle('rec:close', (_e, id, expect) => {
    const r = recFiles.get(id); if (!r) return { ok: false, err: 'not open' }; recFiles.delete(id);
    let err = '';
    try { fs.fsyncSync(r.fd); } catch (e) { err = 'fsync: ' + (e && e.code || e); }
    try { fs.closeSync(r.fd); } catch (e) { err = err || 'close: ' + (e && e.code || e); }
    if (typeof expect === 'number') {
      let disk = -1; try { disk = fs.statSync(r.full).size; } catch (_) {}
      if (!err && (r.size !== expect || disk !== expect)) err = 'size ' + disk + ' / ' + expect;
      if (err) { try { fs.unlinkSync(r.full); } catch (_) {} return { ok: false, err, removed: true }; }
    }
    return { ok: !err, err: err || undefined, size: r.size, name: path.basename(r.full) };
  });
  ipcMain.handle('rec:abort', (_e, id) => { const r = recFiles.get(id); if (!r) return false; recFiles.delete(id); try { fs.closeSync(r.fd); } catch (_) {} try { fs.unlinkSync(r.full); } catch (_) {} return !fs.existsSync(r.full); });
  ipcMain.handle('fs:regrant', e => e.sender.executeJavaScript('window.__recutRegrant ? window.__recutRegrant() : "none"', true).catch(err => 'err ' + (err && err.message)));
  ipcMain.handle('ff:caps', () => (capsPromise = capsPromise || probeCaps()));
  // a recording that is already a file on disk goes to the engine as a hard link - no copy, no extra space (Elior 8.12:
  // saving copied a multi-GB recording into the workspace and the disk ran out). Same size required, so a wrong guess of
  // the path never feeds the engine another file; another drive / a cloud placeholder → false and the page copies
  ipcMain.handle('ff:link', (_e, name, src, size) => {
    try {
      const st = fs.statSync(String(src || ''));
      if (!st.isFile() || st.size !== size) return false;
      const p = safe(name); try { fs.unlinkSync(p); } catch (_) {}
      fs.linkSync(src, p); return true;
    } catch (_) { return false; }
  });
  ipcMain.handle('ff:free', () => { try { const st = fs.statfsSync(work()); return st.bavail * st.bsize; } catch (_) { return null; } });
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
      if (posterUrl && /^https:\/\/(image\.tmdb\.org|d1zqtf09wb8nt5\.cloudfront\.net)\//.test(posterUrl)) { // TMDB, or FREE TV's own image server (its own productions)
        cover = path.join(work(), 'cover-' + Date.now() + '.jpg');
        const buf = await new Promise((res, rej) => require('https').get(posterUrl, r => { if (r.statusCode !== 200) { r.resume(); return rej(new Error('poster ' + r.statusCode)); } const ch = []; r.on('data', c => ch.push(c)); r.on('end', () => res(Buffer.concat(ch))); }).on('error', rej)).catch(() => null);
        if (buf && buf.length > 1000) fs.writeFileSync(cover, buf); else cover = '';
      }
      const tmp = file.replace(/(\.[^.]+)$/, '.tagging$1');
      // stdio ignored (Elior 9.12): ffmpeg's progress lines filled the unread stderr pipe and could stop a 2-hour film's copy
      const args = ['-hide_banner', '-nostdin', '-y', '-i', file];
      if (cover) args.push('-i', cover, '-map', '0', '-map', '1', '-disposition:v:1', 'attached_pic');
      else args.push('-map', '0');
      args.push('-c', 'copy', '-map_metadata', '0');
      for (const [k, v] of Object.entries(tags || {})) if (v != null && v !== '') args.push('-metadata', k + '=' + String(v).slice(0, 300));
      args.push('-movflags', '+faststart', tmp);
      const code = await new Promise(res => { const p = spawn(FF, args, { windowsHide: true, stdio: 'ignore' }); p.on('error', () => res(1)); p.on('close', res); });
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
      // integrity report inputs: silence runs, one RMS/peak level a second
      // (audio jumps), and black runs. Keyframes keep this cheap in background.
      const a = await run(['-i', file, '-filter_complex',
        '[0:a:0]asplit=2[loudin][silin];' +
        '[loudin]aresample=8000,asetnsamples=n=8000:p=0,astats=metadata=1:reset=1,' +
        'ametadata=print:key=lavfi.astats.Overall.RMS_level,' +
        'ametadata=print:key=lavfi.astats.Overall.Peak_level[loud];' +
        '[silin]silencedetect=n=-55dB:d=3[sil]',
        '-map', '[loud]', '-map', '[sil]', '-f', 'null', '-']);
      const v = await run(['-skip_frame', 'nokey', '-an', '-i', file, '-vf', 'scale=64:36,blackdetect=d=2:pix_th=0.10', '-f', 'null', '-']);
      const dm = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(a || v); const dur = dm ? +dm[1] * 3600 + +dm[2] * 60 + +dm[3] : 0;
      let sil = 0, silMax = 0, open = null;
      const silences = [];
      for (const m of a.matchAll(/silence_(start|end): ([\d.]+)(?: \| silence_duration: ([\d.]+))?/g)) {
        if (m[1] === 'start') open = +m[2];
        else { const d = +m[3]; sil += d; silMax = Math.max(silMax, d); if (open != null) silences.push({ s: open, e: +m[2] }); open = null; }
      }
      if (open != null && dur) { const d = dur - open; sil += d; silMax = Math.max(silMax, d); silences.push({ s: open, e: dur }); }
      const blacks = [];
      let blk = 0;
      for (const m of v.matchAll(/black_start:([\d.]+) black_end:([\d.]+) black_duration:([\d.]+)/g)) {
        blacks.push({ s: +m[1], e: +m[2] }); blk += +m[3];
      }
      const levels = []; let levelT = null, peak = null;
      for (const line of a.split(/\r?\n/)) {
        let m = /pts_time:([\d.]+)/.exec(line); if (m && /ametadata/.test(line)) levelT = +m[1];
        m = /lavfi\.astats\.Overall\.RMS_level=(-?[\d.]+|-inf)/.exec(line);
        if (m && levelT != null) levels.push({ t: levelT, db: m[1] === '-inf' ? -90 : +m[1] });
        m = /lavfi\.astats\.Overall\.Peak_level=(-?[\d.]+|-inf)/.exec(line);
        if (m && m[1] !== '-inf') peak = peak == null ? +m[1] : Math.max(peak, +m[1]);
      }
      const hasAudio = /Stream #.*Audio/.test(a);
      return { ok: true, dur, sil, silMax, blk, hasAudio, silences, blacks, levels, peak };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // the end of a saved episode (Elior 2.12: 57/64 ended with ~3s of STING+'s show page): black breaks in the last 30s
  // (every frame, 64x36) + a PNG of the picture after the last break, for OCR in the page
  // a black frame = nothing lit in it (Elior 8.12: "הדרך של נועה" - FREE TV's credits are white logos on black; at 64x36 with
  // the default 98% they counted as black, the credits and the black before FREE TV's page became one black, and the end
  // check cut at the credits' start). 320x180 and 99.95%: a logo of ~30 pixels there keeps the frame from being black
  const BLACKF = 'scale=320:180,blackdetect=d=0.08:pix_th=0.10:pic_th=0.9995';
  ipcMain.handle('ff:tail', async (_e, file) => {
    try {
      if (!fs.existsSync(file)) return { ok: false, err: 'missing' };
      const run = (args, bin) => new Promise(res => { let out = ''; const ch = []; const p = spawn(FF, ['-hide_banner', '-nostdin', ...args], { windowsHide: true }); if (bin) p.stdout.on('data', d => ch.push(d)); p.stderr.on('data', d => { out += d.toString(); if (out.length > 2e6) out = out.slice(-1e6); }); p.on('error', () => res(bin ? null : '')); p.on('close', () => res(bin ? Buffer.concat(ch) : out)); });
      const pr = await run(['-i', file]);
      const dm = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(pr); const dur = dm ? +dm[1] * 3600 + +dm[2] * 60 + +dm[3] : 0;
      if (!dur) return { ok: false, err: 'no duration' };
      const from = Math.max(0, dur - 30);
      const v = await run(['-ss', String(from), '-an', '-i', file, '-vf', BLACKF, '-f', 'null', '-']);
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
      const list = path.join(work(), 'join-' + Date.now() + '.txt');
      fs.writeFileSync(list, files.map(f => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n'));
      const code = await new Promise(res => { const p = spawn(FF, ['-hide_banner', '-nostdin', '-f', 'concat', '-safe', '0', '-i', list, '-map', '0', '-c', 'copy', '-movflags', '+faststart', out], { windowsHide: true, stdio: 'ignore' }); p.on('close', c => res(c)); p.on('error', () => res(1)); });
      try { fs.unlinkSync(list); } catch (_) {}
      const sum = files.reduce((a, f) => a + fs.statSync(f).size, 0);
      if (code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < sum * 0.9) { try { fs.unlinkSync(out); } catch (_) {} return { ok: false, err: 'ffmpeg ' + code }; }
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // round 2 (Elior 2.12): one pass over a saved episode for the stall and quality checks - full-picture freezes, freezes of all
  // but the middle (a loading circle), digital silence, and blur / blockiness once a second (ffmpeg blurdetect / blockdetect)
  ipcMain.handle('ff:analyze', async (_e, file) => {
    try {
      if (!fs.existsSync(file)) return { ok: false, err: 'missing' };
      const g = '[0:v]split=3[a][b][c];[a]fps=5,scale=320:-2,freezedetect=n=0.003:d=1.5,metadata=print[oa];' +
        '[b]fps=5,scale=320:-2,drawbox=x=iw*0.35:y=ih*0.3:w=iw*0.3:h=ih*0.4:color=black:t=fill,freezedetect=n=0.003:d=1.5,metadata=print[ob];' +
        '[c]fps=1,scale=640:-2,blurdetect,blockdetect,metadata=print[oc]';
      const args = ['-hide_banner', '-nostdin', '-nostats', '-hwaccel', 'auto', '-i', file, '-filter_complex', g, '-map', '[oa]', '-f', 'null', '-', '-map', '[ob]', '-f', 'null', '-', '-map', '[oc]', '-f', 'null', '-', '-map', '0:a:0?', '-af', 'silencedetect=n=-60dB:d=1', '-f', 'null', '-'];
      const fz = { 4: [], 9: [] }, open = {}, q = [], sil = []; let tq = 0, silOpen = null, dur = 0, buf = '';
      const line = ll => String(ll).split(/(?=\[Parsed_|\[silencedetect)/).forEach(one);
      const one = l => {
        let m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(l); if (m && !dur) dur = +m[1] * 3600 + +m[2] * 60 + +m[3];
        m = /Parsed_metadata_(\d+) .*?lavfi\.freezedetect\.freeze_(start|end)=([\d.]+)/.exec(l);
        if (m && fz[m[1]]) { if (m[2] === 'start') open[m[1]] = +m[3]; else if (open[m[1]] != null) { fz[m[1]].push([open[m[1]], +m[3]]); open[m[1]] = null; } return; }
        m = /Parsed_metadata_14 .*?pts_time:([\d.]+)/.exec(l); if (m) { tq = +m[1]; q.push({ t: tq }); return; }
        m = /Parsed_metadata_14 .*?lavfi\.(blur|block)=([\d.]+)/.exec(l); if (m && q.length) { q[q.length - 1][m[1]] = +m[2]; return; }
        m = /silence_start:\s*([\d.]+)/.exec(l); if (m) { silOpen = +m[1]; return; }
        m = /silence_end:\s*([\d.]+)/.exec(l); if (m && silOpen != null) { sil.push([silOpen, +m[1]]); silOpen = null; }
      };
      const code = await new Promise(res => {
        const p = spawn(FF, args, { windowsHide: true });
        p.stderr.on('data', d => { buf += d.toString(); const ls = buf.split(/\r|\n/); buf = ls.pop(); ls.forEach(line); });
        p.on('close', c => { if (buf) line(buf); res(c); }); p.on('error', () => res(1));
      });
      for (const k of [4, 9]) if (open[k] != null) fz[k].push([open[k], dur || open[k]]);
      if (silOpen != null) sil.push([silOpen, dur || silOpen]);
      if (code !== 0 && !q.length) return { ok: false, err: 'ffmpeg ' + code };
      return { ok: true, dur, freeze: fz[4], frozenAround: fz[9], silence: sil, quality: q.filter(x => x.blur != null) };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // a stretch of sound as 4kHz mono 16-bit (for the audio fingerprints), and still frames as PNG (for the title-card OCR)
  ipcMain.handle('ff:pcm', async (_e, file, t, len) => {
    try {
      const out = await new Promise(res => { const ch = []; const p = spawn(FF, ['-hide_banner', '-nostdin', '-v', 'error', '-ss', String(Math.max(0, +t || 0)), '-i', file, '-t', String(Math.max(1, Math.min(600, +len || 30))), '-vn', '-ac', '1', '-ar', '4000', '-f', 's16le', '-'], { windowsHide: true }); p.stdout.on('data', d => ch.push(d)); p.on('close', () => res(Buffer.concat(ch))); p.on('error', () => res(Buffer.alloc(0))); });
      return { ok: true, pcm: out.toString('base64') };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('ff:stills', async (_e, file, from, len, every) => {
    try {
      const n = Math.max(1, Math.min(40, Math.round((+len || 60) / (+every || 3))));
      const list = [];
      for (let i = 0; i < n; i++) {
        const at = Math.max(0, +from || 0) + i * (+every || 3);
        const img = await new Promise(res => { const ch = []; const p = spawn(FF, ['-hide_banner', '-nostdin', '-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'scale=1280:-2', '-f', 'image2pipe', '-c:v', 'png', '-'], { windowsHide: true }); p.stdout.on('data', d => ch.push(d)); p.on('close', () => res(Buffer.concat(ch))); p.on('error', () => res(Buffer.alloc(0))); });
        if (img.length > 100) list.push({ t: at, png: 'data:image/png;base64,' + img.toString('base64') });
      }
      return { ok: true, list };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // small gray frames for the channel-logo cut (Elior 17.12: the red Junior logo is on the episode and the channel's opener,
  // never on STING+'s pages / the black with the blue circle): {from, len, fps} = a stretch, {at:[t…]} = single frames.
  // 160x90 gray, one byte a pixel, base64
  ipcMain.handle('ff:gray', async (_e, file, o) => {
    try {
      if (!fs.existsSync(file)) return { ok: false, err: 'missing' };
      const W = 160, H = 90, vf = 'scale=' + W + ':' + H + ',format=gray';
      const grab = (args, f) => new Promise(res => { const ch = []; const p = spawn(FF, ['-hide_banner', '-nostdin', '-v', 'error', ...args, '-an', '-vf', f || vf, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { windowsHide: true }); p.stdout.on('data', d => ch.push(d)); p.on('close', () => res(Buffer.concat(ch))); p.on('error', () => res(Buffer.alloc(0))); });
      if (Array.isArray(o && o.at)) {
        const frames = [];
        for (const t of o.at.slice(0, 40)) { const b = await grab(['-ss', String(Math.max(0, +t || 0)), '-i', file, '-frames:v', '1']); if (b.length >= W * H) frames.push({ t: +t, d: b.subarray(0, W * H).toString('base64') }); }
        return { ok: true, W, H, frames };
      }
      const from = Math.max(0, +o.from || 0), len = Math.min(180, +o.len || 60), fps = Math.min(10, +o.fps || 4);
      const b = await grab(['-ss', String(from), '-t', String(len), '-i', file], 'fps=' + fps + ',' + vf);
      return { ok: true, W, H, from, fps, data: b.toString('base64') };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // what Recut learned per series (fingerprints, opening / ending, cut corrections, usual sharpness): userData/profiles.json
  const PROF = path.join(app.getPath('userData'), 'profiles.json');
  let profs = null; const profLoad = () => { if (!profs) { try { profs = JSON.parse(fs.readFileSync(PROF, 'utf8')); } catch (_) { profs = {}; } } return profs; };
  ipcMain.handle('prof:get', (_e, k) => { const v = profLoad()[String(k)]; return v === undefined ? null : v; });
  // the settings backup (Elior 6.12): the series profiles go with it
  ipcMain.handle('prof:dump', () => profLoad());
  ipcMain.handle('prof:load', (_e, o) => { if (!o || typeof o !== 'object') return false; const cur = profLoad(); Object.assign(cur, o); try { fs.writeFileSync(PROF + '.tmp', JSON.stringify(cur)); fs.renameSync(PROF + '.tmp', PROF); } catch (_) { return false; } return true; });
  ipcMain.handle('prof:set', (_e, k, v) => { const o = profLoad(); if (v == null) delete o[String(k)]; else o[String(k)] = v; try { fs.writeFileSync(PROF + '.tmp', JSON.stringify(o)); fs.renameSync(PROF + '.tmp', PROF); } catch (_) {} return true; });
  // the start of a saved episode (Elior 3.12: GT episode 2 began with episode 1's credits + STING+'s pages): black breaks in
  // the first 90s and the keyframe times there (a stream-copy cut can only start on one)
  ipcMain.handle('ff:head', async (_e, file) => {
    try {
      if (!fs.existsSync(file)) return { ok: false, err: 'missing' };
      const run = (args, bin) => new Promise(res => { let out = ''; const p = spawn(bin || FF, bin ? args : ['-hide_banner', '-nostdin', ...args], { windowsHide: true }); p.stdout.on('data', d => { out += d.toString(); }); p.stderr.on('data', d => { if (!bin) { out += d.toString(); if (out.length > 2e6) out = out.slice(-1e6); } }); p.on('error', () => res('')); p.on('close', () => res(out)); });
      const v = await run(['-t', '90', '-an', '-i', file, '-vf', BLACKF, '-f', 'null', '-']);
      const blacks = []; for (const m of v.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)) blacks.push({ s: +m[1], e: +m[2] });
      const k = await run(['-skip_frame', 'nokey', '-t', '95', '-an', '-i', file, '-map', '0:v:0', '-vf', 'showinfo', '-f', 'null', '-']); // ffprobe isn't shipped
      const keys = [...k.matchAll(/pts_time:([\d.]+)/g)].map(m => +m[1]).filter(x => isFinite(x)).sort((a, b) => a - b);
      return { ok: true, blacks, keys };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // FREE TV inside Recut: the film's exact first / last frame in the recording, near the clock's guess (s / e, seconds).
  // Start = the end of the held (frozen) first frame; end = where the page Recut blacks out at "ended" begins. Looked for only
  // within a short window around the guess, so a film's own fade or still can't move the cut far (Elior 6.12)
  ipcMain.handle('ff:webEdges', async (_e, file, s, e) => {
    try {
      if (!fs.existsSync(file)) return { ok: false, err: 'missing' };
      const run = args => new Promise(res => { let out = ''; const p = spawn(FF, ['-hide_banner', '-nostdin', ...args], { windowsHide: true }); p.stderr.on('data', d => { out += d.toString(); if (out.length > 2e6) out = out.slice(-1e6); }); p.on('error', () => res('')); p.on('close', () => res(out)); });
      let start = null, end = null;
      if (s != null && isFinite(+s)) {
        const a = Math.max(0, +s - 2);
        const v = await run(['-ss', a.toFixed(3), '-t', '3.5', '-an', '-i', file, '-vf', 'scale=320:-2,freezedetect=n=0.001:d=0.2', '-f', 'null', '-']);
        const ends = [...v.matchAll(/freeze_end:\s*([\d.]+)/g)].map(m => a + +m[1]);
        const best = ends.filter(t => Math.abs(t - s) <= 0.8).sort((x, y) => Math.abs(x - s) - Math.abs(y - s))[0];
        if (best != null) start = best;
      }
      if (e != null && isFinite(+e)) {
        const a = Math.max(0, +e - 1);
        const v = await run(['-ss', a.toFixed(3), '-t', '3', '-an', '-i', file, '-vf', 'scale=320:-2,blackdetect=d=0.15:pix_th=0.03:pic_th=0.995', '-f', 'null', '-']);
        const bs = [...v.matchAll(/black_start:\s*([\d.]+)/g)].map(m => a + +m[1]).filter(t => t >= +e - 0.8 && t <= +e + 1.5);
        if (bs.length) end = bs[0];
      }
      return { ok: true, start, end };
    } catch (err) { return { ok: false, err: String(err && err.message || err) }; }
  });
  // FREE TV inside Recut: how many of the picture's frames the recording lost between s and e (seconds). Packet times only
  // (stream copy, nothing decoded). The usual frame step = the 20th percentile of the per-minute mean steps (a clean minute);
  // a step over 1.5 of it = round(step / usual) - 1 frames lost. Elior 7.12 live: two windows at once lost 5-33% a minute
  ipcMain.handle('ff:webGaps', async (_e, file, s, e) => {
    try {
      if (!fs.existsSync(file)) return { ok: false, err: 'missing' };
      s = Math.max(0, +s || 0); e = +e || 0;
      const args = ['-hide_banner', '-nostdin', '-ss', s.toFixed(3), ...(e > s ? ['-t', (e - s).toFixed(3)] : []), '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'framemd5', '-'];
      const out = await new Promise(res => { let o = ''; const p = spawn(FF, args, { windowsHide: true }); p.stdout.on('data', d => { o += d.toString(); }); p.on('error', () => res('')); p.on('close', () => res(o)); });
      const tbm = out.match(/#tb 0: (\d+)\/(\d+)/); const tb = tbm ? +tbm[1] / +tbm[2] : 0.001;
      const ts = []; for (const l of out.split('\n')) { if (!l || l[0] === '#') continue; const c = l.split(','); if (c.length > 2) ts.push(+c[1] * tb); }
      ts.sort((a, b) => a - b);
      if (ts.length < 50) return { ok: false, err: 'few' };
      const per = new Map(); for (let i = 1; i < ts.length; i++) { const m = Math.floor(ts[i] / 60); const w = per.get(m) || [0, 0]; w[0] += ts[i] - ts[i - 1]; w[1]++; per.set(m, w); }
      const means = [...per.values()].filter(w => w[1] > 100).map(w => w[0] / w[1]).sort((a, b) => a - b);
      const base = means.length ? means[Math.floor(means.length * 0.2)] : (ts[ts.length - 1] - ts[0]) / (ts.length - 1);
      if (!(base > 0.005)) return { ok: false, err: 'base' };
      let lost = 0, worst = 0; const lpm = new Map();
      for (let i = 1; i < ts.length; i++) { const d = ts[i] - ts[i - 1]; if (d > base * 1.5) { const k = Math.max(0, Math.round(d / base) - 1); lost += k; const m = Math.floor(ts[i] / 60); lpm.set(m, (lpm.get(m) || 0) + k); } }
      for (const [m, k] of lpm) { const w = per.get(m); if (w) worst = Math.max(worst, k / (w[1] + k)); }
      // an even loss shows no gaps (live 7.12, two windows: ~19 frames a second of a 25fps film, steps of 52ms all through):
      // the film's rate = the best minute snapped up to a standard rate, expected = length x rate
      const fpsMin = [...per.values()].filter(w => w[1] > 100).map(w => w[1] / w[0]);
      const best = fpsMin.length ? Math.max(...fpsMin) : 1 / base;
      const STD = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
      const rate = STD.find(r => r >= best - 0.15) || best;
      const span = ts[ts.length - 1] - ts[0] + 1 / rate, want = span * rate;
      const even = want > 0 ? Math.max(0, 1 - ts.length / want) : 0;
      let worstEven = 0; for (const f of fpsMin) worstEven = Math.max(worstEven, 1 - f / rate);
      return { ok: true, frames: ts.length, lost: Math.max(lost, Math.round(want - ts.length)), ratio: Math.max(lost / (ts.length + lost), even), worst: Math.max(worst, worstEven), fps: 1 / base, rate };
    } catch (err) { return { ok: false, err: String(err && err.message || err) }; }
  });
  // cut the first t seconds off a saved file (t = a keyframe; stream copy, in place)
  // exact: no keyframe in the right place - the picture is encoded again (HEVC on the GPU, else H.264), the sound copied
  ipcMain.handle('ff:trimStart', async (_e, file, t, exact) => {
    try {
      if (!/\.(mp4|m4v|mov|mkv)$/i.test(file) || !fs.existsSync(file) || !(t > 0.2 && t < 120)) return { ok: false, err: 'bad' };
      const tmp = file.replace(/(\.[^.]+)$/, '.trim$1');
      const go = vargs => new Promise(res => { const p = spawn(FF, ['-hide_banner', '-nostdin', '-y', '-ss', String(t), '-i', file, '-map', '0:v:0', '-map', '0:a?', ...vargs, '-c:a', 'copy', '-map_metadata', '0', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', tmp], { windowsHide: true, stdio: 'ignore' }); p.on('error', () => res(1)); p.on('close', res); });
      let code;
      if (!exact) code = await new Promise(res => { const p = spawn(FF, ['-hide_banner', '-nostdin', '-y', '-ss', String(t), '-i', file, '-map', '0', '-c', 'copy', '-map_metadata', '0', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', tmp], { windowsHide: true, stdio: 'ignore' }); p.on('error', () => res(1)); p.on('close', res); });
      else { code = await go(['-c:v', 'hevc_nvenc', '-preset', 'p5', '-cq', '21', '-tag:v', 'hvc1']); if (code !== 0) code = await go(['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18']); }
      if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < fs.statSync(file).size * (exact ? 0.3 : 0.7)) { try { fs.unlinkSync(tmp); } catch (_) {} return { ok: false, err: 'ffmpeg ' + code }; }
      fs.renameSync(tmp, file);
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('ff:trimEnd', async (_e, file, t) => {
    try {
      if (!/\.(mp4|m4v|mov|mkv)$/i.test(file) || !fs.existsSync(file) || !(t > 60)) return { ok: false, err: 'bad' };
      const tmp = file.replace(/(\.[^.]+)$/, '.trim$1');
      const code = await new Promise(res => { const p = spawn(FF, ['-hide_banner', '-nostdin', '-y', '-i', file, '-map', '0', '-c', 'copy', '-t', String(t), '-map_metadata', '0', '-movflags', '+faststart', tmp], { windowsHide: true, stdio: 'ignore' }); p.on('error', () => res(1)); p.on('close', res); });
      if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < fs.statSync(file).size * 0.8) { try { fs.unlinkSync(tmp); } catch (_) {} return { ok: false, err: 'ffmpeg ' + code }; }
      fs.renameSync(tmp, file);
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // the same loudness in every saved episode / film (Elior 6.12): EBU R128 loudnorm measured first (one pass over the sound only); off by
  // more than 1.5 LU → the sound is re-encoded with the measured values (linear - no pumping), the picture and everything else copied
  ipcMain.handle('ff:loud', async (_e, file, target) => {
    try {
      const T = Math.max(-30, Math.min(-12, +target || -20));
      if (!/\.(mp4|m4v|mov|mkv)$/i.test(file) || !fs.existsSync(file)) return { ok: false, err: 'bad' };
      const run = args => new Promise(res => { let err = ''; const p = spawn(FF, ['-hide_banner', '-nostdin', '-y', ...args], { windowsHide: true }); p.stderr.on('data', d => { err = (err + d).slice(-20000); }); p.on('error', () => res({ code: 1, err })); p.on('close', code => res({ code, err })); });
      const m = await run(['-i', file, '-map', '0:a:0?', '-af', 'loudnorm=I=' + T + ':TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-']);
      const js = /\{[\s\S]*"input_i"[\s\S]*?\}/.exec(m.err); if (m.code !== 0 || !js) return { ok: false, err: 'no audio' };
      const j = JSON.parse(js[0]), I = +j.input_i;
      if (!isFinite(I) || I < -70) return { ok: true, skip: true, i: I }; // silence / no sound: nothing to level
      if (Math.abs(I - T) <= 1.5) return { ok: true, skip: true, i: I };
      const tmp = file.replace(/(\.[^.]+)$/, '.loud$1');
      const af = 'loudnorm=I=' + T + ':TP=-1.5:LRA=11:measured_I=' + j.input_i + ':measured_TP=' + j.input_tp + ':measured_LRA=' + j.input_lra + ':measured_thresh=' + j.input_thresh + ':offset=' + j.target_offset + ':linear=true';
      const r = await run(['-i', file, '-map', '0', '-c', 'copy', '-c:a:0', 'aac', '-b:a:0', '192k', '-filter:a:0', af, '-ar:a:0', '48000', '-map_metadata', '0', '-movflags', '+faststart', tmp]);
      if (r.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < fs.statSync(file).size * 0.85) { try { fs.unlinkSync(tmp); } catch (_) {} return { ok: false, err: 'ffmpeg ' + r.code }; }
      fs.renameSync(tmp, file);
      return { ok: true, i: I, to: T };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('ff:cancel', (_e, id) => { const p = procs.get(id); if (p) p.kill(); return true; });

  ipcMain.handle('ff:exec', (e, args) => new Promise(resolve => {
    const id = nextJob++;
    const wc = e.sender;
    const want = targetLength(args);
    let dur = want;
    const p = spawn(FF, ['-hide_banner', '-nostdin', '-y', ...args.map(String)],
      { cwd: work(), windowsHide: true });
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

// FREE TV's window (web.js) hidden behind others must go on painting, or its recording freezes: Windows' occlusion tracking
// marks a covered window hidden. Has to be set before the app is ready
try { app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion'); } catch (_) {}
// Elior 7.12 (two FREE TV recordings at once lost frames): a laptop may draw Recut on its weaker built-in graphics; a flag kept
// in userData/flags.json (settings, needs a restart) puts it on the strong GPU (NVIDIA)
const flagsPath = () => path.join(app.getPath('userData'), 'flags.json');
let FLAGS = {}; try { FLAGS = JSON.parse(fs.readFileSync(flagsPath(), 'utf8')) || {}; } catch (_) {}
try { if (FLAGS.highGpu) app.commandLine.appendSwitch('force_high_performance_gpu'); } catch (_) {}
app.whenReady().then(() => {
  if (!FIRST) return;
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
  let pickSeq = 0, lastPick = null, autoPick = 0, framePick = 0;
  // FREE TV inside Recut (web.js): the next request takes Recut's own FREE TV window - its picture and its own sound
  // look (Elior 6.12): Windows' accent colour for the page's accent, and the window frame follows the page's theme
  {
    const { systemPreferences, nativeTheme } = require('electron');
    const acc = () => { try { const a = systemPreferences.getAccentColor && systemPreferences.getAccentColor(); return a && /^[0-9a-f]{6}/i.test(a) ? '#' + a.slice(0, 6).toLowerCase() : ''; } catch (_) { return ''; } };
    ipcMain.handle('sys:accent', () => acc());
    ipcMain.handle('sys:flags', (_e, o) => { if (o && typeof o === 'object') { Object.assign(FLAGS, o); try { fs.writeFileSync(flagsPath(), JSON.stringify(FLAGS)); } catch (_) {} } return FLAGS; });
    ipcMain.handle('sys:theme', (_e, t) => { try { nativeTheme.themeSource = t === 'dark' || t === 'light' ? t : 'system'; } catch (_) {} return true; });
    try { systemPreferences.on('accent-color-changed', () => { for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('sys:accent', acc()); } catch (_) {} } }); } catch (_) {}
  }
  const web = require('./web'); let frameEcho = false, frameSlot = 0; web.setup((n, echo) => { framePick = Date.now() + 20e3; frameSlot = n; frameEcho = !!echo; });
  try { lastPick = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'last-pick.json'), 'utf8')); } catch (_) {}
  // after a crash the page records the same screen / window again without the picker (asked with a user gesture by the guard)
  ipcMain.handle('wd:armPick', () => { if (!lastPick) return false; autoPick = Date.now() + 20e3; return true; });
  ses.setDisplayMediaRequestHandler(async (req, cb0) => {
    // answered once only (6.12 crash.log on 1.223: "One-time callback was called more than once" - an answer that threw, then
    // the catch below answered again); the first failure is written to the log
    let answered = false; const cb = g => { if (answered) return; answered = true; try { cb0(g); } catch (e) { mainErr('pick-answer', e); } };
    try {
      if (framePick > Date.now()) {
        framePick = 0; const f = web.frame(frameSlot);
        if (!f) { cb({}); return; }
        cb({ video: f, audio: f, enableLocalEcho: frameEcho }); return; // enableLocalEcho: the film is also heard on the speakers
      }
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false
      });
      if (process.env.RECUT_DEBUG) console.log('picker: sources', sources.length);
      const wc = req.frame && req.frame.top ? webContentsOf(req) : BrowserWindow.getAllWindows()[0].webContents;
      const own = BrowserWindow.getAllWindows().map(w => w.getMediaSourceId());
      const list = sources
        .filter(s => !own.includes(s.id)) // never offer Recut's own window
        .map(s => ({ id: s.id, name: s.name, screen: s.id.startsWith('screen:'), thumb: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL() }));

      if (autoPick > Date.now() && lastPick) {
        autoPick = 0;
        const s = sources.find(x => x.id === lastPick.id) || sources.find(x => x.name === lastPick.name && !own.includes(x.id));
        if (!s) { cb({}); return; }
        const g = { video: s }; if (lastPick.audio && process.platform === 'win32') g.audio = 'loopback';
        cb(g); return;
      }
      const token = ++pickSeq;
      const choice = await new Promise(resolve => {
        const h = (_e, t, c) => { if (t === token) { ipcMain.removeListener('pick-source-reply', h); resolve(c); } };
        ipcMain.on('pick-source-reply', h);
        if (process.env.RECUT_DEBUG) console.log('picker: sending', list.length);
        wc.send('pick-source', token, list);
      });
      const src = choice && sources.find(s => s.id === choice.id);
      if (!src) { cb({}); return; }
      lastPick = { id: src.id, name: src.name, audio: !!choice.audio };
      try { fs.writeFileSync(path.join(app.getPath('userData'), 'last-pick.json'), JSON.stringify(lastPick)); } catch (_) {}
      const grant = { video: src };
      if (choice.audio && process.platform === 'win32') grant.audio = 'loopback'; // system sound
      cb(grant);
    } catch (err) { mainErr('display-picker', err); cb({}); }
  });

  setupIpc();
  bgApi = bg.setup(() => mainWin, path.join(__dirname, 'build', 'icons'));
  const win = createWindow();
  mainWin = win;
  try { wd = require('./watchdog').create({ getWin: () => mainWin, iconDir: path.join(__dirname, 'build', 'icons') }); wd.watch(win); } catch (e) { console.error('watchdog failed:', e); }
  win.webContents.on('render-process-gone', closeRecFiles); win.webContents.on('did-start-navigation', (_e, _u, _inPlace, isMain) => { if (isMain) closeRecFiles(); });
  bgApi.hookWindow(win);
  setupUpdates(win);
});

/* ---------- self-update from GitHub releases (public repo - no token needed) ---------- */
function setupUpdates(win) {
  if (!app.isPackaged) return;
  let updater;
  try { updater = require('electron-updater').autoUpdater; } catch (_) { return; }
  updater.autoDownload = false; // the guard may have marked a version bad (it crashed here and was rolled back): that one is skipped
  updater.on('update-available', info => { if (wd && wd.skipVersion && wd.skipVersion(info && info.version)) { console.warn('update skipped (marked bad):', info.version); return; } updater.downloadUpdate().catch(() => {}); });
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
  setInterval(check, 2 * 60 * 1000); // a new version is found within ~2 minutes (Elior 10.12: 20 was too slow) - each check reads only the release feed + latest.yml
}

app.on('window-all-closed', () => { for (const p of procs.values()) { try { p.kill(); } catch (_) {} } cleanup(); app.quit(); });
app.on('before-quit', cleanup);
