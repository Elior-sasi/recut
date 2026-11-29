// Recut - things that only a desktop app can do:
// tray + run in background, start with Windows, wake from sleep for a scheduled recording,
// keep the PC awake while recording, a global record hotkey, TV guide (yes), free disk space,
// and switching the channel on an Android TV / Google TV streamer.
const { app, Tray, Menu, ipcMain, powerSaveBlocker, globalShortcut, nativeImage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36';
const dataFile = n => path.join(app.getPath('userData'), n);
const readJson = (n, d) => { try { return JSON.parse(fs.readFileSync(dataFile(n), 'utf8')); } catch (_) { return d; } };
const writeJson = (n, v) => { try { fs.writeFileSync(dataFile(n), JSON.stringify(v)); } catch (_) {} };

let settings = { tray: true, hotkey: true, wake: true, login: false };
let tray = null, quitting = false, blockerId = null;

function setup(getWin, iconDir) {
  const show = () => { const w = getWin(); if (!w) return; if (w.isMinimized()) w.restore(); w.show(); w.focus(); };

  /* ---------- tray: Recut keeps running (and keeps its schedule) when the window is closed ---------- */
  const trayImg = nativeImage.createFromPath(path.join(iconDir, 'normal.png')).resize({ width: 16, height: 16 });
  const trayRec = nativeImage.createFromPath(path.join(iconDir, 'rec_on.png')).resize({ width: 16, height: 16 });
  let nextText = 'אין הקלטות מתוזמנות';
  const buildMenu = () => Menu.buildFromTemplate([
    { label: 'פתח את Recut', click: show },
    { label: nextText, enabled: false },
    { type: 'separator' },
    { label: 'יציאה מ-Recut', click: () => { quitting = true; app.quit(); } }
  ]);
  tray = new Tray(trayImg);
  tray.setToolTip('Recut');
  tray.setContextMenu(buildMenu());
  tray.on('click', show);

  app.on('before-quit', () => { quitting = true; });
  const hookWindow = win => {
    win.on('close', ev => {
      if (!quitting && settings.tray) {
        ev.preventDefault();
        win.hide();
        if (!readJson('tray-hint.json', false)) {
          writeJson('tray-hint.json', true);
          try { new Notification({ title: 'Recut ממשיך לרוץ ליד השעון', body: 'ההקלטות המתוזמנות יתבצעו גם כשהחלון סגור. ליציאה: קליק ימני על האייקון ← יציאה.' }).show(); } catch (_) {}
        }
      }
    });
  };

  ipcMain.handle('bg:settings', (_e, s) => {
    settings = Object.assign(settings, s || {});
    if (process.platform === 'win32' && app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: !!settings.login, args: ['--hidden'] });
    }
    registerHotkey(getWin);
    return true;
  });
  ipcMain.handle('bg:next', (_e, txt) => { nextText = txt || 'אין הקלטות מתוזמנות'; tray.setContextMenu(buildMenu()); tray.setToolTip('Recut · ' + nextText); });
  ipcMain.handle('bg:show', () => show());
  ipcMain.handle('bg:notify', (_e, title, body) => {
    try { new Notification({ title, body, icon: path.join(iconDir, 'normal.png') }).show(); } catch (_) {}
  });

  /* ---------- recording state: keep the PC awake + tray icon ---------- */
  ipcMain.handle('bg:recording', (_e, on) => {
    if (on && blockerId == null) blockerId = powerSaveBlocker.start('prevent-app-suspension');
    if (!on && blockerId != null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
    tray.setImage(on ? trayRec : trayImg);
  });

  /* ---------- free space on the drive a file lives on ---------- */
  ipcMain.handle('bg:diskFree', (_e, p) => {
    try {
      if (!p) return null;
      const st = fs.statfsSync(path.parse(p).root || p);
      return st.bavail * st.bsize;
    } catch (_) { return null; }
  });

  /* ---------- wake the PC from sleep shortly before scheduled recordings (Windows task with WakeToRun) ---------- */
  ipcMain.handle('bg:wakeTimes', (_e, times) => setWakeTimes(times || []));

  /* ---------- TV guide (yes covers all the main Israeli channels) ---------- */
  ipcMain.handle('epg:channels', () => epgChannels());
  ipcMain.handle('epg:day', (_e, id, ymd) => epgDay(id, ymd));

  /* ---------- Android TV / Google TV streamer ---------- */
  ipcMain.handle('tv:pair', (e, host) => tvPair(e.sender, host));
  ipcMain.handle('tv:code', (_e, code) => tvCode(code));
  ipcMain.handle('tv:tune', (_e, opts) => tvTune(opts));
  ipcMain.handle('tv:key', (_e, key) => tvKey(key));
  ipcMain.handle('tv:status', () => { const t = readJson('tv.json', null); return t ? { host: t.host, paired: !!(t.cert && t.cert.key) } : null; });
  ipcMain.handle('tv:forget', () => { try { fs.unlinkSync(dataFile('tv.json')); } catch (_) {} return true; });
  ipcMain.handle('tv:discover', () => tvDiscover());

  return { hookWindow, show, startHidden: process.argv.includes('--hidden') || process.argv.includes('--wake') };
}

