// Recut - things that only a desktop app can do:
// tray + run in background, start with Windows, wake from sleep for a scheduled recording,
// keep the PC awake while recording, a global record hotkey, TV guide (yes), free disk space,
// and switching the channel on an Android TV / Google TV streamer.
const { app, Tray, Menu, ipcMain, powerSaveBlocker, globalShortcut, nativeImage, Notification, safeStorage } = require('electron');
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

// old diagnostics go by themselves (Elior 6.12): ADB diag files, phone thumbnails, minidumps, rotated logs older than 30 days.
// Only inside Recut's own userData folders - never the save folder or anything of the user's.
function cleanOld(days = 30) {
  const lim = Date.now() - days * 864e5; let n = 0;
  const sweep = (dir, depth) => {
    let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of es) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 3) sweep(p, depth + 1); continue; }
      try { if (fs.statSync(p).mtimeMs < lim) { fs.unlinkSync(p); n++; } } catch (_) {}
    }
  };
  for (const d of ['adb-diag', 'web-diag', 'thumbs', path.join('Crashpad', 'reports'), path.join('Crashpad', 'completed')]) sweep(dataFile(d), 0);
  for (const f of ['ui-trace.log.old', 'crash.log.old', 'health.log.old', 'epg-channels.json', 'epg-channels-v2.json']) try { const p = dataFile(f); if (fs.statSync(p).mtimeMs < lim) { fs.unlinkSync(p); n++; } } catch (_) {}
  return n;
}
function setup(getWin, iconDir) {
  setTimeout(() => { try { cleanOld(); } catch (_) {} }, 90e3); setInterval(() => { try { cleanOld(); } catch (_) {} }, 864e5);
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
  let pageBusy = false;
  const hookWindow = win => {
    win.on('close', ev => {
      // uploads to Drive still going: don't cut them off - hide, finish them, then quit (Elior closed Recut mid-upload, 1.12)
      const upLeft = () => { try { return drive.status().items.some(i => i.status === 'queued' || i.status === 'uploading'); } catch (_) { return false; } };
      const busyUp = pageBusy || upLeft();
      if (!quitting && !settings.tray && busyUp) {
        ev.preventDefault(); win.hide();
        try { new Notification({ title: pageBusy ? 'Recut מסיים לשמור את הפרקים' : 'Recut מסיים להעלות ל-Drive', body: 'החלון נסגר, העבודה ממשיכה ברקע. Recut ייסגר לבד כשהיא תסתיים.' }).show(); } catch (_) {}
        const iv = setInterval(() => {
          const left = pageBusy || upLeft();
          if (!left && !win.isVisible()) { clearInterval(iv); quitting = true; app.quit(); }
          if (win.isVisible()) clearInterval(iv);
        }, 5000);
        return;
      }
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
  ipcMain.handle('bg:busy', (_e, on) => { pageBusy = !!on; }); // the page is saving (encoding) episodes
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
  ipcMain.handle('epg:source', () => epgSource);

  /* ---------- Android TV / Google TV streamer ---------- */
  ipcMain.handle('tv:pair', (e, host, name) => tvPair(e.sender, host, name));
  ipcMain.handle('tv:code', (_e, code) => tvCode(code));
  ipcMain.handle('tv:tune', (_e, opts) => tvTune(opts));
  ipcMain.handle('tv:key', (_e, key, host) => tvKey(key, host));
  // a trace of every key sent and every screen read (userData/ui-trace.log, ~1MB, the older half kept as .old) - to see later
  // where a search wandered off to (2.12 live: typing ended in STING+'s settings and nothing showed why)
  const uiTrace = line => { try { const p = path.join(app.getPath('userData'), 'ui-trace.log'); if (fs.existsSync(p) && fs.statSync(p).size > 1e6) fs.renameSync(p, p + '.old'); fs.appendFileSync(p, new Date().toISOString().slice(11, 23) + ' ' + line + '\n'); } catch (_) {} };
  const traceKeys = (how, keys) => uiTrace(how + ' ' + (keys || []).join(','));
  ipcMain.handle('tv:trace', (_e, line) => { uiTrace('note ' + String(line || '').slice(0, 300)); return true; });
  ipcMain.handle('tv:keys', (_e, keys, host) => { traceKeys('keys', keys); return tvKeysLive(keys, host); });
  ipcMain.handle('tv:text', (_e, text, host) => tvText(text, host));
  // open the live remote before a text box's keyboard opens, so its announcement (field counters) is heard (FREE TV, 2.12)
  ipcMain.handle('tv:imeArm', async (_e, host) => { try { hookIme(); await liveRemote(host); return { ok: true }; } catch (e) { return { ok: false, err: String(e && e.message || e) }; } });
  ipcMain.handle('tv:keysLive', (_e, keys, host) => { traceKeys('keysLive', keys); return tvKeysLive(keys, host); });
  // the streamer's on-screen UI through ADB (texts, ids, bounds, which element has focus)
  // STING+ pre-roll ads (Elior 2.12, "הטבח"): the ad is not DRM - ADB's screenshot shows it; the programme itself is black there
  ipcMain.handle('tv:adLit', async (_e, host) => {
    const list = tvList(), t = (host && list.find(x => x.host === host)) || list[0];
    if (!t || !t.adb) return { ok: false };
    try {
      const png = await adb().shot(t.host); if (!png || png.length < 100) return { ok: false };
      const bmp = nativeImage.createFromBuffer(png).resize({ width: 64, height: 36 }).toBitmap(); // BGRA
      let sum = 0, lit = 0; const n = bmp.length / 4;
      for (let i = 0; i < bmp.length; i += 4) { const y = (bmp[i + 2] * 3 + bmp[i + 1] * 6 + bmp[i]) / 10; sum += y; if (y > 40) lit++; }
      return { ok: true, luma: sum / n, lit: sum / n > 18 && lit / n > 0.08 };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // is the streamer playing? (`dumpsys audio`, players of the given app only) - a signal that works under DRM too
  ipcMain.handle('tv:playing', async (_e, host, pkg) => {
    const list = tvList(), t = (host && list.find(x => x.host === host)) || list[0];
    if (!t || !t.adb) return { ok: false, err: 'ADB לא מחובר' };
    try { return await adb().playing(t.host, pkg ? String(pkg) : ''); } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  // FREE TV's end buttons ("הפרק הבא" / "צפייה עד הסוף", Elior 2.12): its programme is black in ADB's screenshot (DRM), the
  // buttons over it are not - mean luma of a box (0..1 coords) + of the middle of the screen, from one screencap (<1s;
  // reading the UI tree while a video plays took far longer and missed the 7s the buttons stay)
  ipcMain.handle('tv:litBox', async (_e, host, box) => {
    const list = tvList(), t = (host && list.find(x => x.host === host)) || list[0];
    if (!t || !t.adb) return { ok: false };
    try {
      const png = await adb().shot(t.host); if (!png || png.length < 100) return { ok: false };
      const W = 192, H = 108, bmp = nativeImage.createFromBuffer(png).resize({ width: W, height: H }).toBitmap(); // BGRA
      const mean = (x0, y0, x1, y1) => { let sm = 0, n = 0; for (let y = Math.floor(y0 * H); y < Math.ceil(y1 * H); y++) for (let x = Math.floor(x0 * W); x < Math.ceil(x1 * W); x++) { const i = (y * W + x) * 4; sm += (bmp[i + 2] * 3 + bmp[i + 1] * 6 + bmp[i]) / 10; n++; } return n ? sm / n : 0; };
      const b = Array.isArray(box) && box.length === 4 ? box.map(Number) : [0, 0, 1, 1];
      return { ok: true, box: mean(b[0], b[1], b[2], b[3]), mid: mean(0.3, 0.3, 0.7, 0.7) };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
  });
  ipcMain.handle('tv:ui', async (_e, host) => {
    const list = tvList(), t = (host && list.find(x => x.host === host)) || list[0];
    if (!t || !t.adb) return { ok: false, err: 'ADB לא מחובר' };
    try {
      const r = await adb().uiTree(t.host); if (r) delete r.xml;
      if (r && r.nodes) { const f = r.nodes.find(n => n.focused), box = r.nodes.find(n => n.id === 'widget_search_text'), sg = r.nodes.filter(n => n.id === 'widget_suggestion_text').map(n => n.text);
        uiTrace('ui focus=' + (f ? (f.id || f.cls || '') + ':' + JSON.stringify(f.text || '') + f.bounds : '-') + (box ? ' box=' + JSON.stringify(box.text) : '') + (sg.length ? ' sugg=' + JSON.stringify(sg.slice(0, 4)) : '') + ' n=' + r.nodes.length); }
      else uiTrace('ui fail ' + (r && r.err || ''));
      return r;
    } catch (e) { uiTrace('ui err ' + (e && e.message)); return { ok: false, err: String(e && e.message || e) }; }
  });
  // series / season / episode names: TMDB through Unwatch's server (the key stays there, not in this public app)
  const META = 'https://unwatch-one.vercel.app/api/';
  const metaCache = new Map();
  const meta = async path => {
    const c = metaCache.get(path); if (c && Date.now() - c.t < 6 * 3600e3) return c.v;
    const v = await getJson(META + path); metaCache.set(path, { t: Date.now(), v }); return v;
  };
  // yes's own spelling of a title (Elior 2.12: "ברוטו", TMDB "בורוטו") from its public page, by the English name's slug -
  // only the page's title is read; a slug that isn't there (404) is skipped
  ipcMain.handle('meta:yesName', async (_e, slugs, movie) => {
    for (const sl of (slugs || []).filter(x => /^[a-z0-9-]{2,80}$/.test(x)).slice(0, 4)) {
      for (const dir of movie ? ['movies', 'tv/series'] : ['tv/series']) {
        try {
          const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 8000);
          const r = await fetch('https://www.yes.co.il/content/' + dir + '/' + sl + '/', { signal: ac.signal, redirect: 'follow' }).finally(() => clearTimeout(tm));
          if (!r.ok) continue;
          const html = (await r.text()).slice(0, 200000);
          const og = /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html) || /<title>([^<]+)<\/title>/i.exec(html);
          if (og) { // "yes - דרגון בול GT" (seen 2.12)
            const t = og[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim(), whole = t.replace(/^\s*yes\s*[-–|]\s*/i, '').trim();
            return { ok: true, names: [whole, ...t.split(/\s+[|–-]\s+/).map(x => x.trim())].filter((x, k, a) => /[א-ת]/.test(x) && a.indexOf(x) === k), slug: sl };
          }
        } catch (_) {}
      }
    }
    return { ok: false };
  });
  ipcMain.handle('meta:search', async (_e, q, all) => { try { return { ok: true, list: ((await meta('search?q=' + encodeURIComponent(String(q).slice(0, 100)))).results || []).filter(r => r.media === 'tv' || (all && r.media === 'movie')) }; } catch (e) { return { ok: false, err: String(e.message || e) }; } });
  ipcMain.handle('meta:titleKey', async (_e, key) => { try { if (!/^(tv|movie):\d+$/.test(String(key))) throw new Error('מזהה לא תקין'); return { ok: true, t: await meta('title?key=' + key) }; } catch (e) { return { ok: false, err: String(e.message || e) }; } });
  ipcMain.handle('meta:title', async (_e, id) => { try { return { ok: true, t: await meta('title?key=tv:' + (+id)) }; } catch (e) { return { ok: false, err: String(e.message || e) }; } });
  ipcMain.handle('meta:season', async (_e, id, n) => { try { return { ok: true, eps: (await meta('season?id=' + (+id) + '&n=' + (+n))).episodes || [] }; } catch (e) { return { ok: false, err: String(e.message || e) }; } });
  ipcMain.handle('tv:currentApp', (_e, host) => tvCurrentApp(host));
  // close an app and open it fresh by its package (FREE TV starts on its home, not where a search left it)
  ipcMain.handle('tv:restartApp', async (_e, pkg, host) => {
    const t = (host && tvList().find(x => x.host === host)) || tvList()[0];
    if (!t || !t.adb) return { ok: false, err: 'צריך ADB מחובר' };
    if (!/^[a-z][\w]*(\.[\w]+)+$/i.test(String(pkg || ''))) return { ok: false, err: 'bad package' };
    try { return await adb().restart(t.host, String(pkg)); } catch (e) { return { ok: false, err: String(e.message || e) }; }
  });
  // ADB: connect once (the TV asks to allow it), then tune opens the app by package through ADB
  ipcMain.handle('tv:audioOut', async (_e, set) => { const t = tvList()[0]; if (!t) return { ok: false, err: 'הסטרימר עוד לא מחובר' }; try { return await adb().audioOut(t.host, set); } catch (e) { return { ok: false, err: String(e.message || e) }; } });
  ipcMain.handle('tv:pullApk', async (_e, pkg) => { const t = tvList()[0]; if (!t) return { ok: false, err: 'הסטרימר עוד לא מחובר' }; try { return await adb().pullApk(t.host, String(pkg || 'il.co.stingtv.atv'), app.getPath('downloads')); } catch (e) { return { ok: false, err: String(e.message || e) }; } });
  // "בדיקת ADB": also kept as a file (userData/adb-diag, last 60) so a screen's UI tree can be studied later (mapping a new app)
  ipcMain.handle('tv:adbProbe', async (_e, host) => {
    const t = (host && tvList().find(x => x.host === host)) || tvList()[0];
    if (!t) return { ok: false, err: 'הסטרימר עוד לא מחובר' };
    const r = await adb().probe(t.host);
    try {
      const dir = path.join(app.getPath('userData'), 'adb-diag'); fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const xml = r.ui && r.ui.xml; if (r.ui) delete r.ui.xml;
      fs.writeFileSync(path.join(dir, 'diag-' + stamp + '.json'), JSON.stringify({ focus: r.focus, media: r.media, audio: r.audio, ui: r.ui }, null, 1));
      if (xml) fs.writeFileSync(path.join(dir, 'diag-' + stamp + '.xml'), xml);
      if (r.png) fs.writeFileSync(path.join(dir, 'diag-' + stamp + '.png'), Buffer.from(r.png, 'base64'));
      const old = fs.readdirSync(dir).filter(f => /^diag-/.test(f)).sort(); for (const f of old.slice(0, Math.max(0, old.length - 120))) fs.unlinkSync(path.join(dir, f));
    } catch (_) {}
    return r;
  });
  ipcMain.handle('tv:adb', async (_e, host, on) => {
    const list = tvList(), t = (host && list.find(x => x.host === host)) || list[0];
    if (!t) return { ok: false, err: 'הסטרימר עוד לא מחובר' };
    if (on === false) { t.adb = false; t.adbOff = true; writeJson('tv.json', { list }); return { ok: true }; }
    t.adbOff = false;
    const r = await adb().connect(t.host);
    if (r.ok) { t.adb = true; writeJson('tv.json', { list }); }
    return r;
  });
  // FREE TV recordings (Elior 2.12): animations off while recording so its player bar vanishes at once; the old values
  // are kept in tv.json (animPrev) until restored - also after a crash
  ipcMain.handle('tv:anim', async (_e, host, off) => {
    const list = tvList(), t = (host && list.find(x => x.host === host)) || list[0];
    if (!t || !t.adb) return { ok: false, err: 'צריך ADB מחובר' };
    try {
      if (off) {
        if (!t.animPrev) { const r = await adb().anim(t.host); if (!r.ok) return r; if (r.value.some(v => v !== 0)) { t.animPrev = r.value; writeJson('tv.json', { list }); } }
        return await adb().anim(t.host, [0, 0, 0]);
      }
      if (!t.animPrev) return { ok: true, value: null };
      const r = await adb().anim(t.host, t.animPrev);
      if (r.ok) { delete t.animPrev; writeJson('tv.json', { list }); }
      return r;
    } catch (e) { return { ok: false, err: String(e.message || e) }; }
  });
  // a few keys with a short gap (FREE TV: OK then BACK before the first frame of the episode)
  ipcMain.handle('tv:keysFast', async (_e, keys, host, gap) => {
    const list = tvList(), t = (host && list.find(x => x.host === host)) || list[0];
    if (!t || !t.adb) return tvKeysLive(keys, host);
    const map = { ok: 'KEYCODE_DPAD_CENTER', back: 'KEYCODE_BACK', left: 'KEYCODE_DPAD_LEFT', right: 'KEYCODE_DPAD_RIGHT', up: 'KEYCODE_DPAD_UP', down: 'KEYCODE_DPAD_DOWN' };
    traceKeys('fast', keys);
    try { return await adb().keys(t.host, (keys || []).map(k => map[k]).filter(Boolean), Math.max(40, Math.min(1000, +gap || 120))); } catch (e) { return { ok: false, err: String(e.message || e) }; }
  });
  ipcMain.handle('tv:status', () => { const l = tvList(); return l.length ? { host: l[0].host, paired: true, list: l.map(t => ({ host: t.host, name: t.name || t.host, adb: !!t.adb })) } : null; });
  ipcMain.handle('tv:forget', (_e, host) => { writeJson('tv.json', { list: tvList().filter(t => host && t.host !== host) }); return true; });

  /* ---------- reading text on the screen (episode numbers, pop-ups) - local, no internet ---------- */
  ipcMain.handle('ocr:read', (_e, png) => ocrRead(png));

  /* ---------- AI navigation inside the TV app (optional, the user's own API key) ---------- */
  ipcMain.handle('ai:setKey', (_e, provider, key, model) => aiSetKey(provider, key, model));
  ipcMain.handle('ai:status', () => { const a = aiCfg(); return a ? { provider: a.provider, model: a.model } : null; });
  // the built-in AI (runs on this computer, free)
  ipcMain.handle('ai:localStatus', () => ({ installed: local().installed(), meta: local().meta() }));
  ipcMain.handle('ai:installLocal', async e => {
    try {
      let last = 0;
      await local().install(p => { if (Date.now() - last > 400 && !e.sender.isDestroyed()) { last = Date.now(); e.sender.send('ai:progress', p); } });
      writeJson('ai.json', { provider: 'local' });
      return { ok: true };
    } catch (err) { return { ok: false, err: String(err && err.message || err) }; }
  });
  ipcMain.handle('ai:uninstallLocal', () => { local().uninstall(); const a = readJson('ai.json', null); if (a && a.provider === 'local') writeJson('ai.json', {}); return true; });
  ipcMain.handle('ai:step', (_e, img, goal, history) => aiStep(img, goal, history));
  ipcMain.handle('ai:test', () => aiTest());
  ipcMain.handle('tv:discover', () => tvDiscover());

  /* ---------- the phone remote (web app on the home network) ---------- */
  /* ---------- Google Drive: saved episodes go up automatically (rclone, scope drive.file) ---------- */
  const sendWin = (ch, ...a) => { const w = getWin(); if (w && !w.isDestroyed()) w.webContents.send(ch, ...a); };
  const drive = require('./drive').create({ app, dataFile, readJson, writeJson, send: sendWin, notify: (t, b) => sendWin('bg:notifyReq', t, b) });
  /* ---------- Google Calendar: scheduled recordings as events in a "Recut" calendar ---------- */
  const gcal = require('./gcal').create({ app, shell: require('electron').shell, safeStorage, readJson, writeJson, notify: (t, b) => sendWin('bg:notifyReq', t, b) });
  ipcMain.handle('gcal:status', () => gcal.status());
  ipcMain.handle('gcal:connect', () => { const w = getWin(); return gcal.connect().finally(() => { if (w && !w.isDestroyed()) { w.show(); w.focus(); } }); });
  ipcMain.handle('gcal:sync', (_e, items) => gcal.sync(items));
  ipcMain.handle('gcal:client', (_e, id, secret) => gcal.setClient(id, secret));
  ipcMain.handle('gcal:disconnect', () => gcal.disconnect());
  ipcMain.handle('drive:status', () => drive.status());
  ipcMain.handle('drive:connect', (_e, full) => drive.connect(!!full));
  ipcMain.handle('drive:folders', (_e, at) => drive.folders(at));
  ipcMain.handle('drive:mkdir', (_e, at) => drive.mkdir(at));
  ipcMain.handle('drive:disconnect', () => drive.disconnect());
  ipcMain.handle('drive:enqueue', (_e, file, folder, quiet) => drive.enqueue(file, folder, quiet));
  ipcMain.handle('drive:retry', (_e, id) => drive.retry(id));
  ipcMain.handle('drive:cancel', (_e, id) => drive.cancel(id));
  ipcMain.handle('drive:retryAll', () => drive.retryAll());
  ipcMain.handle('drive:clearDone', () => drive.clearDone());
  ipcMain.handle('drive:states', (_e, files) => (files || []).map(f => drive.state(f)));
  ipcMain.handle('drive:doneList', () => drive.doneList());
  // a Drive file back into a folder of Recut's own under the temp folder (never the save folder - the Drive copy is the one that counts)
  ipcMain.handle('drive:fetch', (_e, folder, name) => {
    const dest = path.join(require('os').tmpdir(), 'recut_endfix', String(name).replace(/[\\/:*?"<>|]/g, '_'));
    return drive.fetchBack(String(folder), String(name), dest).then(r => Object.assign(r, { path: dest }));
  });
  ipcMain.handle('drive:dropFetched', (_e, p) => { const d = path.join(require('os').tmpdir(), 'recut_endfix'); if (String(p).startsWith(d + path.sep)) try { fs.unlinkSync(p); } catch (_) {} return true; });

  // ADB connects by itself right after start (and checks every 30 min; every use reconnects if needed), for each streamer the user didn't switch it off on.
  // The first time the TV asks to allow this computer - one notification asks the user to approve it there.
  let adbAsked = {};
  async function adbAuto() {
    const list = tvList();
    for (const t of list) {
      if (t.adbOff) continue;
      let r; try { r = await adb().connect(t.host); } catch (_) { continue; }
      const cur = tvList(), x = cur.find(y => y.host === t.host); if (!x) continue;
      if (r.ok && !x.adb) { x.adb = true; writeJson('tv.json', { list: cur }); }
      if (!r.ok && r.state === 'unauthorized' && !adbAsked[t.host]) { adbAsked[t.host] = true; sendWin('bg:notifyReq', 'Recut - אישור בטלוויזיה', 'בטלוויזיה מופיעה שאלה "לאפשר ניפוי באגים?" - סמן "תמיד מהמחשב הזה" ואשר. כך Recut יפתח את STING+ ויבחר פרקים בדיוק.'); }
      if (!r.ok && x.adb && r.state === 'none') { /* streamer off / asleep: keep the flag, try again later */ }
    }
  }
  setTimeout(() => adbAuto().catch(() => {}), 3000);
  setInterval(() => adbAuto().catch(() => {}), 30 * 60e3);
  const tvStat = () => { const l = tvList(); return l.length ? { list: l.map(t => ({ host: t.host, name: t.name || t.host, adb: !!t.adb })) } : null; };
  require('./remote').create({
    getWin, appDir: path.join(__dirname, 'app'), iconFile: path.join(iconDir, 'normal.png'),
    dataFile, readJson, writeJson, ipcMain,
    tv: { status: tvStat, tune: tvTune, keys: tvKeys, keysLive: tvKeysLive }, epg: { channels: epgChannels, day: epgDay }, drive
  });

  return { hookWindow, show, gcalArgv: argv => gcal.handleArgv(argv), startHidden: process.argv.includes('--hidden') || process.argv.includes('--wake') };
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
// backup guide: rebuilt every night by this app's GitHub job from the community iptv-org grabbers
const GH = 'https://raw.githubusercontent.com/Elior-sasi/recut/epg/';
async function ghChannels() { const d = await getJson(GH + 'channels.json'); return (d.channels || []).map(c => ({ id: String(c.id), name: c.name, num: null, logo: '', src: c.src })); }
async function ghDay(id, ymd) {
  const list = await getJson(GH + 'ch/' + String(id).replace(/[^\w:-]/g, '_').replace(':', '-') + '.json');
  const [y, m, d] = String(ymd).split('-').map(Number);
  const from = new Date(y, m - 1, d).getTime(), to = from + 86400e3;
  return list.filter(p => p[1] > from && p[0] < to).map(p => ({ title: p[2], desc: p[3] || '', start: p[0], end: p[1], img: '' }));
}
// freetv (עידן+ channels: כאן 11, קשת 12, רשת 13...) - a second independent source
async function ftvDay(siteId, ymd) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const iso = t => { const z = new Date(t); const p = n => String(n).padStart(2, '0'); const off = -z.getTimezoneOffset(); return `${z.getFullYear()}-${p(z.getMonth() + 1)}-${p(z.getDate())}T00:00${off >= 0 ? '+' : '-'}${p(Math.floor(Math.abs(off) / 60))}${p(Math.abs(off) % 60)}`; };
  const from = new Date(y, m - 1, d).getTime();
  const url = `https://web.freetv.tv/api/products/lives/programmes?liveId[]=${encodeURIComponent(siteId)}&since=${encodeURIComponent(iso(from))}&till=${encodeURIComponent(iso(from + 86400e3))}&lang=HEB&platform=BROWSER`;
  const items = await getJson(url);
  return (items || []).map(it => ({ title: String(it.title || '').trim(), desc: String(it.description || it.lead || '').trim(), start: Date.parse(it.since), end: Date.parse(it.till), img: '' }))
    .filter(p => p.title && isFinite(p.start) && isFinite(p.end));
}
let epgSource = 'yes';
// Hebrew channel names, as yes shows them on its guide page (the API gives English names only), by channel number
const HE_NAMES = {"4": "yes ישראלי", "8": "yes דוקו", "9": "ישראל פלוס", "10": "ערוץ הכלכלה", "11": "כאן 11", "12": "קשת 12", "13": "רשת 13", "14": "ערוץ 14", "16": "ערוץ 16", "17": "ערוץ הדרמות הטורקיות+", "21": "ערוץ הדרמות הטורקיות 2", "22": "ערוץ הדרמות הטורקיות 3", "23": "ערוץ 23 - רק ישראלי", "24": "ערוץ 24 החדש", "25": "הערוץ הים תיכוני", "27": "ערוץ ההומור", "30": "ערוץ הדרמות הישראליות", "32": "הערוץ הים תיכוני+", "33": "מכאן", "35": "ויוה טלנובלות", "36": "ויוה איסטנבול", "37": "ויוה וינטג'", "38": "הערוץ הים תיכוני 2", "39": "ערוץ הדרמות הספרדיות 1", "40": "ערוץ הדרמות הספרדיות 2", "44": "ערוץ ההיסטוריה", "45": "ערוץ ההיסטוריה HD", "46": "ערוץ האקשן העולמי 1", "51": "ספורט 1", "52": "ספורט 2", "53": "ספורט 3", "54": "ספורט 4", "63": "מוטורויז'ן", "65": "בית+", "66": "ערוץ העיצוב", "67": "ערוץ הנופש", "68": "ערוץ האהבה", "69": "ערוץ האופנה הישראלי", "70": "ערוץ הריאליטי", "71": "ערוץ השעשועונים", "72": "ערוץ הטיולים", "73": "ערוץ האוכל", "74": "ערוץ החיים הטובים", "75": "דרמות יומיות", "78": "יויו", "79": "שירי ילדותי", "80": "כאן חינוכית", "81": "בייבי", "82": "הופ!", "83": "ילדות ישראלית", "86": "ערוץ הכוכבים", "87": "ערוץ הילדים", "93": "ערוץ ג'וניור", "95": "לולי", "96": "ילדותי", "97": "ערוץ הידברות", "98": "ערוץ 98", "99": "ערוץ הכנסת", "109": "ערוץ הסרטים הים תיכוני 2", "110": "ערוץ האקשן העולמי 2", "111": "ערוץ הסרטים הים תיכוני 1", "112": "ערוץ הדרמות ההודיות 1", "113": "ערוץ הדרמות ההודיות 2", "114": "בוליווד - סרטים הודים", "115": "בוליווד - סדרות", "116": "ערוץ הבריאות", "117": "ערוץ אגו", "200": "מוזיקה il", "201": "במה ישראלית", "210": "ערוץ המוסיקה היוונית", "221": "דוק - ערוץ הבריאות של ישראל", "311": "כאן 11 מונגש", "312": "קשת 12 מונגש", "313": "רשת 13 מונגש", "511": "כאן 11 מונגש"};
// FREE TV's own channels (Elior 6.12): the ones yes doesn't carry join the guide as "ftv:<site id>" - their guide is read straight
// from the site (ftvDay) and they are recorded inside Recut (FREE TV's window), no tuning. Those yes has (site id → yes number)
// stay yes's, the sign-language copies are left out.
const FTV_ON_YES = { 3359448: 9, 3370462: 11, 3340020: 12, 3328044: 13, 3457869: 14, 7956757: 16, 3509587: 35, 3509588: 36, 7441899: 75, 3584129: 79, 3520309: 78, 3341401: 81, 3355713: 86, 3584128: 96, 3370497: 80, 3355714: 93, 3513313: 87, 3371021: 33, 3362990: 99, 3393327: 200, 3355712: 24 };
const chNorm = s => String(s || '').replace(/ערוץ|הערוץ|freetv|free tv|[^\p{L}\p{N}]/giu, '').toLowerCase();
async function ftvChannels() {
  const cache = readJson('epg-ftv-channels.json', null);
  if (cache && Date.now() - cache.t < 24 * 3600e3 && cache.list.length) return cache.list;
  try {
    const d = await getJson('https://web.freetv.tv/api/products/lives?platform=BROWSER&maxResults=200');
    const list = ((d && d.items) || (Array.isArray(d) ? d : [])).filter(l => l && l.id && l.title && !l.radio && !/כבדי שמיעה|מונגש/.test(l.title))
      .map(l => { const t = String(l.title).trim(); return { id: 'ftv:' + l.id, name: /free ?tv/i.test(t) ? t : t + ' (FREE TV)', site: t, num: null, logo: '', onYes: FTV_ON_YES[l.id] || 0, ftv: true }; });
    if (!list.length) throw new Error('empty');
    writeJson('epg-ftv-channels.json', { t: Date.now(), list });
    return list;
  } catch (_) { return cache && cache.list ? cache.list : []; }
}
async function epgChannels() {
  if (MOCK) return yesChannels();
  let yes = [], err = null, ftv = [];
  try { yes = await yesChannels(); } catch (e) { err = e; }
  try { ftv = await ftvChannels(); } catch (_) {}
  if (!yes.length && !ftv.length) throw err || new Error('no channels');
  const nums = new Set(yes.map(c => +c.num).filter(Boolean)), names = new Set(yes.map(c => chNorm(c.name)));
  return yes.concat(ftv.filter(c => !(c.onYes && nums.has(c.onYes)) && !names.has(chNorm(c.site))).map(({ site, onYes, ...c }) => c));
}
async function yesChannels() {
  if (MOCK) return [{ id: '12', name: 'קשת 12', num: 12, logo: '' }, { id: '13', name: 'רשת 13', num: 13, logo: '' }];
  const cache = readJson('epg-channels-v3.json', null);
  if (cache && Date.now() - cache.t < 24 * 3600e3 && cache.list.length) return cache.list;
  try {
    const d = await getJson('https://svc.yes.co.il/api/content/broadcast-schedule/channels?page=0&pageSize=1000');
    const list = (d.items || d.channels || []).map(c => ({
      id: String(pick(c, 'channelId', 'id')),
      name: HE_NAMES[String(pick(c, 'channelNumber', 'number', 'lcn'))] || String(pick(c, 'title', 'name') || ''),
      en: String(pick(c, 'title', 'name') || ''),
      num: pick(c, 'channelNumber', 'number', 'lcn'),
      logo: pick(c, 'logoUrl', 'logo', 'imageUrl', 'image') || ''
    })).filter(c => c.id && c.name);
    if (!list.length) throw new Error('empty');
    epgSource = 'yes';
    writeJson('epg-channels-v3.json', { t: Date.now(), list });
    return list;
  } catch (e) {
    // yes changed or is down - the nightly backup copy on GitHub (yes + freetv channels)
    try {
      const list = await ghChannels();
      if (list.length) { epgSource = 'github'; writeJson('epg-channels-v3.json', { t: Date.now(), list }); return list; }
    } catch (_) {}
    if (cache && cache.list) return cache.list; // stale is better than nothing
    throw e;
  }
}
async function epgDay(id, ymd) {
  if (MOCK) return mockDay(id);
  const key = 'epg-' + String(id).replace(/[^\w-]/g, '') + '-' + String(ymd).replace(/[^\d-]/g, '') + '.json';
  const cache = readJson(key, null);
  // Elior 5.12: past days were empty - the sources keep only a few days back, an empty answer was saved as that day's guide and
  // files were removed after 9 days. A day that has passed is final: what is kept is used; nothing is saved for an empty answer,
  // and a shorter list never replaces a fuller one (a day asked for the evening before comes with half its programmes)
  const [yy, mm, dd] = String(ymd).split('-').map(Number), dayEnd = new Date(yy, mm - 1, dd).getTime() + 86400e3, past = Date.now() > dayEnd + 6 * 3600e3;
  const full = cache && cache.list && cache.list.length ? cache.list : null;
  if (full && (past ? cache.t > dayEnd : Date.now() - cache.t < 3 * 3600e3)) return full;
  if (cache && !full && Date.now() - cache.t < 20 * 60e3) return []; // asked a moment ago, nothing there
  let list = null;
  const sources = String(id).startsWith('ftv:')
    ? [() => ghDay(id, ymd), () => ftvDay(String(id).slice(4), ymd)]
    : [() => yesDay(id, ymd), () => ghDay(id, ymd)];
  let lastErr = null;
  for (const src of sources) {
    try { const l = await src(); if (l && l.length) { list = l; if (!String(id).startsWith('ftv:')) epgSource = src === sources[0] ? 'yes' : 'github'; break; } } catch (e) { lastErr = e; }
  }
  if (!list) { if (full) return full; if (lastErr && !cache) throw lastErr; list = []; }
  list = list.filter(p => p.title && isFinite(p.start) && isFinite(p.end) && p.end > p.start).sort((a, b) => a.start - b.start);
  const span = l => l.reduce((t, p) => t + (p.end - p.start), 0);
  if (full && span(full) > span(list) * 1.15) { if (!past) writeJson(key, { t: cache.t, list: full }); return full; } // the kept one covers more of the day
  writeJson(key, { t: Date.now(), list });
  // tidy old guide files
  try {
    for (const f of fs.readdirSync(app.getPath('userData'))) {
      if (/^epg-.*\.json$/.test(f) && f !== 'epg-channels-v3.json') {
        const st = fs.statSync(dataFile(f)); const dm = /-(\d{4})-(\d{1,2})-(\d{1,2})\.json$/.exec(f), day = dm ? new Date(+dm[1], +dm[2] - 1, +dm[3]).getTime() : st.mtimeMs; if (Date.now() - day > 16 * 86400e3) fs.unlinkSync(dataFile(f)); // by the guide's own day (the list offers 14 back)
      }
    }
  } catch (_) {}
  return list;
}
async function yesDay(id, ymd) {
  const d = await getJson(`https://svc.yes.co.il/api/content/broadcast-schedule/channels/${encodeURIComponent(id)}?date=${encodeURIComponent(ymd)}&ignorePastItems=false`);
  const toMs = v => { if (v == null) return NaN; if (typeof v === 'number') return v < 1e12 ? v * 1000 : v; return Date.parse(v); };
  return (d.items || d.programs || []).map(p => ({
    title: String(pick(p, 'title', 'name') || '').trim(),
    desc: String(pick(p, 'description', 'shortDescription', 'synopsis') || '').trim(),
    start: toMs(pick(p, 'starts', 'start', 'startTime')),
    end: toMs(pick(p, 'ends', 'end', 'endTime')),
    img: pick(p, 'imageUrl', 'image') || ''
  }));
}

/* ---------- Android TV remote ---------- */
let pairing = null;
function atv() { return require('androidtv-remote'); }
let adbMod = null;
const adb = () => adbMod || (adbMod = require('./adb').create({ dataFile }));
function quiet(remote) {
  // the library reconnects forever after a close - switch that off when we are done
  try { if (remote.remoteManager) remote.remoteManager.start = async () => {}; remote.stop(); } catch (_) {}
}
// paired streamers: { list: [{ host, name, cert }] } (older single-streamer file is migrated)
function tvList() {
  const t = readJson('tv.json', null);
  if (!t) return [];
  if (Array.isArray(t.list)) return t.list.filter(x => x.cert && x.cert.key);
  return t.cert && t.cert.key ? [{ host: t.host, name: t.host, cert: t.cert }] : [];
}
// the streamer can answer a request with an error message (e.g. an app link it won't open);
// the library emits it as 'error' on an inner object nobody listens to, which would crash Recut
function noErr(r) { try { for (const o of [r, r.remoteManager, r.pairingManager]) if (o && !o.listenerCount('error')) o.on('error', e => console.warn('streamer error:', e && (e.error || e.message) || e)); } catch (_) {} }
function tvPair(sender, host, name) {
  return new Promise(resolve => {
    try { if (pairing) quiet(pairing); } catch (_) {}
    const { AndroidRemote } = atv();
    const r = new AndroidRemote(host, { service_name: 'Recut' });
    pairing = r;
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    r.on('secret', () => { if (!sender.isDestroyed()) sender.send('tv:needCode'); });
    r.on('ready', () => {
      writeJson('tv.json', { list: [...tvList().filter(x => x.host !== host), { host, name: name || host, cert: r.getCertificate() }] });
      quiet(r); pairing = null;
      finish({ ok: true });
    });
    r.start().then(ok => { if (!ok) finish({ ok: false, err: 'החיבור לסטרימר נכשל' }); }).catch(err => finish({ ok: false, err: String(err && err.message || err) })); noErr(r);
    setTimeout(() => finish({ ok: false, err: 'הזמן עבר - לא התקבלה תשובה מהסטרימר' }), 120000);
  });
}
function tvCode(code) { if (pairing) { pairing.sendCode(String(code).trim().toUpperCase()); return true; } return false; }

function withRemote(fn, timeoutMs = 20000, host) {
  dropLive(); // one remote connection at a time: a second one waits behind the kept-open one (an OK took ~40s, or never landed - seen live)
  const list = tvList();
  const t = (host && list.find(x => x.host === host)) || list[0];
  if (!t) return Promise.resolve({ ok: false, err: 'הסטרימר עוד לא מחובר' });
  return new Promise(resolve => {
    const { AndroidRemote } = atv();
    const r = new AndroidRemote(t.host, { service_name: 'Recut', cert: t.cert });
    r.on('powered', v => { r._powered = !!v; }); r.on('current_app', a => { r._app = String(a || ''); });
    let done = false;
    const finish = v => { if (!done) { done = true; quiet(r); resolve(v); } };
    r.on('unpaired', () => finish({ ok: false, err: 'הסטרימר ביטל את החיבור - צריך לחבר מחדש' }));
    r.on('ready', async () => {
      try { const extra = await fn(r); finish(Object.assign({ ok: true }, extra && typeof extra === 'object' ? extra : {})); } catch (e) { finish({ ok: false, err: String(e && e.message || e) }); }
    });
    r.start().catch(err => finish({ ok: false, err: String(err && err.message || err) })); noErr(r);
    setTimeout(() => finish({ ok: false, err: 'הסטרימר לא ענה' }), timeoutMs);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
// wake the streamer, optionally open the TV app, then type the channel number + OK
function tvTune({ number, appLink, waitApp = 9000, host } = {}) {
  return withRemote(async r => {
    const { RemoteKeyCode: K, RemoteDirection: D } = atv();
    const res = {};
    // some boxes (the HOT streamer among them) ignore WAKEUP in standby: if it says it's off, press POWER
    for (let i = 0; i < 15 && r._powered === undefined; i++) await sleep(100);
    if (r._powered === false) { r.sendKey(K.KEYCODE_POWER, D.SHORT); await sleep(4000); }
    else { r.sendKey(K.KEYCODE_WAKEUP, D.SHORT); await sleep(1500); }
    if (appLink) {
      const pkg = /^[a-z][\w]*(\.[\w]+)+$/i.test(appLink) ? appLink : '';
      for (let i = 0; i < 10 && r._app === undefined; i++) await sleep(100);
      // the app is already open, but maybe on a page (a series, the search - left there by an ADB search): digits do nothing there
      // (seen live 1.12: the 19:00 recording stayed on Dragon Ball's page). With ADB: on a page → restart the app → its live TV
      if (pkg && r._app === pkg && number) {
        const tItem = tvList().find(x => x.host === host) || tvList()[0];
        if (tItem && tItem.adb) {
          const u = await adb().uiTree(tItem.host).catch(() => null);
          const onPage = u && u.ok && u.nodes.some(n => /widget_(main_hub_menu_item_text|horizontal_container|search|actionmenu|suggestion)/.test(n.id));
          res.onPage = !!onPage;
          if (onPage) {
            const a = await adb().restart(tItem.host, pkg);
            res.restart = a.ok ? 'ok' : a.err;
            if (a.ok) { await sleep(Math.max(waitApp, 9000)); return await typeDigits(); }
          }
        }
      }
      if (!(pkg && r._app === pkg)) {
        // another app in front (e.g. NEXT TV's sign-in) can swallow the launch, and then the digits land in its fields: go home first
        if (r._app && r._app !== pkg) { r.sendKey(K.KEYCODE_HOME, D.SHORT); await sleep(1500); }
        // ADB connected for this streamer: open the app by its package, exactly (no store / chooser)
        const tItem = tvList().find(x => x.host === host) || tvList()[0];
        if (pkg && tItem && tItem.adb) {
          const a = await adb().launch(tItem.host, pkg);
          res.adb = a.ok ? 'ok' : a.err;
          if (a.ok) {
            for (let i = 0; i < 40 && r._app !== pkg; i++) await sleep(200);
            if (r._app) { res.appOpen = r._app === pkg; res.app = r._app; }
            if (!r._app || r._app === pkg) { await sleep(Math.min(waitApp, 6000)); return await typeDigits(); }
          }
        }
        // apps whose own web link opens them (read from the app's manifest): sturdier than market://, which the HOT box ignores at times
        // (STING+'s own https link only opens a browser chooser on the streamer's build of the app - not used)
        r.sendAppLink(pkg ? 'market://launch?id=' + pkg : appLink); // a bare package name opens that app
        if (pkg) {
          // some boxes ignore the market:// launch (e.g. when the app already runs in the background): try a plain launcher intent
          // only when the box really reports another app in front (some boxes never report it - then leave it alone)
          for (let i = 0; i < 25 && r._app !== pkg; i++) await sleep(200);
          if (r._app && r._app !== pkg) { r.sendAppLink('intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LEANBACK_LAUNCHER;package=' + pkg + ';end'); for (let i = 0; i < 25 && r._app !== pkg; i++) await sleep(200); }
          if (r._app) { res.appOpen = r._app === pkg; res.app = r._app; }
          if (r._app && r._app !== pkg) { // still not open (a chooser / the store / home): close what popped up, don't type digits into it
            r.sendKey(K.KEYCODE_BACK, D.SHORT); await sleep(600);
            return res;
          }
        }
        await sleep(waitApp);
      }
    }
    return await typeDigits();
    async function typeDigits() {
      for (const ch of String(number || '').replace(/\D/g, '')) {
        r.sendKey(K['KEYCODE_' + ch], D.SHORT);
        await sleep(350);
      }
      if (number) { await sleep(400); r.sendKey(K.KEYCODE_DPAD_CENTER, D.SHORT); await sleep(800); }
      return res;
    }
  }, 75000 + (appLink ? waitApp : 0), host);
}

// one remote key (OK on a "next episode" screen, PLAY at the start of a series)
const KEYS = { ok: 'KEYCODE_DPAD_CENTER', play: 'KEYCODE_MEDIA_PLAY', pause: 'KEYCODE_MEDIA_PAUSE', back: 'KEYCODE_BACK',
  up: 'KEYCODE_DPAD_UP', down: 'KEYCODE_DPAD_DOWN', left: 'KEYCODE_DPAD_LEFT', right: 'KEYCODE_DPAD_RIGHT', home: 'KEYCODE_HOME', playpause: 'KEYCODE_MEDIA_PLAY_PAUSE',
  volup: 'KEYCODE_VOLUME_UP', voldown: 'KEYCODE_VOLUME_DOWN', mute: 'KEYCODE_VOLUME_MUTE', chup: 'KEYCODE_CHANNEL_UP', chdown: 'KEYCODE_CHANNEL_DOWN', guide: 'KEYCODE_GUIDE', power: 'KEYCODE_POWER', wakeup: 'KEYCODE_WAKEUP' };
// which app is open on the streamer right now (its package name) - so the user doesn't have to look it up
function tvCurrentApp(host) {
  const list = tvList();
  const t = (host && list.find(x => x.host === host)) || list[0];
  if (!t) return Promise.resolve({ ok: false, err: 'הסטרימר עוד לא מחובר' });
  return new Promise(resolve => {
    const { AndroidRemote } = atv();
    const r = new AndroidRemote(t.host, { service_name: 'Recut', cert: t.cert });
    let done = false;
    const finish = v => { if (!done) { done = true; quiet(r); resolve(v); } };
    r.on('current_app', pkg => { if (pkg) finish({ ok: true, app: String(pkg) }); });
    r.on('unpaired', () => finish({ ok: false, err: 'הסטרימר ביטל את החיבור - צריך לחבר מחדש' }));
    r.start().catch(err => finish({ ok: false, err: String(err && err.message || err) })); noErr(r);
    setTimeout(() => finish({ ok: false, err: 'הסטרימר לא אמר איזו אפליקציה פתוחה' }), 10000);
  });
}
// the phone remote presses keys one at a time: keep one connection open (closed after 45s of quiet), so a press lands at once
let liveR = null;
function liveRemote(host) {
  const list = tvList();
  const t = (host && list.find(x => x.host === host)) || list[0];
  if (!t) return Promise.reject(new Error('הסטרימר עוד לא מחובר'));
  if (liveR && liveR.host === t.host && liveR.ready) { clearTimeout(liveR.idle); liveR.idle = setTimeout(dropLive, 45000); return liveR.ready; }
  dropLive();
  const { AndroidRemote } = atv();
  const r = new AndroidRemote(t.host, { service_name: 'Recut', cert: t.cert });
  const L = liveR = { host: t.host, r };
  L.ready = new Promise((resolve, reject) => {
    const to = setTimeout(() => { dropLive(); reject(new Error('הסטרימר לא ענה')); }, 12000);
    r.on('ready', () => { clearTimeout(to); resolve(r); });
    r.on('unpaired', () => { clearTimeout(to); dropLive(); reject(new Error('הסטרימר ביטל את החיבור - צריך לחבר מחדש')); });
    r.start().catch(e => { clearTimeout(to); dropLive(); reject(e); }); noErr(r);
    try { r.remoteManager && r.remoteManager.client && r.remoteManager.client.on('close', () => { if (liveR === L) liveR = null; }); } catch (_) {}
  });
  L.ready.catch(() => {});
  L.idle = setTimeout(dropLive, 45000);
  return L.ready;
}
function dropLive() { if (!liveR) return; clearTimeout(liveR.idle); try { quiet(liveR.r); } catch (_) {} liveR = null; }
// with ADB on, keys go through ADB (reliable); the TV-remote protocol stays the fallback
async function adbKeys(names, host) {
  const t = (host && tvList().find(x => x.host === host)) || tvList()[0];
  if (!t || !t.adb) return false;
  const codes = (names || []).map(n => KEYS[String(n).toLowerCase()]).filter(Boolean);
  if (!codes.length) return false;
  try { const r = await adb().keys(t.host, codes); return !!(r && r.ok); } catch (_) { return false; }
}
async function tvKeysLive(names, host) {
  if (await adbKeys(names, host)) return { ok: true, via: 'adb' };
  hookIme();
  try {
    const r = await liveRemote(host);
    const { RemoteKeyCode: K, RemoteDirection: D } = atv();
    for (const name of (names || []).slice(0, 16)) { const k = K[KEYS[String(name).toLowerCase()] || '']; if (k != null) { r.sendKey(k, D.SHORT); await sleep(180); } }
    return { ok: true };
  } catch (e) { dropLive(); return tvKeys(names, host); } // fall back to a fresh connection
}
// typing text into the focused search box, the way Google's TV remote app does it (IME batch edit) - Hebrew too.
// The library's proto lacks the text fields, so the message is encoded here; the counters come from the box's own IME messages.
let imeState = { ime: 0, field: 0, at: 0 }, imeHooked = false, imeType = null;
function hookIme() {
  if (imeHooked) return;
  imeHooked = true;
  try {
    const { remoteMessageManager: M } = require('androidtv-remote/dist/remote/RemoteMessageManager.js');
    const orig = M.parse.bind(M);
    M.parse = buf => {
      const m = orig(buf);
      try {
        const b = m && m.remoteImeBatchEdit;
        if (b) imeState = { ime: b.imeCounter | 0, field: b.fieldCounter | 0, at: Date.now() };
        const sh = m && m.remoteImeShowRequest;
        if (sh && sh.remoteTextFieldStatus) imeState = Object.assign({}, imeState, { field: sh.remoteTextFieldStatus.counterField | 0, at: Date.now() });
      } catch (_) {}
      return m;
    };
  } catch (e) { console.warn('ime hook', e); }
}
function imeMsg() {
  if (imeType) return imeType;
  const pb = require('protobufjs');
  const root = pb.parse('syntax = "proto3"; package rx; message O { int32 start = 1; int32 end = 2; string value = 3; } message E { int32 insert = 1; O text_field_status = 2; } message B { int32 ime_counter = 1; int32 field_counter = 2; repeated E edit_info = 3; } message M { B remote_ime_batch_edit = 21; }').root;
  return (imeType = root.lookupType('rx.M'));
}
async function tvText(text, host) {
  text = String(text || '').slice(0, 120);
  if (!text) return { ok: false, err: 'אין טקסט' };
  hookIme();
  try {
    const r = await liveRemote(host);
    for (let i = 0; i < 15 && Date.now() - imeState.at > 20000; i++) await sleep(200); // the box announces the focused field
    const T = imeMsg();
    const len = [...text].length;
    const msg = T.create({ remoteImeBatchEdit: { imeCounter: imeState.ime, fieldCounter: imeState.field, editInfo: [{ insert: 1, textFieldStatus: { start: len - 1, end: len - 1, value: text } }] } });
    r.remoteManager.client.write(T.encodeDelimited(msg).finish());
    return { ok: true, field: Date.now() - imeState.at < 20000 };
  } catch (e) { dropLive(); return { ok: false, err: String(e && e.message || e) }; }
}
function tvKey(name, host) { return tvKeysLive([name], host); }
async function tvKeys(names, host) {
  if (await adbKeys(names, host)) return { ok: true, via: 'adb' };
  return withRemote(async r => {
    const { RemoteKeyCode: K, RemoteDirection: D } = atv();
    for (const name of (names || []).slice(0, 8)) {
      const k = K[KEYS[String(name).toLowerCase()] || ''];
      if (k == null) continue;
      r.sendKey(k, D.SHORT);
      await sleep(450);
    }
  }, 25000, host);
}

/* ---------- OCR (Tesseract, Hebrew + English, bundled models) ---------- */
let ocrWorker = null, ocrIdle = null;
function tessDir() {
  const packed = path.join(process.resourcesPath || '', 'tessdata');
  return fs.existsSync(packed) ? packed : path.join(__dirname, 'resources', 'tessdata');
}
async function ocrRead(png) {
  try {
    if (!ocrWorker) {
      const { createWorker } = require('tesseract.js');
      ocrWorker = createWorker(['heb', 'eng'], 1, { langPath: tessDir(), gzip: false, cacheMethod: 'none' });
    }
    const w = await ocrWorker;
    clearTimeout(ocrIdle);
    ocrIdle = setTimeout(() => { const ww = ocrWorker; ocrWorker = null; ww && ww.then(x => x.terminate()).catch(() => {}); }, 120000);
    const buf = Buffer.from(String(png).replace(/^data:image\/\w+;base64,/, ''), 'base64');
    const r = await w.recognize(buf);
    return r.data.text || '';
  } catch (e) { return ''; }
}

/* ---------- AI navigation: a vision model looks at the TV picture and picks remote keys ---------- */
let localAi = null;
const local = () => (localAi = localAi || require('./localai').create(path.join(app.getPath('userData'), 'ai-local')));
app.on('before-quit', () => { if (localAi) localAi.stop(); });
function aiCfg() {
  const a = readJson('ai.json', null);
  if (a && a.provider === 'local') return local().installed() ? { provider: 'local', model: 'Qwen3-VL 4B' } : null;
  if (!a || !a.key) return null;
  try {
    const key = a.enc && safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(a.key, 'base64')) : a.key;
    return { provider: a.provider, model: a.model, key };
  } catch (_) { return null; }
}
function aiSetKey(provider, key, model) {
  if (!key) { try { fs.unlinkSync(dataFile('ai.json')); } catch (_) {} return true; }
  const enc = safeStorage.isEncryptionAvailable();
  writeJson('ai.json', { provider, model: model || '', enc, key: enc ? safeStorage.encryptString(key).toString('base64') : key });
  return true;
}
const AI_RULES = `You control an Android TV streamer with a remote. You see one photo of the TV screen.
Goal: GOAL
Reply with JSON only, for example: {"keys":["left","left","ok"],"done":false,"say":"נכנס ל-CatchUp"}.
Allowed keys: up, down, left, right, ok, back, home. At most 4 keys per reply.
Typing: when a search box or an on-screen keyboard is open and the goal says what to search for, do not press letters one by one - put the words in "text" (for example {"keys":[],"text":"הדרך של נועה","say":"מקליד בחיפוש"}); they are typed into the box at once. After that, move to the results with the arrows.
Set "done": true only when the focus is on the Play/Watch button (or the episode tile) of exactly the requested episode, so that pressing OK starts it. Do not press ok on that final step.
Only if a login, payment or PIN screen appears: set "stop" to true and leave keys empty.
A message inside the app like "not found, try again" is NOT a reason to stop: press back and try another way.
The UI may be in Hebrew (right-to-left: "right" usually moves to the previous item).
If you see the streamer's home screen, first open the TV provider's app (yes / STING+ / NEXT TV / HOT) with the arrows and ok.
Always press at least one key unless done or stop is true, or you give "text".`;
let aiLast = 0, aiGap = 0, geminiThink = true, aiRl = 0; // a paid key goes step after step; after the first "too many requests" (free tier) space the steps out
// "בדוק מפתח" (Elior 6.12): one tiny text request with the saved key - says at once whether it works and what's wrong
async function aiTest() {
  const a = aiCfg();
  if (!a) return { ok: false, error: 'אין מפתח שמור' };
  const t0 = Date.now();
  const why = (st, msg) => /credit|balance|billing|quota|exceeded/i.test(msg) ? 'אין קרדיט / חיוב בחשבון: ' + msg
    : st === 401 || st === 403 || /api.?key|auth|permission/i.test(msg) ? 'המפתח לא תקין או בוטל: ' + msg
    : st === 404 || /model/i.test(msg) ? 'המודל לא נמצא: ' + msg : msg || ('HTTP ' + st);
  try {
    if (a.provider === 'local') return local().installed() ? { ok: true, provider: 'local', ms: 0 } : { ok: false, provider: 'local', error: 'המנוע המובנה לא מותקן' };
    if (a.provider === 'claude') {
      const model = a.model || 'claude-haiku-5-5';
      const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': a.key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: 'Reply with the word OK only.' }] }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { ok: false, provider: 'claude', error: why(r.status, (j.error && j.error.message) || '') };
      return { ok: true, provider: 'claude', model: j.model || model, ms: Date.now() - t0 };
    }
    const model = a.model || 'gemini-flash-latest';
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': a.key },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with the word OK only.' }] }], generationConfig: { maxOutputTokens: 5 } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, provider: 'gemini', error: why(r.status, (j.error && j.error.message) || '') };
    return { ok: true, provider: 'gemini', model, ms: Date.now() - t0 };
  } catch (e) { return { ok: false, error: 'אין חיבור: ' + (e.message || e) }; }
}
async function aiStep(img, goal, history, retry = 0) {
  const a = aiCfg();
  if (!a) return { error: 'אין מפתח API - הוסף אותו בהגדרות' };
  // Gemini's free tier allows only a few requests a minute - space the steps out
  if (a.provider === 'gemini' || !a.provider) { const wait = aiLast + aiGap - Date.now(); if (wait > 0) await sleep(wait); }
  aiLast = Date.now();
  const prompt = AI_RULES.replace('GOAL', goal) + (history && history.length ? '\nKeys already pressed: ' + history.join(' ') : '');
  const b64 = String(img).replace(/^data:image\/\w+;base64,/, '');
  let text = '';
  try {
    if (a.provider === 'local') {
      text = await local().ask(String(img), prompt + '\nAnswer with the JSON object only.');
    } else if (a.provider === 'claude') {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': a.key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: a.model || 'claude-haiku-5-5', max_tokens: 300,
          messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } }, { type: 'text', text: prompt }] }] })
      });
      const j = await r.json();
      if (!r.ok) return { error: (j.error && j.error.message) || ('HTTP ' + r.status) };
      text = (j.content || []).map(c => c.text || '').join('');
    } else {
      const model = a.model || 'gemini-flash-latest';
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': a.key },
        body: JSON.stringify({ contents: [{ parts: [{ inline_data: { mime_type: 'image/jpeg', data: b64 } }, { text: prompt }] }],
          generationConfig: Object.assign({ responseMimeType: 'application/json', temperature: 0.1 }, geminiThink ? { thinkingConfig: { thinkingLevel: 'low' } } : {}) })
      });
      const j = await r.json();
      // the default thinking makes each step take ~30s; "low" is enough to pick arrow keys. A model that rejects it: retry without
      if (r.status === 400 && geminiThink && /think/i.test(JSON.stringify(j))) { geminiThink = false; return aiStep(img, goal, history, retry); }
      if (r.status === 429 && retry < 3) { aiGap = 6500; aiRl++; await sleep(20000); return aiStep(img, goal, history, retry + 1); }
      if (r.status === 429) return { error: 'Gemini מגביל את קצב הבקשות (429) - בדוק שהחיוב מחובר לפרויקט של המפתח: ' + ((j.error && j.error.message) || '').slice(0, 140) }; // free-tier limit: wait and retry
      if (!r.ok) return { error: (j.error && j.error.message) || ('HTTP ' + r.status) };
      text = (((j.candidates || [])[0] || {}).content || { parts: [] }).parts.map(p => p.text || '').join('');
    }
    const m = /\{[\s\S]*\}/.exec(text);
    let out = {};
    try { out = m ? JSON.parse(m[0]) : {}; } catch (_) {}
    // a small model can loop ("down","down",...) and get cut off - take the first keys it wrote
    if (!out.keys && /"keys"\s*:\s*\[/.test(text)) out = { keys: (text.split(/"keys"\s*:\s*\[/)[1].match(/"([a-z_]+)"/gi) || []).map(k => k.replace(/"/g, '')), say: '' };
    // small models write keys in many ways: "Right", "DPAD_RIGHT", "select", one "key" string...
    const SYN = { center: 'ok', select: 'ok', enter: 'ok', confirm: 'ok', dpad_center: 'ok', 'אישור': 'ok', return: 'back', 'חזור': 'back', 'ימינה': 'right', 'שמאלה': 'left', 'למעלה': 'up', 'למטה': 'down' };
    const raw = [].concat(out.keys || out.key || out.actions || out.action || []).flatMap(k => typeof k === 'string' ? k.split(/[\s,]+/) : [k && (k.key || k.name)]);
    const keys = raw.map(k => String(k || '').trim().toLowerCase().replace(/^keycode_/, '').replace(/^dpad_/, '')).map(k => SYN[k] || k).filter(k => /^(up|down|left|right|ok|back|home)$/.test(k)).slice(0, 4);
    const rl = aiRl; aiRl = 0;
    return { keys, text: typeof out.text === 'string' ? out.text.trim().slice(0, 80) : '', done: !!out.done, stop: !!out.stop, say: String(out.say || out.reason || ''), raw: String(text || '').slice(0, 160), rl };
  } catch (e) { return { error: String(e && e.message || e) }; }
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
