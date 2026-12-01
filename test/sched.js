// self-test: guide + a scheduled recording from a (fake) HDMI device, end to end
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
process.env.RECUT_EPG_MOCK = '1';
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
require('../main.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
app.whenReady().then(() => setTimeout(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  const errs = [];
  win.webContents.on('console-message', e => { if (process.env.DBG) console.log('PAGE', e.level, e.message); if (e.level === 'error') errs.push(e.message); });
  await wait(2500);
  const js = c => win.webContents.executeJavaScript(c, true);
  await js(`localStorage.removeItem('recutSched'); localStorage.setItem('recutGuideView', JSON.stringify('list')); location.reload()`).catch(() => {});
  await wait(3000);
  const out = {};
  // guide renders
  await js(`document.getElementById('tvBtn').click()`);
  await wait(1500);
  out.guideRows = await js(`document.querySelectorAll('#tvList .prog').length`);
  out.channels = await js(`document.getElementById('tvCh').options.length`);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'guide.png'), (await win.webContents.capturePage()).toPNG());
  // series rule adds future airings
  await js(`[...document.querySelectorAll('#tvList .prog')].find(r=>!r.classList.contains('past') && r.querySelector('.pn').textContent.startsWith('הסדרה שלי')).querySelectorAll('.pa .btn')[1].click()`);
  await wait(800);
  out.seriesItems = await js(`JSON.parse(localStorage.getItem('recutSched')).items.filter(i=>i.ruleId).length`);
  // catch-up: one past airing straight away, two more by marking them
  const catch0 = await js(`(JSON.parse(localStorage.getItem('recutSched')||'{"items":[]}').items||[]).filter(i=>i.type==='catchup'&&i.status==='pending').length`);
  await js(`[...document.querySelectorAll('#tvList .prog.past')][0].querySelector('.pa .btn.primary').click()`);
  await wait(300);
  await js(`[...document.querySelectorAll('#tvList .prog.past')].slice(1,3).forEach(r=>{const c=r.querySelector('.catchk input'); c.checked=true; c.dispatchEvent(new Event('change'));})`);
  out.catchBar = await js(`!document.getElementById('tvCatchBar').hidden && document.getElementById('tvCatchN').textContent`);
  await js(`document.getElementById('tvCatchGo').click()`);
  await wait(300);
  out.catchItems = await js(`JSON.parse(localStorage.getItem('recutSched')).items.filter(i=>i.type==='catchup'&&i.status==='pending').length - ${catch0}`);
  out.catchTags = await js(`[...document.querySelectorAll('#tvList .prog.past .tag')].filter(t=>t.textContent.includes('קאצ')).length`);
  // all channels on one time line, details panel
  await js(`document.getElementById('gvGrid').click()`); await wait(1500);
  out.grid = await js(`document.querySelectorAll('#gGrid .gp').length`);
  await js(`document.querySelector('#gGrid .gp:not(.past)').click()`); await wait(300);
  out.detail = await js(`!document.getElementById('gDetail').hidden && document.querySelector('#gDetail h4').textContent`);
  if (process.env.SHOT) require('fs').writeFileSync(require('path').join(__dirname, 'grid.png'), (await win.webContents.capturePage()).toPNG());
  await js(`document.getElementById('gvList').click()`); await wait(800);
  await js(`document.getElementById('tabSched').click()`);
  await wait(500);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'sched.png'), (await win.webContents.capturePage()).toPNG());
  await js(`document.getElementById('tabSet').click()`);
  await wait(300);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'settings.png'), (await win.webContents.capturePage()).toPNG());
  await js(`document.getElementById('tvDlg').close()`);
  // a manual recording that starts in a few seconds, on the fake capture device
  await js(`(async()=>{
    const d=(await navigator.mediaDevices.enumerateDevices()).find(x=>x.kind==='videoinput');
    localStorage.setItem('recutLastHdmi', JSON.stringify({devId:d.deviceId, devLabel:d.label, choice:'__none', w:640, h:480, fps:30}));
    localStorage.setItem('recutBg', JSON.stringify({padB:0,padA:0,tray:false,login:false,wake:false,hotkey:false,tune:false,ads:true}));
    const s=JSON.parse(localStorage.getItem('recutSched'));
    s.rules=[]; s.items=[{id:'t1',title:'בדיקה מתוזמנת',ch:'ידני',chId:'manual',start:Date.now()+3000,end:Date.now()+70000,status:'pending'}];
    localStorage.setItem('recutSched', JSON.stringify(s));
    location.reload();
  })()`).catch(() => {});
  await wait(3000);
  let st = '';
  for (let i = 0; i < 70; i++) {
    await wait(2000);
    st = await win.webContents.executeJavaScript(`(JSON.parse(localStorage.getItem('recutSched')).items.find(i=>i.id==='t1')||{}).status`).catch(() => '');
    if (st === 'done' || st === 'failed' || st === 'missed') break;
  }
  out.scheduled = st;
  await wait(6000); // ad scan
  out.clipCards = await js(`document.querySelectorAll('.card .adscan').length`);
  out.status = await js(`[...document.querySelectorAll('.card')].map(c=>c.querySelector('.st, .status, .msg')).filter(Boolean).map(x=>x.textContent).join(' | ')`).catch(() => '');
  // the same thing isn't recorded twice: the airing that was just recorded, and another airing of the same episode
  out.dup = await js(`(() => {
    const t1 = JSON.parse(localStorage.getItem('recutSched')).items.find(i => i.id === 't1');
    const a = window.__recutDupOf({ title: t1.title, chId: 'manual', start: t1.start });
    const b = window.__recutDupOf({ title: t1.title, chId: 'other', start: t1.start + 864e5 });
    return (/כבר הוקלט/.test(a) ? 'same' : 'no:' + a) + '|' + (b ? 'dup:' + b : 'free');
  })()`).catch(e => 'ERR ' + e.message);
  if (process.env.SHOT) fs.writeFileSync(path.join(__dirname, 'after.png'), (await win.webContents.capturePage()).toPNG());
  console.log('SCHED', JSON.stringify(out));
  console.log('ERRS', JSON.stringify(errs));
  const ok = out.guideRows > 5 && out.channels === 2 && out.seriesItems >= 1 && out.scheduled === 'done' && out.clipCards >= 1 && out.catchItems === 3 && out.catchTags === 3 && /2/.test(out.catchBar) && out.grid > 5 && !!out.detail && out.dup === 'same|free' && !errs.length;
  console.log(ok ? 'SCHEDTEST OK' : 'SCHEDTEST FAILED');
  app.exit(ok ? 0 : 1);
}, 300));