function registerHotkey(getWin) {
  globalShortcut.unregisterAll();
  if (!settings.hotkey) return;
  // Ctrl+Alt+R starts/stops recording even when Recut is in the background
  globalShortcut.register('CommandOrControl+Alt+R', () => {
    const w = getWin(); if (w && !w.isDestroyed()) w.webContents.send('hotkey:rec');
  });
}

/* ---------- wake timers ---------- */
const TASK = 'Recut Wake';
function setWakeTimes(times) {
  return new Promise(resolve => {
    if (process.platform !== 'win32' || !app.isPackaged) return resolve(false);
    const future = times.filter(t => t > Date.now() + 60000).sort((a, b) => a - b).slice(0, 20);
    if (!settings.wake || !future.length) {
      execFile('schtasks', ['/Delete', '/TN', TASK, '/F'], { windowsHide: true }, () => resolve(true));
      return;
    }
    const iso = t => { const d = new Date(t); const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00`; };
    const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Recut - wakes the PC for scheduled recordings</Description></RegistrationInfo>
  <Triggers>${future.map(t => `<TimeTrigger><StartBoundary>${iso(t)}</StartBoundary><Enabled>true</Enabled></TimeTrigger>`).join('')}</Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <WakeToRun>true</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>${esc(process.execPath)}</Command><Arguments>--wake</Arguments></Exec></Actions>
</Task>`;
    const f = path.join(os.tmpdir(), 'recut-wake.xml');
    fs.writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));
    execFile('schtasks', ['/Create', '/TN', TASK, '/XML', f, '/F'], { windowsHide: true }, err => {
      try { fs.unlinkSync(f); } catch (_) {}
      resolve(!err);
    });
  });
}

/* ---------- yes TV guide ---------- */
async function getJson(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'he-IL', accept: 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] != null && o[k] !== '') return o[k]; return null; };
// self-test only: a fake guide so the scheduler can be tested without the internet
const MOCK = process.env.RECUT_EPG_MOCK === '1';
function mockDay(id) {
  const now = Date.now(), base = Math.floor(now / 600e3) * 600e3, list = [];
  for (let k = -3; k < 12; k++) list.push({ title: k % 2 ? 'חדשות' : 'הסדרה שלי', desc: 'תיאור ' + k, start: base + k * 600e3, end: base + (k + 1) * 600e3, img: '' });
  return list;
}
async function epgChannels() {
  if (MOCK) return [{ id: '12', name: 'קשת 12', num: 12, logo: '' }, { id: '13', name: 'רשת 13', num: 13, logo: '' }];
  const cache = readJson('epg-channels.json', null);
  if (cache && Date.now() - cache.t < 24 * 3600e3 && cache.list.length) return cache.list;
  try {
    const d = await getJson('https://svc.yes.co.il/api/content/broadcast-schedule/channels?page=0&pageSize=1000');
    const list = (d.items || d.channels || []).map(c => ({
      id: String(pick(c, 'channelId', 'id')),
      name: String(pick(c, 'title', 'name') || ''),
      num: pick(c, 'channelNumber', 'number', 'lcn'),
      logo: pick(c, 'logoUrl', 'logo', 'imageUrl', 'image') || ''
    })).filter(c => c.id && c.name);
    if (list.length) writeJson('epg-channels.json', { t: Date.now(), list });
    return list;
  } catch (e) {
    if (cache && cache.list) return cache.list; // stale is better than nothing
    throw e;
  }
}
async function epgDay(id, ymd) {
  if (MOCK) return mockDay(id);
  const key = 'epg-' + String(id).replace(/[^\w-]/g, '') + '-' + String(ymd).replace(/[^\d-]/g, '') + '.json';
  const cache = readJson(key, null);
  if (cache && Date.now() - cache.t < 3 * 3600e3) return cache.list;
  const d = await getJson(`https://svc.yes.co.il/api/content/broadcast-schedule/channels/${encodeURIComponent(id)}?date=${encodeURIComponent(ymd)}&ignorePastItems=false`);
  const toMs = v => { if (v == null) return NaN; if (typeof v === 'number') return v < 1e12 ? v * 1000 : v; return Date.parse(v); };
  const list = (d.items || d.programs || []).map(p => ({
    title: String(pick(p, 'title', 'name') || '').trim(),
    desc: String(pick(p, 'description', 'shortDescription', 'synopsis') || '').trim(),
    start: toMs(pick(p, 'starts', 'start', 'startTime')),
    end: toMs(pick(p, 'ends', 'end', 'endTime')),
    img: pick(p, 'imageUrl', 'image') || ''
  })).filter(p => p.title && isFinite(p.start) && isFinite(p.end) && p.end > p.start).sort((a, b) => a.start - b.start);
  writeJson(key, { t: Date.now(), list });
  // tidy old guide files
  try {
    for (const f of fs.readdirSync(app.getPath('userData'))) {
      if (/^epg-.*\.json$/.test(f) && f !== 'epg-channels.json') {
        const st = fs.statSync(dataFile(f)); if (Date.now() - st.mtimeMs > 3 * 86400e3) fs.unlinkSync(dataFile(f));
      }
    }
  } catch (_) {}
  return list;
}

