// Recut - the phone remote: a small web app served on the home network.
// The phone opens it from a QR code (the address carries a secret token), adds it to the home screen,
// and talks to these endpoints. The page in the main window owns the schedule, so commands go there.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { spawn } = require('child_process');
// a still from each library file for the phone (Elior 1.12, feature 7) - ffmpeg as main.js finds it, cached in userData/thumbs
function ffPath() {
  if (process.env.RECUT_FFMPEG) return process.env.RECUT_FFMPEG;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const packed = path.join(process.resourcesPath || '', 'ffmpeg', exe);
  if (fs.existsSync(packed)) return packed;
  const dev = path.join(__dirname, 'resources', 'ffmpeg', exe);
  if (process.platform === 'win32' && fs.existsSync(dev)) return dev;
  return 'ffmpeg';
}

function create({ getWin, appDir, iconFile, dataFile, readJson, writeJson, tv, epg, ipcMain, drive }) {
  let server = null, cfg = Object.assign({ port: 18090, token: '' }, readJson('remote.json', {}));
  if (!cfg.token) { cfg.token = crypto.randomBytes(18).toString('base64url'); writeJson('remote.json', cfg); }
  // the key the phone notifications' buttons carry (Elior 6.12): it goes through ntfy's server, so it can only stop a recording /
  // run a failed one again - never the remote's own token
  if (!cfg.actKey) { cfg.actKey = crypto.randomBytes(12).toString('base64url'); writeJson('remote.json', cfg); }
  let state = { ok: false }, frame = null, frameAt = 0, wantUntil = 0, diskPath = '', fastUntil = 0, fastOn = false;
  const waiting = new Map();
  let seq = 0;

  const send = (ch, ...a) => { const w = getWin(); if (w && !w.isDestroyed()) w.webContents.send(ch, ...a); };
  ipcMain.handle('remote:state', (_e, s) => { state = s || { ok: false }; if (s && s.diskPath) diskPath = s.diskPath; });
  // one picture per recording too (Elior 7.12: two FREE TV windows recording - the phone showed the film on both cards)
  const frames = new Map();
  ipcMain.handle('remote:frame', (_e, jpg, label) => {
    if (label) { frames.set(String(label), { jpg, at: Date.now() }); for (const [k, v] of frames) if (Date.now() - v.at > 30e3) frames.delete(k); return; }
    frame = jpg; frameAt = Date.now();
  });
  ipcMain.handle('remote:reply', (_e, id, res) => { const w = waiting.get(id); if (w) { waiting.delete(id); w(res); } });
  ipcMain.handle('remote:config', (_e, on) => configure(!!on));
  // a short code typed into the phone app pairs it, without scanning (home-screen apps keep their own storage)
  let pin = null, pinBad = 0;
  ipcMain.handle('remote:pin', () => { pin = { code: String(crypto.randomInt(100000, 1000000)), until: Date.now() + 10 * 60e3 }; pinBad = 0; return pin.code; });
  ipcMain.handle('remote:newToken', () => { cfg.token = crypto.randomBytes(18).toString('base64url'); writeJson('remote.json', cfg); return info(); });
  ipcMain.handle('remote:push', (_e, topic, title, body, o) => push(topic, title, body, o));

  // commands that change the schedule are carried out by the page
  const LONG = { vpCheck: 180000, uiType: 120000, vodStart: 60000 }; // these move around the TV for a while
  const ask = (cmd, args) => new Promise(res => {
    const id = ++seq;
    const t = setTimeout(() => { waiting.delete(id); res({ ok: false, err: 'Recut לא ענה' }); }, LONG[cmd] || 15000);
    waiting.set(id, r => { clearTimeout(t); res(r); });
    send('remote:cmd', id, cmd, args || {});
  });

  // only the home network (and Tailscale's 100.64/10) may talk to the remote
  const PRIVATE = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^::1$/, /^f[cd]/i, /^fe80:/i];
  const isPrivate = ip => { const a = String(ip || '').replace(/^::ffff:/, ''); return PRIVATE.some(r => r.test(a)); };
  let libMap = new Map(); // id → path, only files the page listed (the phone never sends a path)
  const tokenOk = (req, q) => {
    const got = Buffer.from(String(req.headers['x-recut-token'] || q || ''));
    const want = Buffer.from(cfg.token);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  };
  const lanIps = () => {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal && isPrivate(n.address)) out.push(n.address);
    }
    return out.sort((a, b) => (b.startsWith('192.168.') - a.startsWith('192.168.')) || (a.startsWith('100.') - b.startsWith('100.')));
  };
  const info = async () => {
    const ip = lanIps()[0] || '127.0.0.1';
    const url = `http://${ip}:${cfg.port}/#t=${cfg.token}`;
    let qr = '';
    try { qr = await require('qrcode').toDataURL(url, { margin: 1, width: 360, errorCorrectionLevel: 'M' }); } catch (_) {}
    return { on: !!server, url, qr, ips: lanIps(), port: cfg.port, err: lastErr };
  };
  let lastErr = '';

  const STATIC = {
    '/': ['remote.html', 'text/html; charset=utf-8'],
    '/index.html': ['remote.html', 'text/html; charset=utf-8']
  };
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const body = req => new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e5) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch (_) { r({}); } }); });
  const disk = () => {
    try {
      const p = diskPath || os.homedir();
      const st = fs.statfsSync(path.parse(p).root || p);
      return { free: st.bavail * st.bsize, total: st.blocks * st.bsize };
    } catch (_) { return null; }
  };

  async function handle(req, res) {
    if (!isPrivate(req.socket.remoteAddress)) { res.writeHead(403); res.end(); return; }
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const st = STATIC[p];
    if (st && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': st[1], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      fs.createReadStream(path.join(appDir, st[0])).pipe(res); return;
    }
    if (p === '/manifest.webmanifest') {
      // the home-screen app opens with the secret, so it stays paired
      const t = u.searchParams.get('t') || '';
      const ok = t.length === cfg.token.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(cfg.token));
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ name: 'Recut', short_name: 'Recut', lang: 'he', dir: 'rtl', display: 'standalone', background_color: '#141415', theme_color: '#141415',
        start_url: ok ? '/?t=' + cfg.token + '#t=' + cfg.token : '/', scope: '/', icons: [{ src: '/icon.png', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }] }));
      return;
    }
    if (p === '/icon.png' || p === '/apple-touch-icon.png') {
      // full-bleed square icons: iOS rounds the corners itself and turns transparency black
      const f = path.join(appDir, p === '/icon.png' ? 'remote-icon-512.png' : 'remote-icon-180.png');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
      fs.createReadStream(fs.existsSync(f) ? f : iconFile).pipe(res); return;
    }
    const fm = /^\/font\/heebo-(hebrew|latin)\.woff2$/.exec(p);
    if (fm) {
      let f = ''; try { f = require.resolve('@fontsource-variable/heebo/files/heebo-' + fm[1] + '-wght-normal.woff2'); } catch (_) {}
      if (!f) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'max-age=2592000' });
      fs.createReadStream(f).pipe(res); return;
    }
    if (!p.startsWith('/api/')) { res.writeHead(404); res.end(); return; }
    if (p === '/api/pair' && req.method === 'POST') {
      const b = await body(req).catch(() => ({}));
      const ok = pin && Date.now() < pin.until && pinBad < 5 && String(b.pin || '').trim() === pin.code;
      if (!ok) { pinBad++; if (pinBad >= 5) pin = null; json(res, 200, { ok: false, err: pin ? 'הקוד לא נכון' : 'אין קוד פעיל - צור קוד ב-Recut במחשב' }); return; }
      pin = null; json(res, 200, { ok: true, token: cfg.token }); return;
    }
    // the video player can't send headers: the token rides in the query for this one
    // iPhone Shortcuts (Control Center / Action button / Siri): one plain GET, answer as short text to show or speak
    const QUICK = { '/api/quick/stop': ['stop', {}], '/api/quick/rec': ['recNow', {}], '/api/quick/pause': ['vodPause', { when: 'end' }], '/api/quick/pausenow': ['vodPause', { when: 'now' }], '/api/quick/resume': ['vodResume', {}] };
    // a notification's button: stop that recording / run that failed item again
    const ACT = { '/api/act/stop': 'cancel', '/api/act/retry': 'retryItem' };
    if (ACT[p]) {
      const txt = (code, t) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(t); };
      const k = Buffer.from(String(u.searchParams.get('k') || '')), want = Buffer.from(cfg.actKey);
      if (!(k.length === want.length && crypto.timingSafeEqual(k, want))) { txt(401, 'הכפתור לא תקף'); return; }
      const r = await ask(ACT[p], { id: String(u.searchParams.get('id') || '').slice(0, 40) });
      txt(200, r.ok ? (r.msg || 'בוצע') : (r.err || 'לא הצליח')); return;
    }
    if (QUICK[p]) {
      const txt = (code, t) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(t); };
      if (!tokenOk(req, u.searchParams.get('t'))) { txt(401, 'קוד השלט לא תקף - העתק שוב את הקישור מאפליקציית Recut'); return; }
      const r = await ask(QUICK[p][0], QUICK[p][1]);
      txt(200, r.ok ? (r.msg || 'בוצע') : (r.err || 'לא הצליח')); return;
    }
    if (!tokenOk(req, p === '/api/video' || p === '/api/thumb' ? u.searchParams.get('t') : '')) { json(res, 401, { ok: false, err: 'קוד השלט לא תקף - סרוק שוב את הקוד מ-Recut' }); return; }
    try {
      if (p === '/api/state') {
        wantUntil = Date.now() + 8000; if (!fastOn) send('remote:wantFrame', true);
        const t = tv.status();
        json(res, 200, Object.assign({}, state, { disk: disk(), tvList: t ? t.list : [], frameAt })); return;
      }
      if (p === '/api/frame') {
        // the remote tab asks for ~6 pictures a second; the home tab for one every 1.5s
        const fast = u.searchParams.get('fast') === '1';
        if (fast) { fastUntil = Date.now() + 4000; if (!fastOn) { fastOn = true; send('remote:wantFrame', 'fast'); } }
        else if (!fastOn) send('remote:wantFrame', true);
        wantUntil = Date.now() + 8000;
        const lb = u.searchParams.get('label'), own = lb ? frames.get(lb) : null, pic = own && Date.now() - own.at < 15e3 ? own.jpg : lb ? null : frame;
        if (!pic) { res.writeHead(204); res.end(); return; }
        const b64 = pic.slice(pic.indexOf(',') + 1);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }); res.end(Buffer.from(b64, 'base64')); return;
      }
      if (p === '/api/channels') { json(res, 200, { ok: true, list: await epg.channels() }); return; }
      // many channels at once (the phone's "now / tonight / tomorrow" cards): ids=a,b,c (max 80), one day
      if (p === '/api/grid') {
        const ids = String(u.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 80), ymd = u.searchParams.get('ymd'), out = {};
        for (let i = 0; i < ids.length; i += 8) await Promise.all(ids.slice(i, i + 8).map(async id => { try { out[id] = await epg.day(id, ymd); } catch (_) { out[id] = []; } }));
        json(res, 200, { ok: true, days: out }); return;
      }
      if (p === '/api/day') { json(res, 200, { ok: true, list: await epg.day(u.searchParams.get('id'), u.searchParams.get('ymd')) }); return; }
      if (p === '/api/key' && req.method === 'POST') {
        const b = await body(req);
        const host = b.host || undefined;
        if (b.number != null) { const n = String(b.number).replace(/\D/g, '').slice(0, 5); const r = await tv.tune({ number: n, host, appLink: state.appLink || undefined }); if (r && r.ok !== false) send('remote:tuned', n); json(res, 200, r && r.ok === false ? r : { ok: true }); return; }
        const kr = await (tv.keysLive || tv.keys)((b.keys || []).slice(0, 4), host); json(res, 200, kr && kr.ok === false ? kr : { ok: true }); return;
      }
      if (p === '/api/library') {
        const r = await ask('library', {});
        if (!r.ok) { json(res, 200, r); return; }
        libMap = new Map();
        const files = (r.files || []).map(f => { const id = crypto.createHash('sha1').update(f.path).digest('hex').slice(0, 16); libMap.set(id, f.path); return { id, name: f.name, size: f.size, mtime: f.mtime, raw: !!f.raw, drive: drive ? drive.state(f.path) : '' }; });
        json(res, 200, { ok: true, files, dir: r.dir || '', driveOn: !!r.driveOn }); return;
      }
      if (p === '/api/thumb') {
        const file = libMap.get(u.searchParams.get('id') || '');
        if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
        const jpg = await thumbOf(file);
        if (!jpg) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpg.length, 'Cache-Control': 'private, max-age=86400' }); res.end(jpg); return;
      }
      if (p === '/api/video') {
        const file = libMap.get(u.searchParams.get('id') || '');
        if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
        const size = fs.statSync(file).size;
        const ext = path.extname(file).toLowerCase();
        const type = ext === '.webm' ? 'video/webm' : ext === '.mkv' ? 'video/x-matroska' : ext === '.mov' ? 'video/quicktime' : 'video/mp4';
        const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
        if (m) {
          let a = m[1] === '' ? Math.max(0, size - (+m[2] || 0)) : +m[1];
          let b = m[1] !== '' && m[2] !== '' ? Math.min(+m[2], size - 1) : size - 1;
          if (a >= size || a > b) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); res.end(); return; }
          res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1, 'Cache-Control': 'no-store' });
          fs.createReadStream(file, { start: a, end: b }).pipe(res);
        } else {
          // ?dl=1: a download (the phone saves it to Files / Downloads)
          const dl = u.searchParams.get('dl') === '1' ? { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(path.basename(file)) } : {};
          res.writeHead(200, Object.assign({ 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size, 'Cache-Control': 'no-store' }, dl));
          fs.createReadStream(file).pipe(res);
        }
        return;
      }
      if (p === '/api/cmd' && req.method === 'POST') { const b = await body(req); json(res, 200, await ask(String(b.cmd || ''), b.args)); return; }
      json(res, 404, { ok: false });
    } catch (e) { json(res, 500, { ok: false, err: String(e && e.message || e) }); }
  }

  // one still per file (a minute and a half in, past the opening; 2s in for short clips), two at a time
  let thumbRun = 0; const thumbWait = [];
  async function thumbOf(file) {
    const st = fs.statSync(file);
    const dir = dataFile('thumbs'); try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    const out = path.join(dir, crypto.createHash('sha1').update(file + '|' + st.size + '|' + st.mtimeMs).digest('hex').slice(0, 20) + '.jpg');
    if (fs.existsSync(out)) return fs.readFileSync(out);
    if (thumbRun >= 2) await new Promise(r => thumbWait.push(r));
    thumbRun++;
    try {
      const grab = ss => new Promise(r => { const pr = spawn(ffPath(), ['-hide_banner', '-nostdin', '-y', '-ss', String(ss), '-i', file, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '6', out], { windowsHide: true }); pr.on('error', () => r(1)); pr.on('close', r); });
      if ((await grab(90)) !== 0 || !fs.existsSync(out) || !fs.statSync(out).size) await grab(2);
      return fs.existsSync(out) && fs.statSync(out).size ? fs.readFileSync(out) : null;
    } finally { thumbRun--; const n = thumbWait.shift(); if (n) n(); }
  }

  // stop asking the page for preview frames once no phone is looking
  setInterval(() => {
    if (fastOn && Date.now() > fastUntil) { fastOn = false; if (wantUntil) send('remote:wantFrame', true); }
    if (wantUntil && Date.now() > wantUntil) { wantUntil = 0; send('remote:wantFrame', false); }
  }, 1000);

  function configure(on) {
    return new Promise(resolve => {
      if (!on) { if (server) { server.close(); server = null; } lastErr = ''; resolve(info()); return; }
      if (server) { resolve(info()); return; }
      const s = http.createServer((q, r) => { handle(q, r).catch(() => { try { r.writeHead(500); r.end(); } catch (_) {} }); });
      s.on('error', e => { lastErr = e.code === 'EADDRINUSE' ? 'הפורט ' + cfg.port + ' תפוס על ידי תוכנה אחרת' : String(e.message || e); server = null; resolve(info()); });
      s.listen(cfg.port, '0.0.0.0', () => { server = s; lastErr = ''; resolve(info()); });
    });
  }

  // phone notifications through ntfy (free app). JSON publishing keeps Hebrew titles intact.
  function push(topic, title, body2, o) {
    return new Promise(resolve => {
      if (!topic || !/^[\w-]{6,64}$/.test(topic)) { resolve(false); return; }
      const msg = { topic, title: String(title || '').slice(0, 200), message: String(body2 || ' ').slice(0, 1000), tags: ['tv'] };
      // buttons (Elior 6.12): the phone calls Recut itself - Tailscale's address first (works away from home too), else the home network's
      if (o && server && (o.stop || o.retry)) {
        const ips = lanIps(), ip = ips.find(a => a.startsWith('100.')) || ips[0];
        const id = encodeURIComponent(String(o.stop || o.retry)), base = 'http://' + ip + ':' + cfg.port + '/api/act/';
        if (ip) msg.actions = [o.stop ? { action: 'http', label: 'עצור', url: base + 'stop?id=' + id + '&k=' + cfg.actKey, method: 'GET', clear: true } : { action: 'http', label: 'נסה שוב', url: base + 'retry?id=' + id + '&k=' + cfg.actKey, method: 'GET', clear: true }];
      }
      const data = Buffer.from(JSON.stringify(msg));
      const req = https.request({ hostname: 'ntfy.sh', path: '/', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }, timeout: 10000 }, r => { r.resume(); resolve(r.statusCode < 300); });
      req.on('error', () => resolve(false)); req.on('timeout', () => { req.destroy(); resolve(false); });
      req.end(data);
    });
  }

  return { configure, info };
}

module.exports = { create };
