// ADB over the network (the streamer's "USB debugging" / network debugging, port 5555): opens a TV app by its
// package name exactly - the Google TV remote protocol has no "open app X" command, only links.
// Google's platform-tools (adb) are downloaded once into userData/adb on first use.
const path = require('path'), fs = require('fs'), https = require('https');
const { execFile } = require('child_process');

module.exports.create = ({ dataFile }) => {
  const dir = dataFile('adb');
  const win = process.platform === 'win32';
  const exe = () => path.join(dir, 'platform-tools', win ? 'adb.exe' : 'adb');
  const URL = 'https://dl.google.com/android/repository/platform-tools-latest-' + (win ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux') + '.zip';

  function download(url, file, left = 5) {
    return new Promise((res, rej) => {
      https.get(url, { headers: { 'User-Agent': 'Recut' } }, r => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && left) { r.resume(); return download(new global.URL(r.headers.location, url).href, file, left - 1).then(res, rej); }
        if (r.statusCode !== 200) { r.resume(); return rej(new Error('הורדת adb נכשלה (' + r.statusCode + ')')); }
        const out = fs.createWriteStream(file); r.pipe(out);
        out.on('finish', () => out.close(() => res())); out.on('error', rej); r.on('error', rej);
      }).on('error', rej);
    });
  }
  let busy = null;
  function ensure() {
    if (fs.existsSync(exe())) return Promise.resolve();
    if (busy) return busy;
    busy = (async () => {
      fs.mkdirSync(dir, { recursive: true });
      const zip = path.join(dir, 'pt.zip');
      await download(URL, zip);
      await new Promise((res, rej) => execFile(win ? 'tar' : 'unzip', win ? ['-xf', zip, '-C', dir] : ['-o', '-q', zip, '-d', dir], { windowsHide: true }, e => e ? rej(e) : res()));
      try { fs.unlinkSync(zip); } catch (_) {}
      if (!win) try { fs.chmodSync(exe(), 0o755); } catch (_) {}
      if (!fs.existsSync(exe())) throw new Error('adb לא נמצא אחרי ההורדה');
    })().finally(() => { busy = null; });
    return busy;
  }
  const run = (args, timeout = 15000) => new Promise(res => execFile(exe(), args, { windowsHide: true, timeout }, (e, out, err) => res({ code: e ? (e.code || 1) : 0, out: String(out || '') + String(err || '') })));
  const target = host => /:\d+$/.test(host) ? host : host + ':5555';

  // connect + say what state the streamer is in: device (ready) / unauthorized (approve on the TV) / no connection
  async function connect(host) {
    try { await ensure(); } catch (e) { return { ok: false, err: String(e.message || e) }; }
    const t = target(host);
    const c = await run(['connect', t], 12000);
    if (/cannot|failed|refused|unable|timed out/i.test(c.out) && !/already connected|connected to/i.test(c.out)) return { ok: false, state: 'none', err: 'אין חיבור ADB לסטרימר (' + c.out.trim().slice(0, 120) + ')' };
    for (let i = 0; i < 6; i++) {
      const s = (await run(['-s', t, 'get-state'], 5000)).out.trim();
      if (s === 'device') return { ok: true, state: 'device' };
      if (/unauthorized/i.test(s) && i === 5) return { ok: false, state: 'unauthorized', err: 'צריך לאשר בטלוויזיה את "לאפשר ניפוי באגים" (סמן "תמיד מהמחשב הזה")' };
      await new Promise(r => setTimeout(r, 1500));
    }
    return { ok: false, state: 'offline', err: 'הסטרימר לא ענה ל-ADB' };
  }
  // open the app's TV launcher screen by package name
  async function launch(host, pkg) {
    const c = await connect(host);
    if (!c.ok) return c;
    const r = await run(['-s', target(host), 'shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LEANBACK_LAUNCHER', '1'], 15000);
    if (/Events injected: 1/.test(r.out)) return { ok: true };
    const r2 = await run(['-s', target(host), 'shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], 15000);
    return /Events injected: 1/.test(r2.out) ? { ok: true } : { ok: false, err: 'ADB לא הצליח לפתוח את ' + pkg + ': ' + (r.out + r2.out).trim().slice(0, 160) };
  }
  // remote keys through ADB (`input keyevent`): they always arrive, unlike the TV-remote protocol's fire-and-forget keys
  // (1.12: OK / "לצפייה" / BACK from Recut got lost while the remote connection looked alive)
  async function keys(host, codes, gapMs = 180) {
    const list = (codes || []).filter(c => /^KEYCODE_[A-Z0-9_]+$/.test(c)).slice(0, 40);
    if (!list.length) return { ok: true };
    const c = await connect(host);
    if (!c.ok) return c;
    const cmd = list.map(k => 'input keyevent ' + k).join('; sleep ' + (gapMs / 1000).toFixed(2) + '; ');
    const r = await run(['-s', target(host), 'shell', cmd], 8000 + list.length * 1500);
    return r.code === 0 ? { ok: true } : { ok: false, err: r.out.trim().slice(0, 200) || ('adb ' + r.code) };
  }
  // close the app and open it again (a cold start lands on its live TV, not on a page left open by a search)
  async function restart(host, pkg) {
    const c = await connect(host);
    if (!c.ok) return c;
    await run(['-s', target(host), 'shell', 'am', 'force-stop', pkg], 10000);
    await new Promise(r => setTimeout(r, 800));
    return launch(host, pkg);
  }
  // the package of the app in front (for checks)
  async function front(host) {
    const c = await connect(host);
    if (!c.ok) return c;
    const r = await run(['-s', target(host), 'shell', 'dumpsys', 'activity', 'activities'], 10000);
    const m = /(?:mResumedActivity|topResumedActivity)[^\n]*?\s([\w.]+)\/[\w.$]+/.exec(r.out);
    return { ok: true, app: m ? m[1] : null };
  }
  // a diagnostic look: a screenshot through ADB (black where video is protected), what the media session reports, which screen is in front
  async function probe(host) {
    const c = await connect(host);
    if (!c.ok) return c;
    const t = target(host);
    const png = await new Promise(res => execFile(exe(), ['-s', t, 'exec-out', 'screencap', '-p'], { windowsHide: true, timeout: 15000, encoding: 'buffer', maxBuffer: 64 << 20 }, (e, out) => res(e ? null : out)));
    const ms = (await run(['-s', t, 'shell', 'dumpsys', 'media_session'], 10000)).out;
    const win = (await run(['-s', t, 'shell', 'dumpsys', 'window'], 10000)).out;
    const act = (await run(['-s', t, 'shell', 'dumpsys', 'activity', 'activities'], 10000)).out;
    const focus = [/mCurrentFocus=[^\n]*/, /mFocusedApp=[^\n]*/].map(re => (re.exec(win) || [''])[0]).concat([/(?:topResumedActivity|mResumedActivity|ResumedActivity)[^\n]*/.exec(act) || ['']].map(x => x[0])).filter(Boolean).join('\n');
    // keep the media-session part short: the sessions with their state and metadata
    const msShort = ms.split('\n').filter(l => /package=|state=|metadata|description=|active=|PlaybackState|position|duration|title/i.test(l)).slice(0, 60).join('\n');
    // the on-screen UI tree (texts + which element has focus) - if the app uses normal Android views
    const ui = await uiTree(host);
    const au = (await run(['-s', t, 'shell', 'dumpsys', 'audio'], 10000)).out;
    const audio = au.split('\n').filter(l => /AudioPlaybackConfiguration|piid:/.test(l)).slice(0, 40).join('\n');
    return { ok: true, audio, png: png && png.length > 100 ? png.toString('base64') : null, media: msShort || ms.slice(0, 3000), focus, ui };
  }
  // the streamer's screen as PNG: under STING+'s DRM the programme is black here, its ads and pages are not (Elior 2.12)
  async function shot(host) {
    const t = target(host);
    if ((await run(['-s', t, 'get-state'], 4000)).out.trim() !== 'device') { const c = await connect(host); if (!c.ok) return null; }
    return new Promise(res => execFile(exe(), ['-s', t, 'exec-out', 'screencap', '-p'], { windowsHide: true, timeout: 8000, encoding: 'buffer', maxBuffer: 64 << 20 }, (e, out) => res(e ? null : out)));
  }
  // uiautomator dump → [{text, desc, id, cls, focused, bounds}] (only nodes with something to say)
  async function uiTree(host) {
    const t = target(host);
    // reconnect if the adb server or the link dropped (cheap when already connected)
    if ((await run(['-s', t, 'get-state'], 4000)).out.trim() !== 'device') { const c = await connect(host); if (!c.ok) return c; }
    const d = await run(['-s', t, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], 20000);
    let xml = d.out;
    if (!/<hierarchy/.test(xml)) { await run(['-s', t, 'shell', 'uiautomator', 'dump', '/sdcard/recut-ui.xml'], 20000); xml = (await run(['-s', t, 'shell', 'cat', '/sdcard/recut-ui.xml'], 10000)).out; }
    if (!/<hierarchy/.test(xml)) return { ok: false, err: (d.out || '').trim().slice(0, 200) };
    const nodes = [];
    const at = (n, a) => { const m = new RegExp(' ' + a + '="([^"]*)"').exec(n); return m ? m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#10;/g, ' ') : ''; };
    for (const m of xml.matchAll(/<node [^>]*>/g)) {
      const n = m[0], text = at(n, 'text'), desc = at(n, 'content-desc'), focused = at(n, 'focused') === 'true';
      if (!text && !desc && !focused) continue;
      nodes.push({ text, desc, id: at(n, 'resource-id').replace(/^.*:id\//, ''), cls: at(n, 'class').replace(/^.*\./, ''), focused, bounds: at(n, 'bounds') });
    }
    return { ok: true, count: (xml.match(/<node /g) || []).length, nodes, xml: xml.slice(0, 600000) };
  }
  // copy an installed app's APK(s) off the streamer (for checking which links/screens the installed version has)
  async function pullApk(host, pkg, dir) {
    const c = await connect(host); if (!c.ok) return c;
    const t = target(host);
    const r = await run(['-s', t, 'shell', 'pm', 'path', pkg], 10000);
    const paths = (r.out.match(/package:(\S+)/g) || []).map(x => x.slice(8));
    if (!paths.length) return { ok: false, err: 'האפליקציה ' + pkg + ' לא נמצאה בסטרימר' };
    const ver = ((await run(['-s', t, 'shell', 'dumpsys', 'package', pkg], 10000)).out.match(/versionName=(\S+)/) || [])[1] || '';
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    for (const src of paths) {
      const name = pkg + (ver ? '-' + ver : '') + (paths.length > 1 ? '-' + path.basename(src) : '.apk');
      const dst = path.join(dir, name.replace(/[\\/:*?"<>|]/g, '_'));
      const pr = await run(['-s', t, 'pull', src, dst], 180000);
      if (pr.code) return { ok: false, err: 'ההעתקה נכשלה: ' + pr.out.trim().slice(0, 160) };
      files.push(dst);
    }
    return { ok: true, files, version: ver };
  }
  // the streamer's HDMI sound: with surround on "auto" it may send Dolby (AC3/E-AC3) as-is, which a capture card records as
  // silence (seen: VOD episodes saved silent). "Never" (1) makes it send plain stereo PCM.
  async function audioOut(host, set) {
    const c = await connect(host); if (!c.ok) return c;
    const t = target(host);
    if (set != null) await run(['-s', t, 'shell', 'settings', 'put', 'global', 'encoded_surround_output', String(set)], 10000);
    const v = (await run(['-s', t, 'shell', 'settings', 'get', 'global', 'encoded_surround_output'], 10000)).out.trim();
    return { ok: true, value: v };
  }
  // Android's animation scales (FREE TV's player bar fades out over ~0.5s; at 0 it's gone at once): read them, or set all three
  const ANIM = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'];
  async function anim(host, vals) {
    const c = await connect(host); if (!c.ok) return c;
    const t = target(host);
    if (vals) for (let i = 0; i < 3; i++) { const v = +vals[i]; if (isFinite(v) && v >= 0 && v <= 10) await run(['-s', t, 'shell', 'settings', 'put', 'global', ANIM[i], String(v)], 10000); }
    const out = [];
    for (const k of ANIM) { const v = (await run(['-s', t, 'shell', 'settings', 'get', 'global', k], 10000)).out.trim(); out.push(v === 'null' || v === '' ? 1 : +v); }
    return { ok: true, value: out };
  }
  // is a media player playing right now? (idea from ah4c's audioPiids: `dumpsys audio` lists every player with its state,
  // also while DRM keeps the screenshot black) - optionally only the players of one app (its uid)
  const uidOf = new Map();
  async function playing(host, pkg) {
    const t = target(host);
    if ((await run(['-s', t, 'get-state'], 4000)).out.trim() !== 'device') { const c = await connect(host); if (!c.ok) return c; }
    let uid = null;
    if (pkg && /^[a-z][\w]*(\.[\w]+)+$/i.test(pkg)) {
      if (!uidOf.has(pkg)) { const m = /uid:(\d+)/.exec((await run(['-s', t, 'shell', 'cmd', 'package', 'list', 'packages', '-U', pkg], 8000)).out); uidOf.set(pkg, m ? m[1] : null); }
      uid = uidOf.get(pkg);
    }
    const r = await run(['-s', t, 'shell', 'dumpsys', 'audio'], 10000);
    if (r.code) return { ok: false, err: r.out.trim().slice(0, 160) };
    return Object.assign({ ok: true }, parsePlayers(r.out, uid));
  }
  return { connect, launch, restart, keys, front, ensure, probe, uiTree, pullApk, audioOut, shot, anim, playing };
};
// the media players in `dumpsys audio` (AudioPlaybackConfiguration lines): started = sound is being played now
function parsePlayers(dump, uid) {
  const players = [];
  for (const line of String(dump || '').split('\n')) {
    if (!/AudioPlaybackConfiguration|piid:/.test(line) || !/state:/.test(line)) continue;
    const st = (/state:(\w+)/.exec(line) || [])[1] || '';
    const u = (/u\/pid:(\d+)/.exec(line) || [])[1] || '';
    const media = /USAGE_MEDIA|CONTENT_TYPE_MOVIE|CONTENT_TYPE_MUSIC/.test(line);
    if (!media) continue;
    if (uid && u && u !== String(uid)) continue;
    players.push({ piid: (/piid:(\d+)/.exec(line) || [])[1] || '', state: st, uid: u });
  }
  return { playing: players.some(p => p.state === 'started'), players: players.length, paused: players.some(p => p.state === 'paused') };
}
module.exports.parsePlayers = parsePlayers;
