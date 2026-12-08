// self-test: the guard - the page crashes / hangs in the middle of a recording → logged, reloaded, the recording goes on,
// what was recorded before is joined into a file; the open part (".crswap") gets its name back
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path'), os = require('os');
process.env.RECUT_EPG_MOCK = '1'; process.env.RECUT_WD_TEST = '1';
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
const UD = app.getPath('userData');
for (const f of ['crash.log', 'alive.json', 'health.log', 'versions.json']) { try { fs.unlinkSync(path.join(UD, f)); } catch (_) {} }
if (!app.requestSingleInstanceLock()) { console.log('CRASHTEST FAILED: another Recut is still running'); process.exit(1); }
require('../main.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
const logLines = () => { try { return fs.readFileSync(path.join(UD, 'crash.log'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch (_) { return []; } };
app.whenReady().then(() => setTimeout(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) { console.log('CRASHTEST FAILED: no window (another Recut is still running?)'); app.exit(1); return; }
  const js = c => win.webContents.executeJavaScript(c, true);
  const bad = [], out = {};
  const until = async (f, ms, step = 500) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await f(); if (v) return v; } catch (_) {} await wait(step); } return null; };
  try {
    await wait(2500);
    await js(`(async()=>{
      localStorage.removeItem('recutSched'); localStorage.removeItem('recutClips'); localStorage.removeItem('recutVodRun'); localStorage.setItem('recutPartMs','2000');
      const root = await navigator.storage.getDirectory(); try { await root.removeEntry('crash-test', { recursive: true }); } catch (_) {}
      const dir = await root.getDirectoryHandle('crash-test', { create: true }); await window.__recutTest.saveOutDir(dir);
      const d=(await navigator.mediaDevices.enumerateDevices()).find(x=>x.kind==='videoinput');
      localStorage.setItem('recutLastHdmi', JSON.stringify({devId:d.deviceId, devLabel:d.label, choice:'__none', w:640, h:480, fps:30}));
      setTimeout(()=>location.reload(),200); })()`);
    await wait(1500);
    const recBtn = `document.querySelector('.btn.recstop')`;
    const files = () => js(`(async()=>{ const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('crash-test'); const o=[]; for await (const [n,h] of dir.entries()) { if (h.kind==='file') o.push(n+':'+(await h.getFile()).size); } return o.sort(); })()`);
    const recOn = () => js(`!!(${recBtn} && ${recBtn}.classList.contains('on'))`);
    if (!(await until(() => js(`!!${recBtn}`), 15000))) throw new Error('the capture card did not open');
    await js(`${recBtn}.click()`);
    if (!(await until(recOn, 8000))) throw new Error('recording did not start');
    // a few closed parts + an open one
    out.before = await until(async () => { const f = await files(); return f.filter(n => /\.part\d+\.(mp4|webm):/.test(n) && +n.split(':')[1] > 1000).length >= 2 ? f : null; }, 40000) || await files();
    const base = (out.before.find(n => /\.part1\./.test(n)) || '').split('.part1.')[0];
    if (!base) bad.push('no parts on disk before the crash');

    // 1. the page crashes
    win.webContents.forcefullyCrashRenderer();
    const resumed1 = await until(() => logLines().find(l => l.what === 'resume'), 25000);
    out.resume1 = resumed1 && resumed1.result;
    if (!logLines().some(l => l.what === 'page-gone' && l.rec && l.rec.length === 1)) bad.push('crash not logged with the recording');
    if (!/resumed hdmi/.test(out.resume1 || '')) bad.push('recording not resumed after the crash: ' + out.resume1);
    if (!(await until(recOn, 8000))) bad.push('not recording after the reload');
    // the old parts become one file
    const joined = await until(async () => { const f = await files(); return f.some(n => n.startsWith(base + '.') && !/\.part\d+\./.test(n) && +n.split(':')[1] > 1000) && !f.some(n => n.startsWith(base + '.part')) ? f : null; }, 20000);
    out.afterCrash = joined || await files();
    if (!joined) bad.push('the parts from before the crash were not joined');
    if (!out.afterCrash.some(n => n.startsWith(base + ' (המשך).part'))) bad.push('the continuation does not record under its own name');

    await until(async () => (await files()).filter(n => n.startsWith(base + ' (המשך).part') && !/crswap/.test(n) && +n.split(':')[1] > 1000).length >= 2, 40000);
    // 2. the page hangs (no beat) → warned, killed, reloaded, recording again under a third name
    const n0 = logLines().filter(l => l.what === 'resume').length;
    js(`(()=>{ const t=Date.now(); while(Date.now()-t<40000){} })()`).catch(() => {});
    const resumed2 = await until(() => { const r = logLines().filter(l => l.what === 'resume'); return r.length > n0 ? r[r.length - 1] : null; }, 45000);
    out.resume2 = resumed2 && resumed2.result;
    const L = logLines();
    if (!L.some(l => l.what === 'no-beat')) bad.push('a hung page was not noticed');
    if (!L.some(l => l.what === 'hung-kill')) bad.push('a hung page was not reloaded');
    if (!/resumed hdmi/.test(out.resume2 || '')) bad.push('recording not resumed after the hang: ' + out.resume2);
    if (!(await until(recOn, 8000))) bad.push('not recording after the hang');
    await wait(6000);
    await js(`${recBtn}.click()`);
    const end = await until(async () => { const f = await files(); return !f.some(n => /\.part\d+\./.test(n)) && f.filter(n => n.startsWith(base)).length >= 3 ? f : null; }, 30000);
    out.end = end || await files();
    if (!end) bad.push('at the end: expected 3 whole files and no parts');
    else for (const want of [base + '.', base + ' (המשך).', base + ' (המשך 2).']) if (!end.some(n => n.startsWith(want) && +n.split(':')[1] > 1000)) bad.push('missing file ' + want);

    // 3. the open part of a dead recording (".crswap") gets its name back; one being recorded now is left alone
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recut-swap-'));
    fs.writeFileSync(path.join(tmp, 'א.part1.mp4'), Buffer.alloc(50)); fs.writeFileSync(path.join(tmp, 'א.part2.mp4.crswap'), Buffer.alloc(70));
    fs.writeFileSync(path.join(tmp, 'ב.part1.mp4.crswap'), Buffer.alloc(30)); fs.writeFileSync(path.join(tmp, 'ג.mp4.crswap'), Buffer.alloc(30));
    out.swap = await js(`window.recut.wd.swapRecover(${JSON.stringify(tmp)}, ['ב'])`);
    out.swapDir = fs.readdirSync(tmp).sort();
    if (JSON.stringify(out.swapDir) !== JSON.stringify(['א.part1.mp4', 'א.part2.mp4', 'ב.part1.mp4.crswap', 'ג.mp4.crswap'].sort())) bad.push('crswap recovery: ' + out.swapDir.join(' | '));
    // 4. the recording file written by main (rec:*): appended chunk by chunk, a free name, closed when the page goes away
    fs.writeFileSync(path.join(tmp, 'הקלטה.mp4'), 'x');
    out.rec = await js(`(async()=>{ const R=window.recut.rec; const o=await R.open(${JSON.stringify(path.join(tmp, 'a.txt'))},'הקלטה','mp4'); const w1=await R.write(o.id,new Uint8Array([1,2,3]).buffer), w2=await R.write(o.id,new Uint8Array(1000).buffer); const c=await R.close(o.id); const o2=await R.open(${JSON.stringify(tmp)},'פתוח','webm'); await R.write(o2.id,new Uint8Array(500).buffer); return {name:o.name,w1,w2,size:c.size,again:await R.write(o.id,new Uint8Array(1).buffer),open2:o2.name}; })()`);
    const st = n => { try { return fs.statSync(path.join(tmp, n)).size; } catch (_) { return -1; } };
    // the second folder's saves (8.12 review): a failed write is deleted (abort), a size that doesn't match is deleted at close, a full one stays
    out.alt = await js(`(async()=>{ const R=window.recut.rec, d=${JSON.stringify(tmp)};
      const a=await R.open(d,'חלופי א','mp4'); await R.write(a.id,new Uint8Array(100).buffer); const ab=await R.abort(a.id);
      const b=await R.open(d,'חלופי ב','mp4'); await R.write(b.id,new Uint8Array(100).buffer); const cb=await R.close(b.id,200);
      const c=await R.open(d,'חלופי ג','mp4'); await R.write(c.id,new Uint8Array(200).buffer); const cc=await R.close(c.id,200);
      return [ab, cb.ok, !!cb.removed, cc.ok].join(','); })()`);
    const ex = n => fs.existsSync(path.join(tmp, n));
    if (!(out.alt === 'true,false,true,true' && !ex('חלופי א.mp4') && !ex('חלופי ב.mp4') && st('חלופי ג.mp4') === 200)) bad.push('second-folder save: ' + out.alt);
    if (!(out.rec.name === 'הקלטה (2).mp4' && out.rec.w1 && out.rec.w2 && out.rec.size === 1003 && st('הקלטה (2).mp4') === 1003 && out.rec.again === false && st('פתוח.webm') === 500)) bad.push('direct recording file: ' + JSON.stringify(out.rec));
    // 5. the status the settings show, the test recording (20s from the fake card: checked, deleted) and the versions file
    out.canary = await js(`window.__recutCanary()`);
    out.info = await js(`window.recut.wd.info()`);
    out.left = (await files()).filter(n => /בדיקת Recut/.test(n));
    if (!(out.canary && out.canary.ok)) bad.push('test recording: ' + JSON.stringify(out.canary));
    if (out.left.length) bad.push('the test recording was not deleted: ' + out.left.join(' | '));
    if (!(out.info && out.info.crashes7 >= 2 && out.info.canary && out.info.canary.ok && out.info.good === out.info.version && out.info.last.length)) bad.push('status: ' + JSON.stringify(out.info).slice(0, 300));
    out.health = fs.existsSync(path.join(UD, 'health.log')) && fs.readFileSync(path.join(UD, 'health.log'), 'utf8').split('\n').filter(Boolean).length;
    if (!out.health) bad.push('no memory log while recording');
  } catch (e) { bad.push('test error: ' + (e && e.message)); }
  console.log(JSON.stringify(out, null, 1));
  console.log('LOG', logLines().map(l => l.what + (l.reason ? ':' + l.reason : '')).join(', '));
  // leave no save folder behind for the next test (the remote test empties the browser's own storage while it records)
  try { await js(`(async()=>{ await window.__recutTest.saveOutDir(null); localStorage.removeItem('recutLastHdmi'); localStorage.removeItem('recutPartMs'); })()`); } catch (_) {}
  console.log(bad.length ? 'CRASHTEST FAILED: ' + bad.join('; ') : 'CRASHTEST OK');
  app.exit(bad.length ? 1 : 0);
}, 1500));
