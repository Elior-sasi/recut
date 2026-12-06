// FREE TV inside Recut (Elior 6.12): web.freetv.tv plays in a window of Recut's own. Recut runs on Electron for Content Security
// (castLabs' build of Electron with Widevine; each build is VMP-signed through their free EVS service - build/vmp-sign.js), so the
// site plays like in Chrome. The page drives it with plain page JavaScript (`web:eval`: play from 00:00, the player's layers
// hidden by CSS, the player's own clock says when the film started / ended) and records that window alone - its picture and its
// sound, nothing else of the computer. Nothing here touches the stream.
const { app, ipcMain, BrowserWindow, screen } = require('electron');
let components = null; try { components = require('electron').components || null; } catch (_) {}

let site = null;
const alive = () => !!site && !site.isDestroyed();

async function open(url) {
  if (!components) return { ok: false, err: 'הגרסה הזאת של Recut לא מנגנת תוכן מוגן' };
  try { await components.whenReady(); } catch (e) { return { ok: false, err: 'Widevine לא נטען: ' + ((e && e.message) || e) }; }
  if (alive()) return { ok: true, fresh: false };
  // the page's area = 1920x1080 real pixels (the recording's size), smaller only when the screen can't hold it (16:9 kept)
  const d = screen.getPrimaryDisplay(), sf = d.scaleFactor || 1, wa = d.workAreaSize;
  let w = Math.round(1920 / sf), h = Math.round(1080 / sf);
  if (w > wa.width || h > wa.height - 48) { const k = Math.min(wa.width / w, (wa.height - 48) / h); w = Math.floor(w * k / 16) * 16; h = Math.round(w * 9 / 16); }
  site = new BrowserWindow({ useContentSize: true, width: w, height: h, title: 'FREE TV - Recut', autoHideMenuBar: true, backgroundColor: '#000000',
    webPreferences: { partition: 'persist:ftv', backgroundThrottling: false } });
  site.setMenuBarVisibility(false);
  site.on('closed', () => { site = null; });
  site.on('page-title-updated', e => e.preventDefault());
  site.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  try { await site.loadURL(url || 'https://web.freetv.tv/'); } catch (_) {}
  return { ok: true, fresh: true };
}
function close() { try { if (alive()) site.destroy(); } catch (_) {} site = null; return true; }
const frame = () => (alive() ? site.webContents.mainFrame : null);

// `arm()` = the next screen-recording request of the page takes this window (picture + its own sound), no picker
function setup(arm) {
  ipcMain.handle('web:open', (_e, url) => open(String(url || '')));
  ipcMain.handle('web:eval', (_e, code) => { if (!alive()) throw new Error('החלון של FREE TV נסגר'); return site.webContents.executeJavaScript(String(code), true); });
  ipcMain.handle('web:nav', async (_e, url) => { if (!alive()) throw new Error('החלון של FREE TV נסגר'); if (!/^https:\/\/web\.freetv\.tv\//.test(String(url))) throw new Error('כתובת לא צפויה'); try { await site.loadURL(String(url)); } catch (_) {} return true; });
  ipcMain.handle('web:close', () => close());
  ipcMain.handle('web:capture', async (e, echo) => {
    if (!alive()) return { ok: false, err: 'החלון של FREE TV נסגר' };
    arm(!!echo);
    return e.sender.executeJavaScript('window.__recutWebCapture ? window.__recutWebCapture() : false', true).catch(err => ({ ok: false, err: err && err.message }));
  });
  app.on('before-quit', close);
}
module.exports = { setup, frame, close, has: () => !!components };
