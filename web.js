// FREE TV inside Recut (Elior 6.12): web.freetv.tv plays in a window of Recut's own. Recut runs on Electron for Content Security
// (castLabs' build of Electron with Widevine; each build is VMP-signed through their free EVS service - build/vmp-sign.js), so the
// site plays like in Chrome. The page drives it with plain page JavaScript (`web:eval`: play from 00:00, the player's layers
// hidden by CSS, the player's own clock says when the film started / ended) and records that window alone - its picture and its
// sound, nothing else of the computer. Nothing here touches the stream.
const { app, ipcMain, BrowserWindow, screen } = require('electron');
let components = null; try { components = require('electron').components || null; } catch (_) {}

// up to two windows at once (Elior 6.12: FREE TV allows two streams per account) - slot 0 / 1, each recorded alone
const MAX = 2;
const sites = [null, null];
let gcTimer = null;
function gcFn() { try { require('v8').setFlagsFromString('--expose-gc'); return require('vm').runInNewContext('gc'); } catch (_) { return null; } }
// Elior 7.12 (live: the second window's film started and the first window's episode went black + silent for 12 min - both
// windows shared one sign-in, so the site counted one device and stopped the first stream): window 2 has a session of its own,
// signed in once by itself; until it is, Recut records one thing at a time from the site
const part = n => (slotOf(n) ? 'persist:ftv2' : 'persist:ftv');
const slotOf = n => { n = +n || 0; return n >= 0 && n < MAX ? n : 0; };
const alive = n => { const w = sites[slotOf(n)]; return !!w && !w.isDestroyed(); };
const win = n => { if (!alive(n)) throw new Error('החלון של FREE TV נסגר'); return sites[slotOf(n)]; };

async function open(url, n, hidden) {
  n = slotOf(n);
  if (!components) return { ok: false, err: 'הגרסה הזאת של Recut לא מנגנת תוכן מוגן' };
  try { await components.whenReady(); } catch (e) { return { ok: false, err: 'Widevine לא נטען: ' + ((e && e.message) || e) }; }
  if (alive(n)) return { ok: true, fresh: false, hidden: !!sites[n].__hidden };
  // Elior 6.12 "why not inside Recut?": drawn with no window at all (offscreen) at 1920x1080 real pixels - checked live 6.12 on
  // his PC (test app): the protected film plays offscreen at 25fps; the picture shows in Recut's own source card like a capture card
  if (hidden) {
    // 1280x720 at 1.5 = 1920x1080 real pixels on any screen (6.12 test: 1536x864 at the screen's 1.25 was cut to 817 by the taskbar)
    const mk = (w, h, k) => new BrowserWindow({ show: false, width: w, height: h, useContentSize: true, title: 'FREE TV - Recut',
      webPreferences: { partition: part(n), backgroundThrottling: false, offscreen: { deviceScaleFactor: k } } });
    let s = mk(1280, 720, 1.5);
    // 6.12 live test 3: the window came 1536x864 anyway (2304x1296 drawn) - then made again with the scale that gives exactly 1920
    try { const [cw, ch] = s.getContentSize(); if (cw && Math.abs(cw * 1.5 - 1920) > 2) { s.destroy(); s = mk(cw, ch, 1920 / cw); } } catch (_) {}
    s.__hidden = true; sites[n] = s;
    try { s.webContents.setFrameRate(60); } catch (_) {}
    s.webContents.on('paint', () => {}); // keeps the offscreen page drawing
    // Elior 6.12 (health.log during "Sing"): every painted frame reaches the main process as a 1920x1080 picture and is thrown away -
    // main's memory went up to ~2GB before V8 got round to it. A collection every 10s while a hidden window lives keeps it low
    if (!gcTimer) { const gc = gcFn(); if (gc) gcTimer = setInterval(() => { if (!sites.some(w => w && !w.isDestroyed() && w.__hidden)) { clearInterval(gcTimer); gcTimer = null; return; } try { gc(); } catch (_) {} }, 10e3); }
    s.on('closed', () => { if (sites[n] === s) sites[n] = null; });
    s.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    try { await s.loadURL(url || 'https://web.freetv.tv/'); } catch (_) {}
    return { ok: true, fresh: true, hidden: true };
  }
  // the page's area = 1920x1080 real pixels (the recording's size), smaller only when the screen can't hold it (16:9 kept)
  const d = screen.getPrimaryDisplay(), sf = d.scaleFactor || 1, wa = d.workAreaSize;
  let w = Math.round(1920 / sf), h = Math.round(1080 / sf);
  if (w > wa.width || h > wa.height - 48) { const k = Math.min(wa.width / w, (wa.height - 48) / h); w = Math.floor(w * k / 16) * 16; h = Math.round(w * 9 / 16); }
  const o = { useContentSize: true, width: w, height: h, title: 'FREE TV - Recut' + (n ? ' (' + (n + 1) + ')' : ''), autoHideMenuBar: true, backgroundColor: '#000000', minimizable: false,
    webPreferences: { partition: part(n), backgroundThrottling: false } };
  if (n) { o.x = (d.workArea.x || 0) + 40 * n; o.y = (d.workArea.y || 0) + 40 * n; } // the second one a little aside, so both are seen
  const s = new BrowserWindow(o);
  sites[n] = s;
  s.setMenuBarVisibility(false);
  s.on('closed', () => { if (sites[n] === s) sites[n] = null; });
  s.on('page-title-updated', e => e.preventDefault());
  // Elior 6.12 "and if I minimize it?" - a minimized window stops painting = a frozen recording. No minimize button; a minimize
  // anyway (Win+D, the taskbar) brings it straight back, behind Recut's own window
  s.on('minimize', () => { setTimeout(() => { try { if (s.isDestroyed()) return; s.restore(); s.blur(); const m = BrowserWindow.getAllWindows().find(w => !sites.includes(w) && !w.isDestroyed() && w.isVisible()); if (m) m.focus(); } catch (_) {} }, 50); });
  s.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  try { await s.loadURL(url || 'https://web.freetv.tv/'); } catch (_) {}
  return { ok: true, fresh: true };
}
function close(n) {
  const all = n === undefined || n === null || n === 'all';
  for (let i = 0; i < MAX; i++) if (all || i === slotOf(n)) { try { if (alive(i)) sites[i].destroy(); } catch (_) {} sites[i] = null; }
  return true;
}
const frame = n => (alive(n) ? sites[slotOf(n)].webContents.mainFrame : null);

