// Test 3 (Elior 6.12): FREE TV drawn offscreen (no window at all) - at 1920x1080 real pixels, and recorded WITH its sound the
// way Recut records a window (getDisplayMedia on that page's frame: picture + its own audio). 20s → Downloads/recut-osr-test.
// The FREE TV sign-in is copied from Recut's folder (close Recut first, or the cookies are busy).
const { app, BrowserWindow, components, session, screen } = require('electron');
const fs = require('fs'), path = require('path');
app.setName('RecutOsrTest');
const URL = process.argv.find(a => /^https:\/\/web\.freetv\.tv\//.test(a)) || 'https://web.freetv.tv/movie,2039/sing-pstygl---hsrt,3917498#autoplay';
const out = path.join(app.getPath('downloads'), 'recut-osr-test'); fs.mkdirSync(out, { recursive: true });
const log = []; const say = m => { log.push(new Date().toISOString().slice(11, 19) + ' ' + m); try { fs.writeFileSync(path.join(out, 'log3.txt'), log.join('\n')); } catch (_) {} };
function copyDir(a, b) { fs.mkdirSync(b, { recursive: true }); for (const f of fs.readdirSync(a, { withFileTypes: true })) { const s = path.join(a, f.name), d = path.join(b, f.name); try { f.isDirectory() ? copyDir(s, d) : fs.copyFileSync(s, d); } catch (e) { if (/Cookies/.test(f.name)) say('copy skip ' + f.name + ' ' + e.code); } } }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FILM = "(()=>{const v=[...document.querySelectorAll('video')].find(x=>x.duration>600);return v?{d:v.duration,t:v.currentTime}:{n:document.querySelectorAll('video').length}})()";
const PLAY = "(async()=>{const v=[...document.querySelectorAll('video')].find(x=>x.duration>600);if(!v)return{none:true};v.muted=false;v.volume=1;try{await v.play()}catch(e){return{err:String(e)}};return{t:v.currentTime,w:v.videoWidth,h:v.videoHeight,p:v.paused,m:v.muted}})()";
const REC = `(async()=>{const s=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:{ideal:60,max:60}},audio:{channelCount:2,echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
const vt=s.getVideoTracks()[0],at=s.getAudioTracks()[0];const info={v:vt&&vt.getSettings(),a:at&&at.getSettings(),na:s.getAudioTracks().length};
const ch=[];const mr=new MediaRecorder(s,{mimeType:'video/webm;codecs=vp9,opus'});mr.ondataavailable=e=>e.data.size&&ch.push(e.data);mr.start(1000);
await new Promise(r=>setTimeout(r,20000));await new Promise(r=>{mr.onstop=r;mr.stop()});s.getTracks().forEach(t=>t.stop());
const b=new Blob(ch);const u=new Uint8Array(await b.arrayBuffer());let bin='';for(let i=0;i<u.length;i+=32768)bin+=String.fromCharCode.apply(null,u.subarray(i,i+32768));
return{info,b64:btoa(bin)}})()`;
app.whenReady().then(async () => {
  try {
    const src = path.join(app.getPath('appData'), 'Recut', 'Partitions', 'ftv');
    if (fs.existsSync(src)) { copyDir(src, path.join(app.getPath('userData'), 'Partitions', 'ftv')); say('sign-in copied'); } else say('no sign-in at ' + src);
    await components.whenReady(); say('widevine ready');
    const d = screen.getPrimaryDisplay(), sf = d.scaleFactor || 1;
    // 1280x720 at 1.5 = 1920x1080, and small enough that no screen clamps it (1536x864 was cut to 817 by the taskbar)
    say('screen scale ' + sf + ' → window 1280x720 x1.5');
    const osr = new BrowserWindow({ show: false, width: 1280, height: 720, useContentSize: true, webPreferences: { partition: 'persist:ftv', backgroundThrottling: false, offscreen: { deviceScaleFactor: 1.5 } } });
    osr.webContents.setFrameRate(60);
    let lastImg = null, paints = 0; osr.webContents.on('paint', (_e, _d, img) => { lastImg = img; paints++; });
    let film = null;
    for (let a = 0; a < 3 && !film; a++) {
      try { if (a) await osr.loadURL('about:blank'); await osr.loadURL(URL); } catch (e) { say('load ' + e.message); }
      for (let k = 0; k < 20; k++) { await sleep(1000); const f = await osr.webContents.executeJavaScript(FILM, true).catch(() => null); if (f && f.d) { film = f; break; } }
      say('film try ' + a + ' ' + JSON.stringify(film));
    }
    say('play ' + JSON.stringify(await osr.webContents.executeJavaScript(PLAY, true).catch(e => ({ e: e.message }))));
    await sleep(3000);
    if (lastImg) { say('paint size ' + JSON.stringify(lastImg.getSize()) + ' paints ' + paints); fs.writeFileSync(path.join(out, 'osr3.png'), lastImg.toPNG()); }
    // the recorder: a hidden page whose screen-recording request takes the offscreen page (picture + its own sound, not heard)
    const rec = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    rec.webContents.session.setDisplayMediaRequestHandler((_req, cb) => cb({ video: osr.webContents.mainFrame, audio: osr.webContents.mainFrame, enableLocalEcho: false }));
    const recHtml = path.join(app.getPath('userData'), 'rec.html'); fs.writeFileSync(recHtml, '<!doctype html><title>rec</title>');
    await rec.loadFile(recHtml); // a file page has navigator.mediaDevices (a data: page has none)
    say('recording 20s');
    const r = await rec.webContents.executeJavaScript(REC, true).catch(e => ({ error: e.message }));
    if (r.error) say('rec error ' + r.error);
    else { fs.writeFileSync(path.join(out, 'osr3.webm'), Buffer.from(r.b64, 'base64')); say('rec info ' + JSON.stringify(r.info) + ' bytes ' + Buffer.from(r.b64, 'base64').length); }
    say('state ' + JSON.stringify(await osr.webContents.executeJavaScript(FILM, true).catch(() => null)));
    say('done');
  } catch (e) { say('fail ' + (e.stack || e)); }
  app.quit();
});
app.on('window-all-closed', () => {});
