// long-run test (Elior 5.12): one recording for RECUT_SOAK_MIN minutes (default 3) from a fake capture card, memory of every
// process once a minute - does anything grow until it falls over? - then stop: the parts become one file.
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
process.env.RECUT_EPG_MOCK = '1';
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
const MIN = Math.max(1, +process.env.RECUT_SOAK_MIN || 3);
const UD = app.getPath('userData');
for (const f of ['crash.log', 'alive.json', 'health.log']) { try { fs.unlinkSync(path.join(UD, f)); } catch (_) {} }
if (!app.requestSingleInstanceLock()) { console.log('SOAKTEST FAILED: another Recut is still running'); process.exit(1); }
require('../main.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
app.whenReady().then(() => setTimeout(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) { console.log('SOAKTEST FAILED: no window (another Recut is still running?)'); app.exit(1); return; }
  const js = c => win.webContents.executeJavaScript(c, true);
  const bad = [], rows = [];
  const until = async (f, ms, step = 1000) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await f(); if (v) return v; } catch (_) {} await wait(step); } return null; };
  const mem = () => { const o = { main: 0, page: 0, gpu: 0, other: 0 }; for (const m of app.getAppMetrics()) { const k = m.type === 'Browser' ? 'main' : m.type === 'Tab' ? 'page' : m.type === 'GPU' ? 'gpu' : 'other'; o[k] += Math.round(m.memory.workingSetSize / 1024); } return o; };
  let gone = '';
  win.webContents.on('render-process-gone', (_e, d) => { gone = (d && d.reason) || 'gone'; });
  try {
    await wait(2500);
    await js(`(async()=>{
      localStorage.removeItem('recutSched'); localStorage.removeItem('recutClips'); localStorage.removeItem('recutVodRun'); localStorage.removeItem('recutPartMs');
      const root = await navigator.storage.getDirectory(); try { await root.removeEntry('soak-test', { recursive: true }); } catch (_) {}
      await window.__recutTest.saveOutDir(await root.getDirectoryHandle('soak-test', { create: true }));
      const d=(await navigator.mediaDevices.enumerateDevices()).find(x=>x.kind==='videoinput');
      localStorage.setItem('recutLastHdmi', JSON.stringify({devId:d.deviceId, devLabel:d.label, choice:'__none', w:1280, h:720, fps:30}));
      setTimeout(()=>location.reload(),200); })()`);
    await wait(1500);
    const recBtn = `document.querySelector('.btn.recstop')`;
    const files = () => js(`(async()=>{ const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('soak-test'); const o=[]; for await (const [n,h] of dir.entries()) { if (h.kind==='file' && !/crswap$/.test(n)) o.push([n,(await h.getFile()).size]); } return o; })()`);
    if (!(await until(() => js(`!!${recBtn}`), 20000))) throw new Error('the capture card did not open');
    await js(`${recBtn}.click()`);
    if (!(await until(() => js(`${recBtn}.classList.contains('on')`), 10000))) throw new Error('recording did not start');
    const t0 = Date.now();
    for (let m = 1; m <= MIN; m++) {
      await wait(Math.max(0, t0 + m * 60e3 - Date.now()));
      if (gone) { bad.push('the page died after ' + m + ' min: ' + gone); break; }
      const on = await js(`${recBtn}.classList.contains('on')`), heap = await js(`performance.memory ? Math.round(performance.memory.usedJSHeapSize/1048576) : 0`);
      const f = await files(), parts = f.filter(x => /\.part\d+\./.test(x[0])), mb = Math.round(parts.reduce((a, x) => a + x[1], 0) / 1048576);
      const r = Object.assign({ min: m, heap, parts: parts.length, mb }, mem()); rows.push(r);
      if (m <= 5 || m % 10 === 0 || m === MIN) console.log('SOAK', JSON.stringify(r));
      if (!on) { bad.push('recording stopped by itself after ' + m + ' min'); break; }
      if (parts.length < m - 1) bad.push('parts are not being closed (' + parts.length + ' after ' + m + ' min)');
    }
    if (!bad.length) {
      await js(`${recBtn}.click()`);
      const end = await until(async () => { const f = await files(); return !f.some(x => /\.part\d+\./.test(x[0])) && f.some(x => x[1] > 100000) ? f : null; }, 5 * 60e3, 2000);
      if (!end) bad.push('the parts were not joined into one file'); else console.log('SOAK file', JSON.stringify(end));
      // growth: the last fifth against the first minutes after warm-up
      if (rows.length >= 10) {
        const avg = (a, k) => a.reduce((s, r) => s + r[k], 0) / a.length;
        const a = rows.slice(2, Math.max(4, Math.round(rows.length * 0.2))), b = rows.slice(-Math.max(2, Math.round(rows.length * 0.2)));
        for (const k of ['page', 'main', 'gpu', 'heap']) {
          const x = avg(a, k), y = avg(b, k); console.log('SOAK growth', k, Math.round(x) + ' → ' + Math.round(y) + ' MB');
          if (y - x > 400 && y > x * 1.6) bad.push(k + ' memory keeps growing: ' + Math.round(x) + ' → ' + Math.round(y) + ' MB');
        }
      }
    }
    const L = (() => { try { return fs.readFileSync(path.join(UD, 'crash.log'), 'utf8').trim(); } catch (_) { return ''; } })();
    if (L) { console.log('CRASH LOG\n' + L.slice(-3000)); if (/page-gone|hung-kill|no-beat/.test(L)) bad.push('the guard logged a crash / hang'); }
  } catch (e) { bad.push('test error: ' + (e && e.message)); }
  // leave no save folder behind for the next test (the remote test empties the browser's own storage while it records)
  try { await js(`(async()=>{ await window.__recutTest.saveOutDir(null); localStorage.removeItem('recutLastHdmi'); localStorage.removeItem('recutPartMs'); })()`); } catch (_) {}
  console.log(bad.length ? 'SOAKTEST FAILED: ' + bad.join('; ') : 'SOAKTEST OK (' + MIN + ' min)');
  app.exit(bad.length ? 1 : 0);
}, 1500));
