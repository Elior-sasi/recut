// FREE TV in the browser (Elior 6.12): Recut opens web.freetv.tv in the user's Chrome - a window of its own, with a profile of its
// own (userData/chrome-ftv; Chrome refuses remote debugging on the default profile) - and the page drives it over the DevTools
// protocol on 127.0.0.1 (play from 00:00, the player's layers hidden by CSS, the player's own clock says when the film ended).
// Nothing here touches the stream: the film is recorded from the window like any screen recording.
const { app, ipcMain } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const PORT = 18092;
let child = null;

function findChrome() {
  if (process.env.RECUT_CHROME) return process.env.RECUT_CHROME;
  const tails = ['Google\\Chrome\\Application\\chrome.exe'];
  const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']].filter(Boolean);
  for (const r of roots) for (const t of tails) { const p = path.join(r, t); try { if (fs.existsSync(p)) return p; } catch (_) {} }
  if (process.platform !== 'win32') for (const p of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) { try { if (fs.existsSync(p)) return p; } catch (_) {} }
  return '';
}
const getJson = (p, ms) => new Promise(resolve => {
  const rq = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: ms || 2500 }, res => {
    let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } });
  });
  rq.on('error', () => resolve(null)); rq.on('timeout', () => { rq.destroy(); resolve(null); });
});
async function targets() {
  const l = await getJson('/json/list');
  return Array.isArray(l) ? l.filter(t => t.type === 'page').map(t => ({ id: t.id, url: t.url, title: t.title, ws: t.webSocketDebuggerUrl })) : null;
}
async function open(url) {
  let t = await targets();
  if (t && t.length) return { ok: true, port: PORT, targets: t, fresh: false };
  const exe = findChrome();
  if (!exe) return { ok: false, err: 'לא מצאתי את Google Chrome במחשב' };
  const dir = path.join(app.getPath('userData'), 'chrome-ftv');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const args = ['--user-data-dir=' + dir, '--remote-debugging-port=' + PORT, '--remote-allow-origins=*', '--no-first-run', '--no-default-browser-check',
    // the window is recorded while Recut is in front of it: Chrome must keep drawing a covered window
    '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    // Elior 6.12: Chrome's "Use hardware acceleration when available" off for this window (the same as the setting's switch)
    '--disable-gpu',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1936,1119', '--window-position=0,0',
    '--app=' + (url || 'https://web.freetv.tv/')];
  try { child = spawn(exe, args, { detached: true, stdio: 'ignore' }); child.unref(); child.on('exit', () => { child = null; }); }
  catch (e) { return { ok: false, err: 'Chrome לא נפתח: ' + e.message }; }
  for (let i = 0; i < 40; i++) { await new Promise(r => setTimeout(r, 500)); t = await targets(); if (t && t.length) return { ok: true, port: PORT, targets: t, fresh: true }; }
  return { ok: false, err: 'Chrome נפתח אבל לא ענה' };
}
async function close() {
  const v = await getJson('/json/version');
  if (v && v.webSocketDebuggerUrl && typeof WebSocket !== 'undefined') {
    await new Promise(resolve => { try { const ws = new WebSocket(v.webSocketDebuggerUrl); ws.onopen = () => { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); setTimeout(resolve, 800); }; ws.onerror = () => resolve(); setTimeout(resolve, 2500); } catch (_) { resolve(); } });
  }
  try { if (child) child.kill(); } catch (_) {}
  child = null; return true;
}

// `arm(name)` = the next screen-recording request takes the window whose title holds `name`, with the computer's sound, no picker
function setup(arm) {
  ipcMain.handle('web:open', (_e, url) => open(String(url || '')));
  ipcMain.handle('web:targets', () => targets());
  ipcMain.handle('web:close', () => close());
  ipcMain.handle('web:capture', async (e, name) => {
    arm(String(name || ''));
    return e.sender.executeJavaScript('window.__recutWebCapture ? window.__recutWebCapture() : false', true).catch(err => ({ ok: false, err: err && err.message }));
  });
}
module.exports = { setup, PORT };
