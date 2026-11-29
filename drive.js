// Recut - automatic upload of saved episodes to the user's Google Drive.
// Uses rclone (bundled, resources/rclone/rclone.exe) with its own Google sign-in, so no Google Cloud project is needed.
// Scope drive.file: Recut sees only the files it uploaded, nothing else in the Drive.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCOPE_B64 = 'eyAic2NvcGUiOiJkcml2ZS5maWxlIiB9'; // { "scope":"drive.file" } (no padding, so any base64 reader agrees)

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
  let running = false, authProc = null, current = null;

  const connected = () => !!MOCK || (fs.existsSync(conf) && /token\s*=/.test(fs.readFileSync(conf, 'utf8')));
  const status = () => ({
    available: !!MOCK || !!exe(), connected: connected(),
    items: q.items.slice(-40).map(i => ({ id: i.id, name: path.basename(i.path), status: i.status, err: i.err || '', pct: i.id === (current && current.id) ? current.pct : (i.status === 'done' ? 100 : 0), t: i.t }))
  });
  const update = () => send('drive:update', status());

  function connect() {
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
      run(true);
    });
  }
  function disconnect() { try { fs.unlinkSync(conf); } catch (_) {} update(); return true; }

  function enqueue(file, folder) {
    if (!file || !fs.existsSync(file)) return false;
    if (q.items.some(i => i.path === file && (i.status === 'queued' || i.status === 'uploading'))) return true;
    q.items.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), path: file, folder: folder || 'Recut', status: 'queued', tries: 0, t: Date.now() });
    saveQ(); update(); kick(); return true;
  }
  const kick = () => { if (!running) setTimeout(pump, 200); };

  async function pump() {
    if (running) return;
    const it = q.items.find(i => i.status === 'queued' && (!i.after || Date.now() > i.after));
    if (!it || !connected()) return;
    running = true; it.status = 'uploading'; current = { id: it.id, pct: 0 }; saveQ(); update();
    const r = await uploadOne(it);
    current = null;
    if (r.ok) { it.status = 'done'; it.err = ''; it.t = Date.now(); notify('Recut - הועלה ל-Drive', path.basename(it.path)); send('drive:done', it.path); }
    else if (r.gone) { it.status = 'failed'; it.err = 'הקובץ כבר לא קיים במחשב'; }
    else if (++it.tries < 6) { it.status = 'queued'; it.err = r.err; it.after = Date.now() + Math.min(60, 2 ** it.tries) * 60e3; }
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
      const p = spawn(exe(), ['copy', it.path, dest, '--config', conf, '--stats', '2s', '--stats-one-line', '-v', '--retries', '3', '--low-level-retries', '10'], { windowsHide: true });
      let tail = '';
      const onData = d => {
        tail = (tail + d).slice(-4000);
        const m = /(\d+)%/.exec(String(d)); if (m && current) { current.pct = +m[1]; update(); }
      };
      p.stdout.on('data', onData); p.stderr.on('data', onData);
      p.on('error', e => resolve({ ok: false, err: String(e.message || e) }));
      p.on('close', code => {
        if (code === 0) { resolve({ ok: true }); return; }
        const line = tail.split(/\r?\n/).filter(l => /ERROR|Failed/i.test(l)).pop() || ('קוד ' + code);
        const err = /invalid_grant|token/i.test(line) ? 'צריך להתחבר שוב ל-Google Drive' : /quota|storage/i.test(line) ? 'אין מספיק מקום ב-Drive' : line.replace(/^.*?ERROR\s*:\s*/, '').slice(0, 200);
        resolve({ ok: false, err });
      });
    });
  }
  const retry = id => { const it = q.items.find(i => i.id === id); if (it) { it.status = 'queued'; it.tries = 0; it.after = 0; saveQ(); update(); kick(); } return true; };
  const clearDone = () => { q.items = q.items.filter(i => i.status !== 'done'); saveQ(); update(); return true; };
  const uploaded = () => new Set(q.items.filter(i => i.status === 'done').map(i => i.path));
  const state = file => { const it = [...q.items].reverse().find(i => i.path === file); return it ? it.status : ''; };

  setInterval(pump, 60e3); // retries after a network break
  setTimeout(pump, 5000);
  app.on('before-quit', () => { if (authProc) try { authProc.kill(); } catch (_) {} });
  return { status, connect, disconnect, enqueue, retry, clearDone, uploaded, state };
}

module.exports = { create };
