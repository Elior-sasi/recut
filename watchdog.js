// Recut - the guard (Elior 5.12: a 45-minute screen recording was lost and nobody knew Recut had crashed).
// Lives in the main process, so it survives the page: crash log, notification (PC + phone), the page reloaded and told
// to go on recording; a page that stopped answering; and a tiny helper process that starts Recut again when the whole
// app dies in the middle of a recording.
const { app, ipcMain, Notification, crashReporter, powerMonitor } = require('electron');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

const TEST = !!process.env.RECUT_WD_TEST;
const STALE_WARN = TEST ? 6e3 : 60e3, STALE_KILL = TEST ? 12e3 : 150e3;

function create({ getWin, iconDir }) {
  const dir = app.getPath('userData');
  const F = n => path.join(dir, n);
  const logFile = F('crash.log'), healthFile = F('health.log'), aliveFile = F('alive.json');
  const rotate = (f, max) => { try { if (fs.statSync(f).size > max) { try { fs.unlinkSync(f + '.old'); } catch (_) {} fs.renameSync(f, f + '.old'); } } catch (_) {} };
  const log = (what, o) => { try { rotate(logFile, 512e3); fs.appendFileSync(logFile, JSON.stringify(Object.assign({ t: new Date().toISOString(), v: app.getVersion(), what }, o || {})) + '\n'); } catch (_) {} };
  try { crashReporter.start({ uploadToServer: false, compress: false }); } catch (_) {} // minidumps stay in userData/Crashpad

  let beat = null, beatAt = 0, started = Date.now(), warned = false, pending = null, reloads = [], lastTick = Date.now(), gaveUp = false;
  const recNames = b => ((b && b.rec) || []).map(r => r.name || 'הקלטה').join(', ');
  const mem = () => { try { const o = {}; for (const m of app.getAppMetrics()) { const k = m.type === 'Browser' ? 'main' : m.type === 'Tab' ? 'page' : m.type === 'GPU' ? 'gpu' : 'other'; o[k] = (o[k] || 0) + Math.round((m.memory.workingSetSize || 0) / 1024); } return o; } catch (_) { return {}; } };
  const push = (title, body) => { // the phone (ntfy), straight from main - the page may be the thing that died
    const topic = beat && beat.ntfy; if (!topic || !/^[\w-]{6,64}$/.test(topic)) return;
    try {
      const data = Buffer.from(JSON.stringify({ topic, title: String(title).slice(0, 200), message: String(body || ' ').slice(0, 1000), tags: ['warning'], priority: 4 }));
      const req = https.request({ hostname: 'ntfy.sh', path: '/', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }, timeout: 10000 }, r => r.resume());
      req.on('error', () => {}); req.on('timeout', () => req.destroy()); req.end(data);
    } catch (_) {}
  };
  const tell = (title, body) => { try { new Notification({ title, body, icon: path.join(iconDir, 'normal.png') }).show(); } catch (_) {} push(title, body); };
  const writeAlive = clean => { try { fs.writeFileSync(aliveFile, JSON.stringify({ pid: process.pid, t: Date.now(), clean: !!clean, rec: clean ? [] : ((beat && beat.rec) || []), ntfy: (beat && beat.ntfy) || '' })); } catch (_) {} };

  // why the last run died, from Windows' own logs (Elior 9.12: no crash.log line, no minidump, no WER report): Application
  // events about Recut (1000 crash / 1002 hang / 1026 .NET) and System events (41 power lost / 6008 unexpected shutdown /
  // 1074 restart by a program) from 10 minutes before to 5 after → crash.log 'win-events'
  function winEvents(at) {
    if (process.platform !== 'win32' || TEST) return;
    const q = (log, ids) => new Promise(res => {
      const p = spawn('wevtutil', ['qe', log, '/q:*[System[(' + ids.map(i => 'EventID=' + i).join(' or ') + ') and TimeCreated[timediff(@SystemTime) <= ' + Math.round(Date.now() - at + 600e3) + ']]]', '/f:text', '/c:30', '/rd:true'], { windowsHide: true });
      let out = ''; p.stdout.on('data', d => { out += d.toString(); if (out.length > 200e3) out = out.slice(0, 200e3); }); p.on('error', () => res('')); p.on('close', () => res(out));
    });
    Promise.all([q('Application', [1000, 1002, 1026]), q('System', [41, 6008, 1074])]).then(([a, sy]) => {
      const pick = (txt, must) => txt.split(/\r?\n(?=Event\[\d+\])/).filter(e => {
        const m = /Date:\s*(\S+)/.exec(e); const t = m ? Date.parse(m[1]) : NaN;
        return (!must || must.test(e)) && (!isFinite(t) || (t > at - 600e3 && t < at + 300e3));
      }).map(e => e.replace(/\s+/g, ' ').slice(0, 1200)).slice(0, 5);
      log('win-events', { at: new Date(at).toISOString(), app: pick(a, /recut/i), system: pick(sy) });
    }).catch(() => {});
  }
  // the run before this one: did it end by itself?
  let prev = null; try { prev = JSON.parse(fs.readFileSync(aliveFile, 'utf8')); } catch (_) {}
  if (process.env.RECUT_EPG_MOCK && !process.env.RECUT_WD_HELPER) prev = null; // the self tests: a test run that was killed must not make the next one resume its recording
  if (prev && !prev.clean) {
    const rec = prev.rec || [];
    log('app-died', { at: new Date(prev.t).toISOString(), rec });
    winEvents(prev.t);
    if (!rec.length && Date.now() - prev.t < 30 * 60e3) setTimeout(() => tell('Recut נסגר פתאום וחזר לעבוד', 'הוא נסגר ב-' + new Date(prev.t).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) + '. מה שהיה באמצע (שמירה, העלאה) ממשיך מעצמו.'), 15000);
    if (rec.length) {
      beat = { ntfy: prev.ntfy, rec: [] };
      pending = { whole: true, at: prev.t, reason: 'app-died', rec, fresh: Date.now() - prev.t < 10 * 60e3 };
    }
  }
  writeAlive(false);
  app.on('before-quit', () => writeAlive(true));
  app.on('will-quit', () => writeAlive(true));
  // Windows shutting down / signing out ends the app without will-quit: counted as a sudden exit, the helper started Recut
  // again during the shutdown and the next boot said "נסגר פתאום" - 'session-end' marks it clean
  app.on('browser-window-created', (_e, win) => { try { win.on('session-end', () => writeAlive(true)); } catch (_) {} });

  ipcMain.handle('wd:beat', (_e, b) => { beat = b || {}; beatAt = Date.now(); warned = false; });
  ipcMain.handle('wd:log', (_e, what, o) => { log(String(what || 'page').slice(0, 60), o && typeof o === 'object' ? o : { note: String(o || '').slice(0, 2000) }); });
  /* ---------- safe updates (Elior 5.12): a version counts as good once a recording (or the daily test recording) worked on
     it; a new version that crashes 3 times in its first 30 minutes, or fails the test recording twice, is marked bad and the
     last good one is installed back (its installer from the GitHub release, checked against that release's latest.yml) ---------- */
  const verFile = F('versions.json');
  let V = { good: '', bad: [], cur: '', curSince: 0, crashes: [], canary: null, canaryFails: 0, rolled: '' };
  try { V = Object.assign(V, JSON.parse(fs.readFileSync(verFile, 'utf8'))); } catch (_) {}
  const saveV = () => { try { fs.writeFileSync(verFile, JSON.stringify(V)); } catch (_) {} };
  const ver = app.getVersion();
  if (V.cur !== ver) { log('version', { from: V.cur, to: ver }); V.cur = ver; V.curSince = Date.now(); V.crashes = []; V.canaryFails = 0; saveV(); }
  const REPO = 'Elior-sasi/recut';
  const get = (url, n = 0) => new Promise((resolve, reject) => { // GitHub release assets redirect
    https.get(url, { headers: { 'User-Agent': 'Recut' }, timeout: 30000 }, r => {
      if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location && n < 5) { r.resume(); resolve(get(r.headers.location, n + 1)); return; }
      if (r.statusCode !== 200) { r.resume(); reject(new Error('HTTP ' + r.statusCode)); return; }
      const parts = []; r.on('data', d => parts.push(d)); r.on('end', () => resolve(Buffer.concat(parts))); r.on('error', reject);
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout')); });
  });
  let rolling = false;
  async function rollback(why) {
    if (rolling || !V.good || V.good === ver || V.rolled === ver) return false;
    rolling = true; V.rolled = ver; if (!V.bad.includes(ver)) V.bad.push(ver); V.bad = V.bad.slice(-10); saveV();
    log('rollback', { from: ver, to: V.good, why });
    if (!app.isPackaged || process.platform !== 'win32') { rolling = false; return false; }
    tell('Recut חוזר לגרסה הקודמת', 'גרסה ' + ver + ' לא יציבה אצלך (' + why + '). מתקין בחזרה את ' + V.good + '.');
    try {
      const base = 'https://github.com/' + REPO + '/releases/download/v' + V.good + '/';
      const yml = (await get(base + 'latest.yml')).toString('utf8');
      const want = (/sha512:\s*(\S+)/.exec(yml) || [])[1];
      const exe = await get(base + 'Recut-Setup.exe');
      const got = require('crypto').createHash('sha512').update(exe).digest('base64');
      if (!want || want !== got) throw new Error('the installer does not match its release');
      const to = path.join(app.getPath('temp'), 'Recut-Setup-' + V.good + '.exe'); fs.writeFileSync(to, exe);
      for (let i = 0; i < 360 && beat && (beat.rec || []).length; i++) await new Promise(r => setTimeout(r, 10e3)); // never under a recording
      spawn(to, ['/S', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
      writeAlive(true); setTimeout(() => app.quit(), 500);
      return true;
    } catch (e) { log('rollback-failed', { err: String(e && e.message || e) }); tell('Recut - החזרה לגרסה הקודמת נכשלה', String(e && e.message || e)); rolling = false; return false; }
  }
  const crashSeen = () => {
    const now = Date.now(); V.crashes = (V.crashes || []).filter(t => now - t < 30 * 60e3); V.crashes.push(now); saveV();
    if (V.good && V.good !== ver && now - V.curSince < 24 * 3600e3 && V.crashes.length >= 3) rollback('3 קריסות בחצי שעה');
  };
  if (prev && !prev.clean && (prev.rec || []).length) crashSeen();
  ipcMain.handle('wd:good', (_e, what) => { if (V.good !== ver) { V.good = ver; V.canaryFails = 0; saveV(); log('version-good', { by: String(what || '').slice(0, 40) }); } return true; });
  ipcMain.handle('wd:canary', (_e, r) => {
    V.canary = { t: Date.now(), ok: !!(r && r.ok), why: String((r && r.why) || '').slice(0, 300), v: ver };
    if (V.canary.ok) { V.canaryFails = 0; if (V.good !== ver) { V.good = ver; log('version-good', { by: 'canary' }); } }
    else { V.canaryFails = (V.canaryFails || 0) + 1; log('canary-failed', { why: V.canary.why, n: V.canaryFails }); if (V.canaryFails >= 2 && V.good && V.good !== ver) rollback('הקלטת הבדיקה נכשלה פעמיים'); }
    saveV(); return true;
  });
  const skipVersion = v => (V.bad || []).includes(String(v || ''));
  ipcMain.handle('wd:info', () => {
    let lines = []; try { lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).slice(-400).map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean); } catch (_) {}
    const week = Date.now() - 7 * 864e5, bad = lines.filter(l => /^(page-gone|app-died|hung-kill|no-beat)$/.test(l.what) && Date.parse(l.t) > week);
    return { dir, packaged: app.isPackaged, version: ver, good: V.good, bad: V.bad, newSince: V.curSince, canary: V.canary, mem: mem(), heapMb: beat && beat.heapMb, upMin: Math.round((Date.now() - started) / 60e3),
      crashes7: bad.filter(l => l.what !== 'no-beat').length, hangs7: bad.filter(l => l.what === 'no-beat').length,
      last: bad.slice(-6).reverse().map(l => ({ t: l.t, what: l.what, reason: l.reason || '', rec: ((l.rec || []).map(r => r.name).join(', ')), v: l.v })) };
  });
  ipcMain.handle('wd:openDir', () => { try { require('electron').shell.openPath(dir); } catch (_) {} return true; });

  const crashed = (win, reason, extra) => {
    const b = beat || {}, rec = b.rec || [], now = Date.now();
    crashSeen();
    log('page-gone', Object.assign({ reason, rec, heapMb: b.heapMb, mem: mem(), upMin: Math.round((now - started) / 60e3), lastBeatSec: beatAt ? Math.round((now - beatAt) / 1000) : null }, extra || {}));
    reloads = reloads.filter(t => now - t < 10 * 60e3); reloads.push(now);
    if (reloads.length > 5) { // something breaks it again and again: stop, say so
      if (!gaveUp) { gaveUp = true; tell('Recut קרס שוב ושוב', 'הפסקתי לנסות לטעון אותו מחדש. סגור ופתח את Recut. הפרטים ב-crash.log.'); }
      return;
    }
    tell(rec.length ? 'Recut קרס באמצע הקלטה' : 'Recut קרס ונטען מחדש', rec.length ? recNames(b) + ': מה שהוקלט עד עכשיו נשמר. חוזר להקליט…' : 'הוא חוזר לעבוד בעצמו.');
    pending = { at: now, reason, rec, fresh: true };
    beat = { ntfy: b.ntfy, rec: [] }; beatAt = 0; warned = false;
    setTimeout(() => { try { if (!win.isDestroyed()) win.webContents.reload(); } catch (e) { log('reload-failed', { err: String(e) }); } }, 800);
  };

  function watch(win) {
    const wc = win.webContents;
    wc.on('render-process-gone', (_e, d) => { if (d && d.reason === 'clean-exit') return; crashed(win, (d && d.reason) || 'gone', { exitCode: d && d.exitCode }); });
    win.on('unresponsive', () => log('unresponsive', { rec: (beat && beat.rec) || [], mem: mem() }));
    win.on('responsive', () => log('responsive'));
    wc.on('did-finish-load', () => {
      beatAt = 0; warned = false;
      if (!pending) return;
      const p = pending; pending = null;
      // with a user gesture: the screen can be captured again without a click
      setTimeout(() => { wc.executeJavaScript('window.__recutCrashResume ? window.__recutCrashResume(' + JSON.stringify(p) + ') : "none"', true).then(r => log('resume', { result: r })).catch(e => log('resume-failed', { err: String(e) })); }, TEST ? 2500 : 4000);
    });
  }
  app.on('child-process-gone', (_e, d) => { if (d && d.reason !== 'clean-exit') log('child-gone', { type: d.type, reason: d.reason, exitCode: d.exitCode, name: d.name || d.serviceName }); });
  try { powerMonitor.on('resume', () => { beatAt = 0; lastTick = Date.now(); log('pc-woke'); }); } catch (_) {}

  // the page stopped answering (no beat): say so after a minute; after 2.5 minutes it is killed and reloaded like a crash
  setInterval(() => {
    const now = Date.now(), slept = now - lastTick > 30e3; lastTick = now;
    writeAlive(false);
    if (slept) { beatAt = 0; return; }
    const win = getWin(); if (!win || win.isDestroyed() || !beatAt || gaveUp) return;
    const stale = now - beatAt, rec = (beat && beat.rec) || [];
    if (stale > STALE_WARN && !warned) {
      warned = true; log('no-beat', { sec: Math.round(stale / 1000), rec, mem: mem() });
      if (rec.length) tell('Recut לא מגיב באמצע הקלטה', recNames(beat) + ': אם הוא לא יחזור תוך דקה וחצי, אטען אותו מחדש ואמשיך להקליט.');
    }
    if (stale > STALE_KILL) { log('hung-kill', { sec: Math.round(stale / 1000) }); beatAt = 0; try { win.webContents.forcefullyCrashRenderer(); } catch (_) { crashed(win, 'hung'); } }
  }, TEST ? 2000 : 10e3);

  // memory once a minute while recording (what grows before a crash) - health.log
  setInterval(() => {
    const rec = (beat && beat.rec) || []; if (!rec.length) return;
    try { rotate(healthFile, 1e6); fs.appendFileSync(healthFile, JSON.stringify({ t: new Date().toISOString(), rec: rec.length, recMin: Math.round((Date.now() - (rec[0].t0 || Date.now())) / 60e3), heapMb: beat.heapMb, mem: mem() }) + '\n'); } catch (_) {}
  }, TEST ? 3000 : 60e3);

  /* where the time goes while recording (Elior 7.12: two FREE TV recordings at once came out at ~20 of 25 frames a second
     whatever the codec / window / GPU - find the part that is full): every 5s CPU per process, named by what it shows
     (Recut's page / FREE TV window 1 / 2 / the GPU), the page's own numbers from the beat (main-thread lag, each card's
     frames a second) and, every 10s on Windows, GPU engine use (3D / video decode / video encode / copy) per process -
     WMI class names, not the localized counter names. userData/perf.log */
  const perfFile = F('perf.log'); let gpuNow = null, gpuBusy = false;
  const label = () => { const m = {}; try { const { webContents } = require('electron'); for (const w of webContents.getAllWebContents()) { let pid = 0; try { pid = w.getOSProcessId(); } catch (_) {} if (!pid) continue; const u = String(w.getURL() || ''), t = String(w.getTitle() || ''); m[pid] = /freetv/i.test(u) ? 'ftv' + (/\(2\)/.test(t) ? '2' : '1') : /index\.html|^file:/i.test(u) ? 'page' : (u.split('/')[2] || 'web').slice(0, 30); } } catch (_) {} return m; };
  const gpuRead = () => {
    if (process.platform !== 'win32' || gpuBusy) return; gpuBusy = true;
    const ps = "Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | Where-Object { $_.UtilizationPercentage -gt 0 } | ForEach-Object { $_.Name + '=' + $_.UtilizationPercentage }";
    let out = ''; let p; try { p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }); } catch (_) { gpuBusy = false; return; }
    const to = setTimeout(() => { try { p.kill(); } catch (_) {} }, 8000);
    p.stdout.on('data', d => { out += d; }); p.on('error', () => { clearTimeout(to); gpuBusy = false; });
    p.on('close', () => { clearTimeout(to); gpuBusy = false; const g = {}; for (const l of out.split(/\r?\n/)) { const m = l.match(/pid_(\d+).*engtype_([\w ]+?)=(\d+)/); if (!m) continue; const k = m[1] + ':' + m[2].trim(); g[k] = (g[k] || 0) + +m[3]; } gpuNow = g; });
  };
  setInterval(() => {
    const rec = (beat && beat.rec) || []; if (!rec.length && !(beat && beat.web)) return;
    try {
      const L = label(), procs = [];
      for (const m of app.getAppMetrics()) { const who = m.type === 'Browser' ? 'main' : m.type === 'GPU' ? 'gpu' : L[m.pid] || (m.type === 'Utility' ? (m.serviceName || m.name || 'utility').replace(/^.*\./, '') : m.type.toLowerCase()); procs.push({ who, pid: m.pid, cpu: Math.round((m.cpu && m.cpu.percentCPUUsage || 0) * 10) / 10, mb: Math.round((m.memory.workingSetSize || 0) / 1024) }); }
      let gpu = null; if (gpuNow) { gpu = {}; const byPid = {}; for (const p of procs) byPid[p.pid] = p.who; for (const k in gpuNow) { const [pid, eng] = k.split(':'); const n = (byPid[pid] || 'pid' + pid) + ':' + eng; gpu[n] = (gpu[n] || 0) + gpuNow[k]; } }
      rotate(perfFile, 2e6);
      fs.appendFileSync(perfFile, JSON.stringify({ t: new Date().toISOString(), rec: rec.map(r => ({ name: String(r.name || '').slice(0, 40), fps: r.fps, ts: r.ts || undefined, pq: r.pq || undefined })), lag: beat.lagMs, procs, gpu }) + '\n');
    } catch (_) {}
  }, TEST ? 2000 : 5000);
  setInterval(() => { const rec = (beat && beat.rec) || []; if (rec.length) gpuRead(); }, 10e3);

  // the whole app dying (not only the page): a helper process waits for that and starts Recut again - always, not only when a
  // recording was running (Elior 9.12: it vanished at 14:02 right after saving a 2-hour film, with no log, and stayed closed;
  // the phone showed a black screen). At most 3 times in 30 minutes (userData/wd-restarts.json), so a start that dies at once
  // doesn't loop
  const helper = () => {
    if (!app.isPackaged && !process.env.RECUT_WD_HELPER) return;
    try {
      const js = F('wd-helper.js');
      fs.writeFileSync(js, `const fs=require('fs'),cp=require('child_process');const [pid,alive,exe]=[+process.argv[2],process.argv[3],process.argv[4]];const args=process.argv.slice(5);
setInterval(()=>{let up=true;try{process.kill(pid,0)}catch(e){up=e.code==='EPERM'}if(up)return;
let a=null;try{a=JSON.parse(fs.readFileSync(alive,'utf8'))}catch(_){}
let go=!!(a&&a.pid===pid&&!a.clean);const rf=require('path').join(require('path').dirname(alive),'wd-restarts.json');
if(go){let ts=[];try{ts=JSON.parse(fs.readFileSync(rf,'utf8')).filter(t=>Date.now()-t<30*60e3)}catch(_){}if(ts.length>=3)go=false;else{ts.push(Date.now());try{fs.writeFileSync(rf,JSON.stringify(ts))}catch(_){}}}
if(go){try{const env=Object.assign({},process.env);delete env.ELECTRON_RUN_AS_NODE;cp.spawn(exe,args,{detached:true,stdio:'ignore',env}).unref()}catch(_){}}
process.exit(0)},3000);`);
      const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
      const extra = app.isPackaged ? ['--recovered'] : process.argv.slice(1).concat('--recovered');
      spawn(process.execPath, [js, String(process.pid), aliveFile, process.execPath, ...extra], { detached: true, stdio: 'ignore', windowsHide: true, env }).unref();
    } catch (e) { log('helper-failed', { err: String(e) }); }
  };
  helper();

  return { watch, log, skipVersion };
}

module.exports = { create };
