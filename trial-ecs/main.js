// Trial only (Elior 6.12): does FREE TV's protected picture show when a window INSIDE the app is recorded?
// Electron for Content Security (castLabs) plays Widevine; the recording takes the site's window (its picture and its sound alone).
const { app, BrowserWindow, ipcMain, components } = require('electron');
const path = require('path'), fs = require('fs');
let site = null, ctl = null;
app.whenReady().then(async () => {
  let wv = '';
  try { await components.whenReady(); wv = JSON.stringify(components.status()); } catch (e) { wv = 'שגיאה: ' + (e && e.message); }
  site = new BrowserWindow({ width: 1300, height: 800, x: 600, y: 60, title: 'FREE TV', webPreferences: { partition: 'persist:ftv' } });
  site.loadURL('https://web.freetv.tv/');
  ctl = new BrowserWindow({ width: 540, height: 520, x: 30, y: 60, alwaysOnTop: true, title: 'ניסיון Recut', webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  ctl.setMenuBarVisibility(false);
  ctl.webContents.session.setDisplayMediaRequestHandler((_req, cb) => {
    try { cb({ video: site.webContents.mainFrame, audio: site.webContents.mainFrame, enableLocalEcho: true }); } catch (e) { cb({}); }
  });
  ipcMain.handle('info', () => ({ wv, electron: process.versions.electron, chrome: process.versions.chrome }));
  ipcMain.handle('save', (_e, buf, report) => {
    let dir = path.join(app.getPath('downloads'), 'Video'); if (!fs.existsSync(dir)) dir = app.getPath('downloads');
    const p = path.join(dir, 'recut-ecs-trial.webm'); fs.writeFileSync(p, Buffer.from(buf));
    fs.writeFileSync(path.join(dir, 'recut-ecs-trial.json'), JSON.stringify(report, null, 1));
    return p;
  });
  ctl.loadFile(path.join(__dirname, 'ctl.html'));
  site.on('closed', () => app.quit()); ctl.on('closed', () => app.quit());
});
