// self-test: the phone remote - web app served on the home network, token, state, commands
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path'), http = require('http');
process.env.RECUT_EPG_MOCK = '1';
const os = require('os');
const DRV = fs.mkdtempSync(path.join(os.tmpdir(), 'recut-drive-'));
process.env.RECUT_DRIVE_MOCK = DRV;
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
require('../main.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
const req = (method, p, token, body) => new Promise((res, rej) => {
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  const r = http.request({ host: '127.0.0.1', port: 18090, path: p, method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { 'x-recut-token': token } : {}, data ? { 'Content-Length': data.length } : {}) }, rs => {
    const ch = []; rs.on('data', c => ch.push(c)); rs.on('end', () => res({ status: rs.statusCode, type: rs.headers['content-type'] || '', body: Buffer.concat(ch) }));
  });
  r.on('error', rej); if (data) r.write(data); r.end();
});
app.whenReady().then(() => setTimeout(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  const errs = [];
  win.webContents.on('console-message', e => { if (e.level === 'error') errs.push(e.message); });
  await wait(2000);
  const js = c => win.webContents.executeJavaScript(c, true);
  await js(`(async()=>{const d=(await navigator.mediaDevices.enumerateDevices()).find(x=>x.kind==='videoinput');
    localStorage.setItem('recutLastHdmi', JSON.stringify({devId:d.deviceId, devLabel:d.label, choice:'__none', w:640, h:480, fps:30}));})()`);
  await js(`localStorage.removeItem('recutSched'); localStorage.removeItem('recutRaws');`);
  await js(`localStorage.setItem('recutBg', JSON.stringify({padB:0,padA:0,tray:false,login:false,wake:false,hotkey:false,tune:false,ads:false,remote:true})); location.reload()`).catch(() => {});
  await wait(3500);
  const out = {};
  const token = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'remote.json'), 'utf8')).token;
  const home = await req('GET', '/');
  out.page = home.status === 200 && /שלט לסטרימר/.test(home.body.toString());
  out.noToken = (await req('GET', '/api/state')).status;
  out.badToken = (await req('GET', '/api/state', 'x'.repeat(token.length))).status;
  const man = JSON.parse((await req('GET', '/manifest.webmanifest?t=' + token)).body);
  out.manifest = man.start_url === '/?t=' + token + '#t=' + token && man.display === 'standalone';
  out.manifestNoToken = JSON.parse((await req('GET', '/manifest.webmanifest')).body).start_url === '/';
  let st = JSON.parse((await req('GET', '/api/state', token)).body);
  out.state = st.ok === true && Array.isArray(st.items) && !!st.disk;
  const chs = JSON.parse((await req('GET', '/api/channels', token)).body).list;
  const now = new Date(), ymd = now.getFullYear() + '-' + (now.getMonth() + 1) + '-' + now.getDate();
  const day = JSON.parse((await req('GET', '/api/day?id=' + chs[0].id + '&ymd=' + ymd, token)).body).list;
  out.guide = chs.length === 2 && day.length > 5;
  let fut = day.find(p => p.start > Date.now() + 60e3), past = day.find(p => p.end < Date.now());
  if (!fut) { // late in the day: take tomorrow's first programme
    const tm = new Date(Date.now() + 864e5), ymd2 = tm.getFullYear() + '-' + (tm.getMonth() + 1) + '-' + tm.getDate();
    fut = JSON.parse((await req('GET', '/api/day?id=' + chs[0].id + '&ymd=' + ymd2, token)).body).list.find(p => p.start > Date.now() + 60e3);
  }
  const ch = { id: chs[0].id, name: chs[0].name, num: chs[0].num };
  out.record = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'record', args: { ch, p: fut } })).body);
  out.catch = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'catch', args: { ch, p: past } })).body);
  await wait(3000);
  st = JSON.parse((await req('GET', '/api/state', token)).body);
  const recIt = st.items.find(i => i.type === 'tv' && i.title === fut.title && i.start === fut.start);
  out.items = st.items.length;
  out.cancel = recIt ? JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'cancel', args: { id: recIt.id } })).body).ok : false;
  await wait(300);
  out.afterCancel = await js(`JSON.parse(localStorage.getItem('recutSched')).items.filter(i=>i.status==='pending'&&i.type!=='catchup').length`);
  // which channel is on (Elior 8.12): the user's pick → the guide's programme; the logo learnt / matched on synthetic frames
  out.setCh = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'setCh', args: { num: String(ch.num) } })).body).ok;
  await wait(1500);
  st = JSON.parse((await req('GET', '/api/state', token)).body);
  out.chState = st.ch && st.ch.known && String(st.ch.num) === String(ch.num) && st.ch.by === 'manual' && !!(st.ch.now && st.ch.now.title) && st.chList.length > 0;
  out.logo = await js(`(() => {
    const L = window.__recutLogo, W = 1280, H = 720;
    const frame = (seed, txt, x, y) => { const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d');
      let r = seed * 9301 + 49297; const rnd = () => (r = (r * 9301 + 49297) % 233280) / 233280;
      for (let i = 0; i < 120; i++) { g.fillStyle = 'hsl(' + Math.floor(rnd() * 360) + ',60%,' + Math.floor(20 + rnd() * 50) + '%)'; g.fillRect(rnd() * W, rnd() * H, 40 + rnd() * 300, 40 + rnd() * 200); }
      if (txt) { g.fillStyle = '#fff'; g.font = 'bold 64px sans-serif'; g.fillText(txt, x, y); g.strokeStyle = '#fff'; g.lineWidth = 4; g.strokeRect(x - 10, y - 62, 110, 76); }
      return L.sample(c, W, H); };
    const a = L.learn([1, 2, 3, 4, 5].map(i => frame(i, '13', 1090, 80))), b = L.learn([6, 7, 8, 9, 10].map(i => frame(i, '12', 60, 80)));
    const logos = { 13: a, 12: b };
    const m1 = L.match(frame(21, '13', 1090, 80), logos), m2 = L.match(frame(22, '12', 60, 80), logos), m3 = L.match(frame(23, '', 0, 0), logos);
    return [a && a.k, b && b.k, m1.num, m2.num, m3.num].join(',') + '|' + [m1.v, m2.v, m3.v].map(v => v.toFixed(2)).join(',');
  })()`);
  // channel logos have their own key (9.12: they sat in 'recutLogos' beside the programmes' logos) - moved out once
  out.logoMove = await js(`(() => { const sv = localStorage.getItem('recutLogos'), sc = localStorage.getItem('recutChLogos');
    localStorage.setItem('recutLogos', JSON.stringify({ 3: { k: 'tr', t: [1, 2] }, 'בורוטו': { name: 'בורוטו', mask: [1], at: 1 } })); localStorage.removeItem('recutChLogos');
    const n = window.__recutChLogoMove(), a = Object.keys(JSON.parse(localStorage.getItem('recutLogos'))).join(), b = Object.keys(JSON.parse(localStorage.getItem('recutChLogos'))).join();
    if (sv == null) localStorage.removeItem('recutLogos'); else localStorage.setItem('recutLogos', sv); if (sc == null) localStorage.removeItem('recutChLogos'); else localStorage.setItem('recutChLogos', sc);
    return n + '|' + a + '|' + b; })()`);
  // the TV app on a menu / page is not a channel (8.12: STING+'s home menu was taken for a channel by a logo)
  out.onPage = await js(`(async () => { const a0 = window.__recutAdbOn, s0 = window.__recutUiSim; window.__recutAdbOn = true;
    window.__recutUiSim = { ui: () => ({ ok: true, nodes: [{ id: 'widget_main_hub_menu_item_text', text: 'ראשי', bounds: '[0,0][10,10]' }] }) };
    const a = await window.__recutTvOnPage();
    window.__recutUiSim = { ui: () => ({ ok: true, nodes: [{ id: 'player_view', text: '', bounds: '[0,0][10,10]' }] }) };
    const b = await window.__recutTvOnPage();
    window.__recutAdbOn = a0; window.__recutUiSim = s0; return a + "|" + b; })().catch(e => "ERR " + e.message)`);
  // recording from the phone + the live picture
  out.recNow = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'recNow' })).body);
  await wait(4000);
  st = JSON.parse((await req('GET', '/api/state', token)).body);
  out.recState = st.rec && st.rec.length;
  await req('GET', '/api/frame', token); await wait(2500);
  const fr = await req('GET', '/api/frame', token);
  out.frame = fr.status === 200 && fr.type === 'image/jpeg' && fr.body.length > 500;
  // each recording has its own picture (Elior 7.12: two recordings showed the same one)
  const lbl = st.rec && st.rec[0] && st.rec[0].label;
  const fl = lbl ? await req('GET', '/api/frame?label=' + encodeURIComponent(lbl), token) : null;
  out.frameOwn = !!fl && fl.status === 200 && fl.type === 'image/jpeg' && fl.body.length > 500;
  out.frameNone = (await req('GET', '/api/frame?label=nope', token)).status === 204;
  out.oneDate = await js(`(() => { const u = window.__recutTest.uniqueName; return u('בדיקה') === 'בדיקה'; })()`);
  // taken names: automatic saves add " (2)"; a manual save asks - replace / keep both / cancel
  out.overwrite = await js(`(async () => {
    const T = window.__recutTest, dir = await navigator.storage.getDirectory(), prev = T.setOutDir(dir);
    for await (const k of dir.keys()) await dir.removeEntry(k, { recursive: true });
    const b = t => new Blob([t]);
    await T.saveOut(b('a'), 'x.mp4', true); await T.saveOut(b('b'), 'x.mp4', true);
    const auto = T.lastSaved();
    const click = id => setTimeout(() => document.getElementById(id).click(), 150);
    click('ovReplace'); await T.saveOut(b('c'), 'x.mp4', true, true); const rep = T.lastSaved(), repTxt = await (await (await dir.getFileHandle('x.mp4')).getFile()).text();
    click('ovKeep'); await T.saveOut(b('d'), 'x.mp4', true, true); const keep = T.lastSaved();
    click('ovCancel'); const can = await T.saveOut(b('e'), 'x.mp4', true, true);
    T.setOutDir(prev);
    return [auto, rep, repTxt, keep, can].join('|');
  })()`);
  // the series card names a recording only when that series is on the air (or the guide doesn't know)
  out.autoName = await js(`(async () => {
    const T = window.__recutTest, oS = window.__recutSeries, oN = window.__recutNowAiring;
    let n = 0; window.__recutSeries = () => ({ id: 1, title: 'הדרך של נועה', season: 1, ep: 2, eps: {} });
    const r = [];
    window.__recutNowAiring = async () => ({ title: 'חדשות הערב' }); r.push(await T.autoRecName());
    window.__recutNowAiring = async () => null; r.push(/הדרך של נועה|פרק|clip/.test(await T.autoRecName()) ? 'series' : 'x');
    window.__recutSeries = oS; window.__recutNowAiring = oN;
    return r.join('|');
  })()`);
  out.busyFn = await js(`typeof window.__recutBusy() === 'boolean' && document.querySelectorAll('[data-clip]').length >= 0`);
  out.libSave = await js(`(async () => {
    const T = window.__recutTest; let prev;
    try {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('lib-test', { create: true }); prev = T.setOutDir(dir);
      for await (const k of dir.keys()) await dir.removeEntry(k, { recursive: true });
      await T.saveOut(new Blob(['x']), 'ברוטו - עונה 1 פרק 3 - שיעור.mp4', true);
      const f = await (await (await dir.getDirectoryHandle('ברוטו')).getDirectoryHandle('עונה 1')).getFileHandle('פרק 3 - שיעור.mp4'); // short name inside the season folder
      const p = window.__recutParseEpName('ברוטו - S01E04.mp4');
      return !!f && (await window.__recutHaveEp('ברוטו', 1, 3)) && !(await window.__recutHaveEp('ברוטו', 1, 9)) && p.E === 4 && p.S === 1;
    } catch (e) { return 'ERR ' + e.message; } finally { T.setOutDir(prev); }
  })()`);
  out.driveFolders = await js(`(async () => { const m = await window.recut.drive.mkdir('סדרות/ברוטו'); const a = await window.recut.drive.folders(''); const b = await window.recut.drive.folders('סדרות'); return m.ok && a.ok && a.list.includes('סדרות') && b.list.join() === 'ברוטו'; })()`);
  const pin = await js(`window.recut.remote.pin()`);
  out.pairBad = JSON.parse((await req('POST', '/api/pair', '', { pin: '000000' })).body).ok === false;
  const pin2 = await js(`window.recut.remote.pin()`);
  out.pairOk = JSON.parse((await req('POST', '/api/pair', '', { pin: pin2 })).body).token === token;
  out.vodNoName = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'vodStart', args: { name: '', eps: '1-3' } })).body).ok === false;
  out.uiTypeNoAdb = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'uiType', args: { text: 'ברוטו' } })).body).ok === false;
  out.phoneVodCard = await js(`true`);
  out.quickResume = await (async () => { const r = await req('GET', '/api/quick/resume?t=' + token); return r.status === 200 && /אין סדרה מושהית/.test(String(r.body)); })();
  out.quickPause = await (async () => { const r = await req('GET', '/api/quick/pause?t=' + token); return r.status === 200 && /אין הקלטת סדרה/.test(String(r.body)); })();
  out.quickBad = (await req('GET', '/api/quick/stop?t=nope')).status;
  out.quickStop = await (async () => { const r = await req('GET', '/api/quick/stop?t=' + token); return r.status === 200 && /עצר|לעצור/.test(r.body); })();
  await req('GET', '/api/quick/rec?t=' + token); await wait(800);
  out.stop = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'stop', args: {} })).body).ok;
  await wait(1500);
  // parts left behind by a cut-off recording are joined into one file
  out.recover = await js(`(async () => {
    const T = window.__recutTest; let prev; try { const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('rec-test', { create: true }); prev = T.setOutDir(dir);
    for await (const k of dir.keys()) await dir.removeEntry(k, { recursive: true });
    for (const [n, t] of [['ep.part1.mp4', 'AAA'], ['ep.part2.mp4', 'BBB']]) { const w = await (await dir.getFileHandle(n, { create: true })).createWritable(); await w.write(t); await w.close(); }
    await T.recoverParts();
    const names = []; for await (const k of dir.keys()) names.push(k);
    const txt = await (await (await dir.getFileHandle('ep.mp4')).getFile()).text();
    return names.sort().join(',') + '|' + txt;
  } catch (e) { return 'ERR ' + (e && e.message || e); } finally { T.setOutDir(prev); } })()`);
  // library + playing a file on the phone (with byte ranges, like Safari asks)
  const vidPath = path.join(DRV, 'פרק בדיקה.mp4'); fs.writeFileSync(vidPath, Buffer.alloc(200000, 7));
  await js(`window.__recutTest.fakeLib = [{ name: 'פרק בדיקה.mp4', path: ${JSON.stringify(vidPath)}, size: 200000, mtime: Date.now(), raw: false }]`);
  const lib = JSON.parse((await req('GET', '/api/library', token)).body);
  out.library = lib.ok && lib.files.length === 1 && !('path' in lib.files[0]);
  const vr = await new Promise(res => http.get({ host: '127.0.0.1', port: 18090, path: '/api/video?id=' + lib.files[0].id + '&t=' + token, headers: { Range: 'bytes=100-199' } }, rs => { const ch = []; rs.on('data', c => ch.push(c)); rs.on('end', () => res({ status: rs.statusCode, len: Buffer.concat(ch).length, range: rs.headers['content-range'] })); }));
  out.video = vr.status === 206 && vr.len === 100 && vr.range === 'bytes 100-199/200000';
  out.videoNoToken = (await req('GET', '/api/video?id=' + lib.files[0].id)).status;
  out.videoBadId = (await req('GET', '/api/video?id=nope&t=' + token)).status;
  // Google Drive (mock: "uploading" copies into a folder)
  await js(`window.recut.drive.enqueue(${JSON.stringify(vidPath)}, 'Recut')`);
  await wait(2500);
  out.drive = fs.existsSync(path.join(DRV, 'Recut', 'פרק בדיקה.mp4'));
  out.driveState = JSON.parse((await req('GET', '/api/library', token)).body).files[0].drive;
  // watch for a programme in every channel
  out.watchAdd = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'watchAdd', args: { q: 'הסדרה שלי', act: 'notify' } })).body).ok;
  await wait(6000);
  st = JSON.parse((await req('GET', '/api/state', token)).body);
  out.watchHits = st.watch && st.watch[0] && st.watch[0].hits.length;
  out.catchName = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'catchName', args: { title: 'הכוכב הבא', ch: 'קשת 12', which: 'האחרון', len: 90 } })).body).ok;
  // raw recordings registry (disk clean-up)
  out.raws = await js(`window.__recutRawDone('גולמי.mp4', 5e9); window.__recutUsed('גולמי.mp4'); JSON.parse(localStorage.getItem('recutRaws')).filter(r=>r.used).length`);
  // the phone page itself renders (in a window, like Safari would)
  const w2 = new BrowserWindow({ width: 390, height: 844, show: false });
  await w2.loadURL('http://127.0.0.1:18090/#t=' + token);
  await wait(3500);
  out.phone = await w2.webContents.executeJavaScript(`document.getElementById('conn').textContent + ' | ' + document.querySelectorAll('#tiles .tile').length`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-home.png'), (await w2.webContents.capturePage()).toPNG());
  await w2.webContents.executeJavaScript(`document.getElementById('nGuide').click()`); await wait(1500);
  out.phoneCards = await w2.webContents.executeJavaScript(`document.querySelectorAll('#gCards .gc').length + ':' + document.querySelectorAll('#gCards .gc .rec').length + ':' + document.getElementById('gList').hidden + ':' + document.getElementById('gCards').hidden + ':' + document.getElementById('pGuide').hidden + ':' + scrollY`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-cards.png'), (await w2.webContents.capturePage()).toPNG());
  await w2.webContents.executeJavaScript(`document.querySelector('.chips [data-gm=ch]').click()`); await wait(1500);
  out.phoneGuide = await w2.webContents.executeJavaScript(`document.querySelectorAll('#gList .prog').length`);
  // Elior 8.12: a programme is one short row (buttons beside it), the chips stay inside the screen, the tools left the guide
  out.phoneUx = await w2.webContents.executeJavaScript(`(() => { const r = [...document.querySelectorAll('#gList .prog')].map(x => x.getBoundingClientRect().height); const ch = [...document.querySelectorAll('.chips button')].every(b => { const q = b.getBoundingClientRect(); return q.left >= 0 && q.right <= innerWidth; });
    return Math.max(...r) + '|' + ch + '|' + !!document.querySelector('#pSer #vdCard') + '|' + !document.querySelector('#pGuide #vdCard'); })()`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-guide.png'), (await w2.webContents.capturePage()).toPNG());
  if (process.env.SHOT) { // big text (iPhone "larger text"): nothing may overlap
    await w2.webContents.executeJavaScript(`document.documentElement.style.fontSize = '170%'`); await wait(400);
    fs.writeFileSync(path.join(__dirname, 'remote-guide-big.png'), (await w2.webContents.capturePage()).toPNG());
    await w2.webContents.executeJavaScript(`document.documentElement.style.fontSize = ''`);
  }
  // library on the phone: grouped by series/season, missing episodes, a still from each file
  { const FFX = process.platform === 'win32' ? path.join(__dirname, '..', 'resources', 'ffmpeg', 'ffmpeg.exe') : 'ffmpeg';
    const mk = n => { const f = path.join(DRV, n); require('child_process').execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=10:d=4', '-c:v', 'libx264', f]); return f; };
    const a = mk('ep1.mp4'), b = mk('ep4.mp4');
    await js(`window.__recutTest.fakeLib = [{ name: 'בורוטו/עונה 1/בורוטו - עונה 1 פרק 1.mp4', path: ${JSON.stringify(a)}, size: 1, mtime: Date.now() }, { name: 'בורוטו/עונה 1/פרק 4 - מילים.mp4', path: ${JSON.stringify(b)}, size: 1, mtime: Date.now() }, { name: 'אחר.mp4', path: ${JSON.stringify(vidPath)}, size: 1, mtime: Date.now() }]`);
    await w2.webContents.executeJavaScript(`document.getElementById('nLib') && document.getElementById('nLib').click()`); await wait(400);
    await w2.webContents.executeJavaScript(`loadLib()`); await wait(3000);
    out.phoneLibG = await w2.webContents.executeJavaScript(`[...document.querySelectorAll('#libList .lgrp')].map(x => x.textContent).join(' / ') + ' | ' + [...document.querySelectorAll('#libList .lthumb')].filter(i => i.naturalWidth > 0).length`);
  }
  // settings and series tabs mirror the computer's controls: flip "סיכום בוקר" from the phone
  await w2.webContents.executeJavaScript(`document.getElementById('nSet').click()`); await wait(2500);
  out.phoneSet = await w2.webContents.executeJavaScript(`(async () => {
    const lab = [...document.querySelectorAll('#setMr label.ck')].find(l => /סיכום בוקר/.test(l.textContent)); if (!lab) return 'no row ' + document.querySelectorAll('#setMr label').length;
    const c = lab.querySelector('input'), want = !c.checked; c.checked = want; c.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 2000)); return want + ':' + document.querySelectorAll('#setMr h3, #setMr summary').length;
  })()`);
  out.phoneSetPc = await js(`document.getElementById('sMorning').checked`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-set.png'), (await w2.webContents.capturePage()).toPNG());
  await w2.webContents.executeJavaScript(`document.getElementById('nSer').click()`); await wait(2500);
  out.phoneSer = await w2.webContents.executeJavaScript(`[...document.querySelectorAll('#serMr h2,#serMr h3,#serMr summary,#serMr .lbl')].map(h => h.textContent).join('|')`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-ser.png'), (await w2.webContents.capturePage()).toPNG());
  // the VOD card's episode list (Elior 9.12: the service tag beside the name squeezed it to a word per line; big text ran off the screen)
  out.vdLayout = await w2.webContents.executeJavaScript(`(async () => {
    const real = window.fetch, J = o => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
    const eps = [1, 2, 3].map(e => ({ e, name: 'סון גוהאן נגד הענק הירוק במלחמה ארוכה', runtime: 22 }));
    window.fetch = async (u, o) => { if (String(u).includes('/api/cmd')) { const c = JSON.parse(o.body).cmd;
      if (c === 'vpTitle') return J({ ok: true, runtime: 22, seasons: [{ n: 1 }] }); if (c === 'vpSeason') return J({ ok: true, eps }); if (c === 'webAvail') return J({ ok: true, known: true, eps: [[1, 22]] }); if (c === 'svcOf') return J({ ok: true, v: '' }); }
      return real(u, o); };
    const res = [];
    for (const fs of ['', '150%']) {
      document.documentElement.style.fontSize = fs;
      await vdOpen({ title: 'דרגון בול Z קאי', key: 'tv:1', tmdb: 1, media: 'tv', year: 2009, poster: '' }); await new Promise(r => setTimeout(r, 600));
      const lab = document.querySelector('#vdEps li label'), lh = parseFloat(getComputedStyle(lab).lineHeight) || 20;
      const W = innerWidth, off = [...document.querySelectorAll('#vdCard *')].filter(e => { const q = e.getBoundingClientRect(); return q.width && (q.left < -1 || q.right > W + 1); }).length;
      res.push(Math.round(lab.getBoundingClientRect().height / lh) + ':' + off);
    }
    document.documentElement.style.fontSize = ''; window.fetch = real; return res.join('|'); })()`);
  await w2.webContents.executeJavaScript(`document.getElementById('nLib').click()`); await wait(1500);
  out.phoneLib = await w2.webContents.executeJavaScript(`document.querySelectorAll('#libList li').length`);
  // phone text size (9.12): 0.8 makes the root smaller than "כמו באייפון", the chip says so, 1 removes the inline size again
  out.phoneFs = await w2.webContents.executeJavaScript(`(() => { const r = document.documentElement, base = parseFloat(getComputedStyle(r).fontSize); const c = document.querySelector('#fsChips [data-fs="0.8"]'); if (!c) return 'no chips'; c.click(); const small = parseFloat(getComputedStyle(r).fontSize); const pressed = c.getAttribute('aria-pressed'); document.querySelector('#fsChips [data-fs="1"]').click(); const back = parseFloat(getComputedStyle(r).fontSize); return (small < base - 1) + ':' + pressed + ':' + (Math.abs(back - base) < 0.5) + ':' + (r.style.fontSize === ''); })()`);
  out.phoneLibRow = await w2.webContents.executeJavaScript(`(async () => { const m = document.querySelector('#libList .lmore'); if (!m) return 'no ⋯'; m.click(); await new Promise(r => setTimeout(r, 200)); const d = document.getElementById('libSheet'); const t = d.open + ':' + d.querySelectorAll('button').length; d.close(); return t + ':' + document.querySelectorAll('#libList .lplay').length; })()`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-lib.png'), (await w2.webContents.capturePage()).toPNG());
  // a paused VOD series shows on the phone's home tab with "המשך סדרה"
  await js(`localStorage.setItem('recutVodPaused', JSON.stringify({ P: { name: 'סדרת בדיקה', S: 1, eps: [3, 4], L: 2700, ai: false }, at: Date.now() }))`);
  out.vodPauseNoRun = (await req('POST', '/api/cmd', token, { cmd: 'vodPause', args: { when: 'now' } })).body;
  await wait(3500);
  await w2.webContents.executeJavaScript(`document.getElementById('nHome').click()`);
  for (let i = 0; i < 20 && !out.phonePaused; i++) { await wait(500); out.phonePaused = await w2.webContents.executeJavaScript(`/סדרה מושהית/.test(document.getElementById('recBox').textContent) && /3-4/.test(document.getElementById('recBox').textContent)`); }
  await js(`localStorage.removeItem('recutVodPaused')`);
  await w2.webContents.executeJavaScript(`document.getElementById('nRemote').click()`); await wait(2500);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-pad.png'), (await w2.webContents.capturePage()).toPNG());
  // the live picture on the remote tab: either frames arrive or it says why not, and full screen toggles
  out.tvPic = await w2.webContents.executeJavaScript(`(!document.getElementById('tvImg').hidden) || /כרטיס|טוען/.test(document.getElementById('tvEmptyTxt').textContent)`);
  await wait(5000);
  out.rtc = await w2.webContents.executeJavaScript(`(() => { const v = document.getElementById('tvVid'); return !v.hidden && v.videoWidth > 0 ? v.videoWidth + 'x' + v.videoHeight : 'none:' + rtcState; })()`);
  out.fastFrame = [200, 204].includes((await req('GET', '/api/frame?fast=1', token)).status);
  out.fs = await w2.webContents.executeJavaScript(`document.getElementById('tvFs').click(); const a = document.body.classList.contains('fs') && getComputedStyle(document.getElementById('tvPic')).position === 'fixed'; document.getElementById('tvFsExit').click(); a && !document.body.classList.contains('fs')`);
  if (process.env.SHOT) { await w2.webContents.executeJavaScript(`document.getElementById('tvFs').click()`); await wait(300); fs.writeFileSync(path.join(__dirname, 'remote-fs.png'), (await w2.webContents.capturePage()).toPNG()); await w2.webContents.executeJavaScript(`document.getElementById('tvFsExit').click()`); }
  console.log('REMOTE', JSON.stringify(out));
  console.log('ERRS', JSON.stringify(errs));
  const ok = out.phoneFs === 'true:true:true:true' && /^\d+(\.\d+)?\|true\|true\|true$/.test(out.phoneUx || '') && +String(out.phoneUx).split('|')[0] < 100 && /^true:[34]:[1-9]/.test(out.phoneLibRow || '') && /בורוטו · עונה 1.*פרקים: 1, 4.*חסרים: 2-3.*קבצים אחרים \| 2$/.test(out.phoneLibG || '') && /^(true|false):[1-9]/.test(out.phoneSet) && String(out.phoneSetPc) === out.phoneSet.split(":")[0] && /סדרות במעקב/.test(out.phoneSer) && out.page && out.noToken === 401 && out.badToken === 401 && out.manifest && out.manifestNoToken && out.state && out.guide &&
    out.record.ok && out.catch.ok && out.cancel && out.afterCancel === 0 && out.onPage === 'true|false' && out.recNow.ok && /מקליט את/.test(out.recNow.msg || '') && out.setCh && out.chState && /^tr,tl,13,12,\|/.test(out.logo || '') && out.logoMove === '1|בורוטו|3' && /^[12]:0\|[1-3]:0$/.test(out.vdLayout || '') && out.recState >= 1 && out.frame && out.frameOwn && out.frameNone && out.stop &&
    /מחובר/.test(out.phone) && out.phoneGuide > 5 && out.library && out.video && out.videoNoToken === 401 && out.videoBadId === 404 &&
    out.drive && out.driveState === 'done' && out.watchAdd && out.watchHits > 0 && out.raws === 1 && out.catchName && out.phoneLib === 5 && out.tvPic && out.fastFrame && out.fs && /^\d+x\d+$/.test(out.rtc) && out.quickBad === 401 && out.quickStop && out.quickResume && out.quickPause && out.vodNoName && out.uiTypeNoAdb && out.pairBad && out.pairOk && out.driveFolders && out.libSave === true && out.recover === 'ep.mp4|AAABBB' && out.busyFn && out.autoName === 'חדשות הערב|series' && out.oneDate && out.phonePaused && /אין הקלטת סדרה/.test(out.vodPauseNoRun) && out.overwrite === 'x (2).mp4|x.mp4|c|x (3).mp4|cancel' && !errs.length;
  console.log(ok ? 'REMOTETEST OK' : 'REMOTETEST FAILED');
  app.exit(ok ? 0 : 1);
}, 300));
