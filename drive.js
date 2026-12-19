// Recut - automatic upload of saved episodes to the user's Google Drive.
// Uses rclone (bundled, resources/rclone/rclone.exe) with its own Google sign-in, so no Google Cloud project is needed.
// Scope drive.file: Recut sees only the files it uploaded, nothing else in the Drive.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCOPE_B64 = 'eyAic2NvcGUiOiJkcml2ZS5maWxlIiB9'; // { "scope":"drive.file" } (no padding, so any base64 reader agrees)

const STALL_MS = +process.env.RECUT_DRIVE_STALL_MS || 5 * 60e3;
// all bytes sent but Google's answer never came (rclone.log 7.12: 100% for 4-5 min, again and again) - stop after this long at 100%
const AT100_MS = +process.env.RECUT_DRIVE_AT100_MS || 90e3;
function create({ app, dataFile, readJson, writeJson, send, notify }) {
  const MOCK = process.env.RECUT_DRIVE_MOCK || ''; // tests: "upload" = copy into this folder
  const conf = dataFile('rclone.conf');
  const exe = () => {
    const cands = [
      path.join(process.resourcesPath || '', 'rclone', 'rclone.exe'),
      path.join(__dirname, 'resources', 'rclone', process.platform === 'win32' ? 'rclone.exe' : 'rclone')
    ];
    return cands.find(p => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || '';
  };
  let q = readJson('drive-queue.json', { items: [] });
  const saveQ = () => { q.items = q.items.slice(-300); writeJson('drive-queue.json', q); };
  // an upload cut off by a restart (1.12: an update in the middle of episode 27's upload) goes back to the queue
  for (const it of q.items) if (it.status === 'uploading') { it.status = 'queued'; it.pct = 0; }
  // older 'failed' entries whose file was deleted are not failures either (6.12: three of them kept the warning on)
  for (const it of q.items) if (it.status === 'failed' && /לא קיים/.test(it.err || '')) it.status = 'gone';
  // 6.12: "פרק 6.mp4" failed "קוד null" 6 times - each try was rclone killed by Recut quitting for an update / restart, not a
  // real failure. Those kills no longer count; a failed upload whose file is still here gets a fresh start (once per 6h)
  const revive = () => {
    let n = 0;
    for (const it of q.items) {
      if (it.status !== 'failed' || /לא קיים/.test(it.err || '') || Date.now() - (it.revivedAt || 0) < 6 * 3600e3) continue;
      try { if (!fs.statSync(it.path).isFile()) continue; } catch (_) { continue; }
      it.status = 'queued'; it.tries = 0; it.after = 0; it.revivedAt = Date.now(); n++;
    }
    return n;
  };
  revive(); try { subsFollow(); } catch (_) {}
  let running = false, authProc = null, current = null, upProc = null, quitting = false;

  const connected = () => !!MOCK || (fs.existsSync(conf) && /token\s*=/.test(fs.readFileSync(conf, 'utf8')));
  const scope = () => { try { return (/scope\s*=\s*(\S+)/.exec(fs.readFileSync(conf, 'utf8')) || [])[1] || 'drive'; } catch (_) { return MOCK ? 'drive' : ''; } };
  const status = () => ({
    available: !!MOCK || !!exe(), connected: connected(), full: scope() === 'drive',
    items: q.items.slice(-300).map(i => ({ id: i.id, path: i.path, name: path.basename(i.path), status: i.status, err: i.err || '', pct: i.id === (current && current.id) ? current.pct : (i.status === 'done' ? 100 : 0), t: i.t }))
  });
  const update = () => send('drive:update', status());

  function connect(full) {
    return new Promise(resolve => {
      if (MOCK) { resolve({ ok: true }); return; }
      const bin = exe();
      if (!bin) { resolve({ ok: false, err: 'רכיב ההעלאה חסר בהתקנה - עדכן את Recut' }); return; }
      if (authProc) { try { authProc.kill(); } catch (_) {} }
      const run = withScope => {
        let out = '';
        const args = ['authorize', 'drive'].concat(withScope ? [SCOPE_B64] : []);
        const p = authProc = spawn(bin, args, { windowsHide: true }); // opens the browser for the Google sign-in
        p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
        const kill = setTimeout(() => { try { p.kill(); } catch (_) {} }, 5 * 60e3);
        p.on('close', code => {
          clearTimeout(kill); authProc = null;
          const m = /--->\s*([\s\S]*?)\s*<---\s*End paste/i.exec(out);
          if (m) {
            const tok = m[1].trim().split(/\r?\n/).filter(l => l.trim().startsWith('{')).join('');
            const ini = '[gdrive]\ntype = drive\nscope = ' + (withScope ? 'drive.file' : 'drive') + '\ntoken = ' + tok + '\n';
            try { fs.writeFileSync(conf, ini, { mode: 0o600 }); } catch (e) { resolve({ ok: false, err: String(e.message || e) }); return; }
            update(); kick(); resolve({ ok: true }); return;
          }
          // an rclone that doesn't take the options blob: sign in with the default scope instead
          if (withScope && code !== 0 && /base64|decode|argument|options/i.test(out) && !/access_denied|cancel/i.test(out)) { run(false); return; }
          resolve({ ok: false, err: /access_denied/i.test(out) ? 'ההתחברות בוטלה' : 'ההתחברות לא הושלמה' });
        });
      };
      run(!full); // full = Google's whole-Drive scope (needed to list the user's own folders)
    });
  }
  // the user's folders at a path (whole-Drive scope only)
  const rc = (args, ms = 30000) => new Promise(resolve => {
    const p = spawn(exe(), args.concat(['--config', conf]), { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    const t = setTimeout(() => { try { p.kill(); } catch (_) {} }, ms);
    p.on('error', e => { clearTimeout(t); resolve({ code: 1, out, err: String(e.message || e) }); });
    p.on('close', code => { clearTimeout(t); resolve({ code, out, err }); });
  });
  // the size of a file on Drive (-1 = not there / unknown)
  async function remoteSize(dest, name) {
    if (MOCK) return -1;
    const r = await rc(['lsjson', dest, '--files-only', '--no-modtime', '--no-mimetype', '--max-depth', '1'], 45000);
    try { const f = JSON.parse(r.out || '[]').find(x => x.Name === name); return f ? +f.Size : -1; } catch (_) { return -1; }
  }
  const clean = f => String(f || '').replace(/[\\:*?"<>|]/g, '_').replace(/^\/+|\/+$/g, '');
  async function folders(at) {
    if (MOCK) { const d = path.join(MOCK, clean(at)); try { return { ok: true, list: fs.readdirSync(d, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => x.name).sort() }; } catch (_) { return { ok: true, list: [] }; } }
    if (!connected()) return { ok: false, err: 'לא מחובר ל-Google Drive' };
    if (scope() !== 'drive') return { ok: false, needFull: true, err: 'כדי לראות את התיקיות שלך צריך להתחבר עם הרשאה מלאה' };
    const r = await rc(['lsjson', 'gdrive:' + clean(at), '--dirs-only', '--no-modtime', '--no-mimetype']);
    if (r.code) return { ok: false, err: /invalid_grant|token/i.test(r.err) ? 'צריך להתחבר שוב ל-Google Drive' : (r.err.split(/\r?\n/).filter(Boolean).pop() || 'לא נטען').slice(0, 200) };
    let list = []; try { list = JSON.parse(r.out || '[]').map(x => x.Name).sort((a, b) => a.localeCompare(b, 'he')); } catch (_) {}
    return { ok: true, list };
  }
  async function mkdir(at) {
    if (MOCK) { fs.mkdirSync(path.join(MOCK, clean(at)), { recursive: true }); return { ok: true }; }
    const r = await rc(['mkdir', 'gdrive:' + clean(at)]);
    return r.code ? { ok: false, err: (r.err.split(/\r?\n/).filter(Boolean).pop() || '').slice(0, 200) } : { ok: true };
  }
  function disconnect() { try { fs.unlinkSync(conf); } catch (_) {} update(); return true; }

  function enqueue(file, folder, quiet) {
    if (!file || !fs.existsSync(file)) return false;
    if (q.items.some(i => i.path === file && (i.status === 'queued' || i.status === 'uploading'))) return true;
    q.items.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), path: file, folder: folder || 'Recut', status: 'queued', tries: 0, t: Date.now(), quiet: !!quiet });
    saveQ(); update(); kick(); return true;
  }
  const kick = () => { if (!running) setTimeout(pump, 200); };

  async function pump() {
    if (running) return;
    const it = q.items.find(i => i.status === 'queued' && (!i.after || Date.now() > i.after));
    if (!it || !connected()) return;
    running = true; it.status = 'uploading'; current = { id: it.id, pct: 0 }; saveQ(); update();
    const r = await uploadOne(it);
    current = null; upProc = null;
    if (quitting || (r.killed && (it.kills = (it.kills || 0) + 1) <= 5)) { it.status = 'queued'; it.pct = 0; saveQ(); running = false; if (!quitting) setTimeout(pump, 30e3); return; } // cut off, not failed
    if (it.stop) { delete it.stop; it.status = 'stopped'; it.err = ''; } // the user's "בטל העלאה": stays out of the queue until "העלה"
    else if (r.ok) { it.status = 'done'; it.err = ''; it.kills = 0; it.t = Date.now(); if (!it.quiet) notify('Recut - הועלה ל-Drive', path.basename(it.path)); send('drive:done', it.path); }
    else if (r.gone) { it.status = 'gone'; it.err = 'הקובץ כבר לא קיים במחשב'; } // not a failure: nothing left to upload (Elior 6.12)
    else if (++it.tries < 6) {
      it.status = 'queued'; it.err = r.err; it.after = Date.now() + Math.min(60, 2 ** it.tries) * 60e3;
      if (it.tries === 1) notify('Recut - ההעלאה ל-Drive נתקעה, אנסה שוב', path.basename(it.path) + ': ' + r.err);
    }
    else { it.status = 'failed'; it.err = r.err; notify('Recut - ההעלאה ל-Drive נכשלה', path.basename(it.path) + ': ' + r.err); }
    saveQ(); update(); running = false;
    setTimeout(pump, 500);
  }
  function uploadOne(it) {
    return new Promise(resolve => {
      if (!fs.existsSync(it.path)) { resolve({ ok: false, gone: true }); return; }
      if (MOCK) {
        try { const d = path.join(MOCK, it.folder); fs.mkdirSync(d, { recursive: true }); fs.copyFileSync(it.path, path.join(d, path.basename(it.path))); resolve({ ok: true }); }
        catch (e) { resolve({ ok: false, err: String(e.message || e) }); }
        return;
      }
      const dest = 'gdrive:' + String(it.folder || 'Recut').replace(/[\\:*?"<>|]/g, '_');
      const p = upProc = spawn(exe(), ['copy', it.path, dest, '--config', conf, '--stats', '2s', '--stats-one-line', '-v', '--retries', '3', '--low-level-retries', '10', '--timeout', '45s', '--contimeout', '20s'], { windowsHide: true });
      // --timeout 45s (rclone's default 5m): an answer that doesn't come is asked again by rclone itself, and Google's resumable
      // upload goes on from where it stood instead of everything being sent again
      let tail = '';
      // Elior 7.12: uploads hung at "100%" for 20-80 min (Sing, הופה היי 7) and went through at once when started again - every
      // upload's output now goes to userData/rclone.log, and one whose transferred bytes don't move for 5 min is stopped and
      // queued again (counted as a kill, ≤5)
      const logP = dataFile('rclone.log');
      const log = t => { try { if (fs.existsSync(logP) && fs.statSync(logP).size > 2e6) fs.renameSync(logP, logP + '.old'); fs.appendFileSync(logP, t); } catch (_) {} };
      log('\n=== ' + new Date().toISOString() + ' ' + it.path + ' -> ' + dest + '\n');
      let lastMove = Date.now(), lastBytes = '', stalled = false, at100 = 0;
      const onData = d => {
        const s = String(d); tail = (tail + s).slice(-4000); log(s);
        const m = /(\d+)%/.exec(s); if (m && current) { current.pct = +m[1]; update(); }
        // the one-line stats ("440.775 MiB / 528.362 MiB, 83%, …") - the old "Transferred:" pattern never matched them, so every
        // upload looked stalled from its start (7.12 log: "stalled 300s at ?")
        const b = /([\d.]+\s*[KMGT]?i?B)\s*\/\s*[\d.]+\s*[KMGT]?i?B,\s*(\d+)%/.exec(s) || /Transferred:\s*([\d.]+\s*\w+)\s*\//.exec(s);
        if (b && b[1] !== lastBytes) { lastBytes = b[1]; lastMove = Date.now(); }
        if (b && b[2] === '100') { if (!at100) at100 = Date.now(); } else if (b) at100 = 0;
      };
      const watch = setInterval(() => {
        const hung100 = at100 && Date.now() - at100 >= AT100_MS;
        if (!hung100 && Date.now() - lastMove < STALL_MS) return;
        stalled = hung100 ? '100' : true; clearInterval(watch); log('\n=== ' + (hung100 ? 'at 100% for ' + Math.round((Date.now() - at100) / 1000) + 's' : 'stalled ' + Math.round((Date.now() - lastMove) / 1000) + 's at ' + (lastBytes || '?')) + ' - stopped\n');
        try { p.kill(); } catch (_) {}
      }, 15e3);
      p.stdout.on('data', onData); p.stderr.on('data', onData);
      p.on('error', e => { clearInterval(watch); resolve({ ok: false, err: String(e.message || e) }); });
      p.on('close', (code, sig) => {
        clearInterval(watch); log('\n=== end code ' + code + (sig ? ' ' + sig : '') + '\n');
        if (code === 0) { resolve({ ok: true }); return; }
        if (stalled && !it.stop) {
          // all of it was sent: maybe Google has the file and only its answer got lost - same size there = done, nothing sent again
          remoteSize(dest, path.basename(it.path)).then(sz => {
            let mine = -1; try { mine = fs.statSync(it.path).size; } catch (_) {}
            log('=== on Drive: ' + (sz < 0 ? 'not there' : sz + ' bytes') + ' (here ' + mine + ')\n');
            if (sz >= 0 && sz === mine) resolve({ ok: true });
            else resolve({ ok: false, killed: true, err: 'ההעלאה נתקעה - מתחילה מחדש' });
          });
          return;
        }
        if (code === null && !it.stop) { resolve({ ok: false, killed: true, err: 'נקטע (' + (sig || 'סגירה') + ')' }); return; } // killed from outside (quit / Windows)
        // Google's JSON error body is many lines - the readable one is rclone's own "ERROR : ..." line or the body's "message"
        const ls = tail.split(/\r?\n/);
        const msg = (/"message"\s*:\s*"([^"]+)"/.exec(tail) || [])[1];
        const line = ls.filter(l => /ERROR\s*:|Failed to/i.test(l)).pop() || msg || ('קוד ' + code);
        const err = /invalid_grant|token/i.test(line) ? 'צריך להתחבר שוב ל-Google Drive' : /quota|storage/i.test(line) ? 'אין מספיק מקום ב-Drive' : line.replace(/^.*?ERROR\s*:\s*/, '').slice(0, 200);
        resolve({ ok: false, err });
      });
    });
  }
  const failed = () => q.items.filter(i => i.status === 'failed').map(i => ({ id: i.id, name: path.basename(i.path), err: i.err || '', t: i.t }));
  const retryAll = () => { let n = 0; for (const it of q.items) if (it.status === 'failed' && fs.existsSync(it.path)) { it.status = 'queued'; it.tries = 0; it.after = 0; n++; } saveQ(); update(); kick(); return n; };
  const retry = id => { const it = q.items.find(i => i.id === id); if (it) { it.status = 'queued'; it.tries = 0; it.after = 0; saveQ(); update(); kick(); } return true; };
  // stop one upload (Elior 5.12: a slow upload held the update and there was no way to stop it); "העלה" (retry) puts it back
  const cancel = id => {
    const it = q.items.find(i => i.id === id); if (!it) return false;
    if (it.status === 'uploading' && current && current.id === id && upProc) { it.stop = true; try { upProc.kill(); } catch (_) {} return true; }
    if (it.status === 'queued' || it.status === 'uploading') { it.status = 'stopped'; it.err = ''; it.after = 0; saveQ(); update(); return true; }
    return false;
  };
  const clearDone = () => { q.items = q.items.filter(i => i.status !== 'done'); saveQ(); update(); return true; };
  const uploaded = () => new Set(q.items.filter(i => i.status === 'done').map(i => i.path));
  // the videos already on Drive (the latest upload of each name / folder) and fetching one back (Elior 18.12: episodes saved with
  // a wrong end are fixed in place - download, cut, upload again)
  const doneList = () => {
    const m = new Map();
    for (const i of q.items) if (i.status === 'done' && /\.(mp4|mkv|mov|m4v)$/i.test(i.path)) m.set((i.folder || 'Recut') + '|' + path.basename(i.path), { folder: i.folder || 'Recut', name: path.basename(i.path), path: i.path, t: i.t });
    return [...m.values()];
  };
  async function fetchBack(folder, name, dest) {
    try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch (_) {}
    if (MOCK) { try { fs.copyFileSync(path.join(MOCK, folder, name), dest); return { ok: true }; } catch (e) { return { ok: false, err: String(e.message || e) }; } }
    if (!connected()) return { ok: false, err: 'לא מחובר ל-Google Drive' };
    const r = await rc(['copyto', 'gdrive:' + clean(folder) + '/' + name, dest, '--retries', '3', '--timeout', '45s'], 40 * 60e3);
    let ok = false; try { ok = !r.code && fs.statSync(dest).size > 0; } catch (_) {}
    return ok ? { ok: true } : { ok: false, err: (r.err.split(/\r?\n/).filter(Boolean).pop() || 'ההורדה נכשלה').slice(0, 200) };
  }
  const state = file => { const it = [...q.items].reverse().find(i => i.path === file); return it ? it.status : ''; };

  // a subtitle file beside an uploaded video that is new or changed (Elior 6.12: the Sing SRT was fixed by hand after it had gone up)
  // goes up too, into the video's Drive folder - rclone copy replaces the older one there
  function subsFollow() {
    let n = 0;
    for (const v of q.items.slice()) {
      if (v.status !== 'done' || !/\.(mp4|mkv|mov|m4v)$/i.test(v.path)) continue;
      for (const ext of ['.he.srt', '.srt']) {
        const sp = v.path.replace(/\.[^.\\/]+$/, ext); let st; try { st = fs.statSync(sp); } catch (_) { continue; }
        const last = [...q.items].reverse().find(i => i.path === sp);
        if (last && (last.status === 'queued' || last.status === 'uploading' || last.status === 'stopped' || last.status === 'failed')) continue;
        if (last && last.status === 'done' && (last.t || 0) >= st.mtimeMs) continue;
        q.items.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), path: sp, folder: v.folder || 'Recut', status: 'queued', tries: 0, t: Date.now(), subs: true }); n++;
      }
    }
    return n;
  }
  setInterval(() => { let ch = revive(); try { ch += subsFollow(); } catch (_) {} if (ch) { saveQ(); update(); } pump(); }, 60e3); // retries after a network break
  setTimeout(pump, 5000);
  app.on('before-quit', () => { quitting = true; if (authProc) try { authProc.kill(); } catch (_) {} if (upProc) try { upProc.kill(); } catch (_) {} });
  return { status, failed, retryAll, connect, disconnect, enqueue, retry, cancel, clearDone, uploaded, state, folders, mkdir, doneList, fetchBack };
}

module.exports = { create };