// `arm(slot, echo)` = the next screen-recording request of the page takes that window (picture + its own sound), no picker
function setup(arm) {
  ipcMain.handle('web:open', (_e, url, n, hidden) => open(String(url || ''), n, !!hidden));
  ipcMain.handle('web:eval', (_e, code, n) => win(n).webContents.executeJavaScript(String(code), true));
  ipcMain.handle('web:nav', async (_e, url, n) => { const w = win(n); if (!/^https:\/\/web\.freetv\.tv\//.test(String(url))) throw new Error('כתובת לא צפויה'); try { await w.loadURL(String(url)); } catch (_) {} return true; });
  ipcMain.handle('web:close', (_e, n) => close(n));
  // a recording that didn't start (Elior 9.12, "עולם המשאלות": the page showed a trailer, the film never played): a picture of the
  // window + what the page held go to userData/web-diag/<time>.png/.json - the next live failure shows what the site put there
  ipcMain.handle('web:diag', async (_e, n, info) => {
    try {
      const fs = require('fs'), path = require('path'), { app } = require('electron');
      const dir = path.join(app.getPath('userData'), 'web-diag'); fs.mkdirSync(dir, { recursive: true });
      const base = path.join(dir, 'web-' + new Date().toISOString().replace(/[:.]/g, '-'));
      fs.writeFileSync(base + '.json', JSON.stringify(info || {}, null, 1));
      if (alive(n)) { const img = await win(n).webContents.capturePage(); fs.writeFileSync(base + '.png', img.toPNG()); }
      return base;
    } catch (e) { return ''; }
  });
  // the site's public answers (search, seasons) without opening a window - with the signed-in session's cookies
  ipcMain.handle('web:api', async (_e, p) => {
    p = String(p || '');
    if (!/^\/api\/products\//.test(p)) throw new Error('כתובת לא צפויה');
    const { session } = require('electron');
    const r = await session.fromPartition('persist:ftv').fetch('https://web.freetv.tv' + p, { headers: { accept: 'application/json' } });
    if (!r.ok) return null;
    return r.json();
  });
  // signed in to FREE TV (the window's own session)? true / false, null = the site didn't answer - no window needed
  ipcMain.handle('web:logged', async (_e, n) => {
    try {
      const { session } = require('electron');
      const r = await session.fromPartition(part(n)).fetch('https://web.freetv.tv/api/subscribers/subscriptions?platform=BROWSER', { headers: { accept: 'application/json' } });
      return r.ok ? true : (r.status === 401 || r.status === 403) ? false : null;
    } catch (_) { return null; }
  });
  ipcMain.handle('web:capture', async (e, echo, n) => {
    n = slotOf(n);
    if (!alive(n)) return { ok: false, err: 'החלון של FREE TV נסגר' };
    arm(n, !!echo);
    return e.sender.executeJavaScript('window.__recutWebCapture ? window.__recutWebCapture(' + n + ') : false', true).catch(err => ({ ok: false, err: err && err.message }));
  });
  app.on('before-quit', () => close());
}
module.exports = { setup, frame, close, MAX, has: () => !!components };