/* ---------- Android TV remote ---------- */
let pairing = null;
function atv() { return require('androidtv-remote'); }
function quiet(remote) {
  // the library reconnects forever after a close - switch that off when we are done
  try { if (remote.remoteManager) remote.remoteManager.start = async () => {}; remote.stop(); } catch (_) {}
}
function tvPair(sender, host) {
  return new Promise(resolve => {
    try { if (pairing) quiet(pairing); } catch (_) {}
    const { AndroidRemote } = atv();
    const r = new AndroidRemote(host, { service_name: 'Recut' });
    pairing = r;
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    r.on('secret', () => { if (!sender.isDestroyed()) sender.send('tv:needCode'); });
    r.on('ready', () => {
      writeJson('tv.json', { host, cert: r.getCertificate() });
      quiet(r); pairing = null;
      finish({ ok: true });
    });
    r.start().then(ok => { if (!ok) finish({ ok: false, err: 'החיבור לסטרימר נכשל' }); }).catch(err => finish({ ok: false, err: String(err && err.message || err) }));
    setTimeout(() => finish({ ok: false, err: 'הזמן עבר - לא התקבלה תשובה מהסטרימר' }), 120000);
  });
}
function tvCode(code) { if (pairing) { pairing.sendCode(String(code).trim().toUpperCase()); return true; } return false; }

function withRemote(fn, timeoutMs = 20000) {
  const t = readJson('tv.json', null);
  if (!t || !t.cert || !t.cert.key) return Promise.resolve({ ok: false, err: 'הסטרימר עוד לא מחובר' });
  return new Promise(resolve => {
    const { AndroidRemote } = atv();
    const r = new AndroidRemote(t.host, { service_name: 'Recut', cert: t.cert });
    let done = false;
    const finish = v => { if (!done) { done = true; quiet(r); resolve(v); } };
    r.on('unpaired', () => finish({ ok: false, err: 'הסטרימר ביטל את החיבור - צריך לחבר מחדש' }));
    r.on('ready', async () => {
      try { await fn(r); finish({ ok: true }); } catch (e) { finish({ ok: false, err: String(e && e.message || e) }); }
    });
    r.start().catch(err => finish({ ok: false, err: String(err && err.message || err) }));
    setTimeout(() => finish({ ok: false, err: 'הסטרימר לא ענה' }), timeoutMs);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
// wake the streamer, optionally open the TV app, then type the channel number + OK
function tvTune({ number, appLink, waitApp = 9000 } = {}) {
  return withRemote(async r => {
    const { RemoteKeyCode: K, RemoteDirection: D } = atv();
    r.sendKey(K.KEYCODE_WAKEUP, D.SHORT);
    await sleep(1500);
    if (appLink) { r.sendAppLink(appLink); await sleep(waitApp); }
    for (const ch of String(number || '').replace(/\D/g, '')) {
      r.sendKey(K['KEYCODE_' + ch], D.SHORT);
      await sleep(350);
    }
    if (number) { await sleep(400); r.sendKey(K.KEYCODE_DPAD_CENTER, D.SHORT); await sleep(800); }
  }, 30000 + (appLink ? waitApp : 0));
}

// one remote key (OK on a "next episode" screen, PLAY at the start of a series)
const KEYS = { ok: 'KEYCODE_DPAD_CENTER', play: 'KEYCODE_MEDIA_PLAY', pause: 'KEYCODE_MEDIA_PAUSE', back: 'KEYCODE_BACK' };
function tvKey(name) {
  return withRemote(async r => {
    const { RemoteKeyCode: K, RemoteDirection: D } = atv();
    const k = K[KEYS[name] || ''];
    if (k == null) throw new Error('unknown key');
    r.sendKey(k, D.SHORT);
    await sleep(500);
  });
}

/* find streamers on the home network (mDNS: _androidtvremote2._tcp) */
function tvDiscover() {
  return new Promise(resolve => {
    let Bonjour;
    try { ({ Bonjour } = require('bonjour-service')); } catch (_) { return resolve([]); }
    const b = new Bonjour();
    const found = new Map();
    const br = b.find({ type: 'androidtvremote2' }, s => {
      const ip = (s.addresses || []).find(a => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || s.referer && s.referer.address;
      if (ip) found.set(ip, { host: ip, name: s.name || ip });
    });
    setTimeout(() => { try { br.stop(); b.destroy(); } catch (_) {} resolve([...found.values()]); }, 4000);
  });
}

function isQuitting() { return quitting; }
module.exports = { setup, isQuitting };
