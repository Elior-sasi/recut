// self-test: the phone remote - web app served on the home network, token, state, commands
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path'), http = require('http');
process.env.RECUT_EPG_MOCK = '1';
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
  await js(`localStorage.setItem('recutBg', JSON.stringify({padB:0,padA:0,tray:false,login:false,wake:false,hotkey:false,tune:false,ads:false,remote:true})); location.reload()`).catch(() => {});
  await wait(3500);
  const out = {};
  const token = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'remote.json'), 'utf8')).token;
  const home = await req('GET', '/');
  out.page = home.status === 200 && /שלט לסטרימר/.test(home.body.toString());
  out.noToken = (await req('GET', '/api/state')).status;
  out.badToken = (await req('GET', '/api/state', 'x'.repeat(token.length))).status;
  const man = JSON.parse((await req('GET', '/manifest.webmanifest?t=' + token)).body);
  out.manifest = man.start_url === '/#t=' + token && man.display === 'standalone';
  out.manifestNoToken = JSON.parse((await req('GET', '/manifest.webmanifest')).body).start_url === '/';
  let st = JSON.parse((await req('GET', '/api/state', token)).body);
  out.state = st.ok === true && Array.isArray(st.items) && !!st.disk;
  const chs = JSON.parse((await req('GET', '/api/channels', token)).body).list;
  const now = new Date(), ymd = now.getFullYear() + '-' + (now.getMonth() + 1) + '-' + now.getDate();
  const day = JSON.parse((await req('GET', '/api/day?id=' + chs[0].id + '&ymd=' + ymd, token)).body).list;
  out.guide = chs.length === 2 && day.length > 5;
  const fut = day.find(p => p.start > Date.now() + 60e3), past = day.find(p => p.end < Date.now());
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
  // recording from the phone + the live picture
  out.recNow = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'recNow' })).body);
  await wait(4000);
  st = JSON.parse((await req('GET', '/api/state', token)).body);
  out.recState = st.rec && st.rec.length;
  await req('GET', '/api/frame', token); await wait(2500);
  const fr = await req('GET', '/api/frame', token);
  out.frame = fr.status === 200 && fr.type === 'image/jpeg' && fr.body.length > 500;
  out.stop = JSON.parse((await req('POST', '/api/cmd', token, { cmd: 'stop', args: {} })).body).ok;
  // the phone page itself renders (in a window, like Safari would)
  const w2 = new BrowserWindow({ width: 390, height: 844, show: false });
  await w2.loadURL('http://127.0.0.1:18090/#t=' + token);
  await wait(3500);
  out.phone = await w2.webContents.executeJavaScript(`document.getElementById('conn').textContent + ' | ' + document.querySelectorAll('#tiles .tile').length`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-home.png'), (await w2.webContents.capturePage()).toPNG());
  await w2.webContents.executeJavaScript(`document.getElementById('nGuide').click()`); await wait(1500);
  out.phoneGuide = await w2.webContents.executeJavaScript(`document.querySelectorAll('#gList .prog').length`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-guide.png'), (await w2.webContents.capturePage()).toPNG());
  await w2.webContents.executeJavaScript(`document.getElementById('nRemote').click()`); await wait(500);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'remote-pad.png'), (await w2.webContents.capturePage()).toPNG());
  console.log('REMOTE', JSON.stringify(out));
  console.log('ERRS', JSON.stringify(errs));
  const ok = out.page && out.noToken === 401 && out.badToken === 401 && out.manifest && out.manifestNoToken && out.state && out.guide &&
    out.record.ok && out.catch.ok && out.cancel && out.afterCancel === 0 && out.recNow.ok && out.recState >= 1 && out.frame && out.stop &&
    /מחובר/.test(out.phone) && out.phoneGuide > 5 && !errs.length;
  console.log(ok ? 'REMOTETEST OK' : 'REMOTETEST FAILED');
  app.exit(ok ? 0 : 1);
}, 300));
