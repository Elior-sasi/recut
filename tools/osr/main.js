// Test (Elior 6.12): can FREE TV's protected films be drawn where nobody sees them (offscreen / hidden / minimized)?
// Each mode plays the film ~25s with sound muted, grabs frames, measures the middle's brightness and saves a PNG.
// Report: Downloads/recut-osr-test/report.json. The FREE TV sign-in is copied from Recut's own folder (read only).
const { app, BrowserWindow, components, session, screen } = require('electron');
const fs = require('fs'), path = require('path');
app.setName('RecutOsrTest');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const URL = process.argv.find(a => /^https:\/\/web\.freetv\.tv\//.test(a)) || 'https://web.freetv.tv/movie,2039/sing-pstygl---hsrt,3917498#autoplay';
const out = path.join(app.getPath('downloads'), 'recut-osr-test'); fs.mkdirSync(out, { recursive: true });
const log = []; const say = m => { log.push(new Date().toISOString().slice(11, 19) + ' ' + m); try { fs.writeFileSync(path.join(out, 'log.txt'), log.join('\n')); } catch (_) {} };
function copyDir(a, b) { fs.mkdirSync(b, { recursive: true }); for (const f of fs.readdirSync(a, { withFileTypes: true })) { const s = path.join(a, f.name), d = path.join(b, f.name); try { f.isDirectory() ? copyDir(s, d) : fs.copyFileSync(s, d); } catch (e) { say('copy skip ' + f.name + ' ' + e.code); } } }
const luma = img => { const sz = img.getSize(), bm = img.toBitmap(); let s = 0, n = 0; for (let y = Math.floor(sz.height * 0.3); y < sz.height * 0.7; y += 4) for (let x = Math.floor(sz.width * 0.3); x < sz.width * 0.7; x += 4) { const i = (y * sz.width + x) * 4; s += 0.114 * bm[i] + 0.587 * bm[i + 1] + 0.299 * bm[i + 2]; n++; } return n ? +(s / n).toFixed(1) : -1; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PLAY = "(async()=>{const v=document.querySelector('video');if(!v)return{none:true};v.muted=true;try{await v.play()}catch(e){};return{t:v.currentTime,rs:v.readyState,w:v.videoWidth,h:v.videoHeight,p:v.paused,err:v.error&&v.error.code}})()";
const STATE = "(()=>{const v=document.querySelector('video');return v?{t:+v.currentTime.toFixed(2),rs:v.readyState,w:v.videoWidth,h:v.videoHeight,p:v.paused,err:v.error&&v.error.code,q:v.getVideoPlaybackQuality?v.getVideoPlaybackQuality().totalVideoFrames:null}:{none:true,title:document.title,txt:document.body.innerText.slice(0,200)}})()";

async function run(mode) {
  say('--- ' + mode);
  const d = screen.getPrimaryDisplay(), sf = d.scaleFactor || 1;
  const wp = { partition: 'persist:ftv', backgroundThrottling: false };
  let w, frames = [], last = null;
  if (mode === 'offscreen') {
    w = new BrowserWindow({ show: false, width: 1920, height: 1080, webPreferences: Object.assign({ offscreen: true }, wp) });
    w.webContents.setFrameRate(30);
    w.webContents.on('paint', (_e, _d, img) => { last = img; frames.push(Date.now()); });
  } else {
    w = new BrowserWindow({ show: mode !== 'hidden', paintWhenInitiallyHidden: true, useContentSize: true, width: Math.round(1920 / sf), height: Math.round(1080 / sf), webPreferences: wp });
  }
  try { await w.loadURL(URL); } catch (e) { say('load ' + e.message); }
  await sleep(6000);
  say('play ' + JSON.stringify(await w.webContents.executeJavaScript(PLAY, true).catch(e => ({ e: e.message }))));
  if (mode !== 'offscreen') w.webContents.beginFrameSubscription(false, img => { last = img; frames.push(Date.now()); });
  if (mode === 'minimized') { await sleep(3000); w.minimize(); say('minimized'); }
  if (mode === 'covered') { await sleep(1000); const c = new BrowserWindow({ x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height, backgroundColor: '#202020', alwaysOnTop: true, show: true }); w.__cover = c; say('covered'); }
  const samples = [];
  for (let k = 0; k < 5; k++) {
    await sleep(5000);
    const st = await w.webContents.executeJavaScript(STATE, true).catch(e => ({ e: e.message }));
    let img = last; if (!img && mode !== 'offscreen') { try { img = await w.webContents.capturePage(); } catch (_) {} }
    const L = img ? luma(img) : null, sz = img ? img.getSize() : null;
    samples.push({ st, luma: L, size: sz, frames5s: frames.filter(t => t > Date.now() - 5000).length });
    if (img && k === 3) try { fs.writeFileSync(path.join(out, mode + '.png'), img.toPNG()); } catch (_) {}
  }
  say(mode + ' ' + JSON.stringify(samples));
  try { if (w.__cover) w.__cover.destroy(); } catch (_) {}
  try { w.destroy(); } catch (_) {}
  return samples;
}

app.whenReady().then(async () => {
  try {
    const src = path.join(app.getPath('appData'), 'Recut', 'Partitions', 'ftv');
    if (fs.existsSync(src)) { copyDir(src, path.join(app.getPath('userData'), 'Partitions', 'ftv')); say('sign-in copied'); } else say('no Recut sign-in at ' + src);
    await components.whenReady(); say('widevine ' + JSON.stringify(components.status ? components.status() : 'ok'));
    const rep = { url: URL, at: new Date().toISOString() };
    for (const m of ['visible', 'offscreen', 'hidden', 'minimized', 'covered']) rep[m] = await run(m).catch(e => ({ error: e.message }));
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(rep, null, 1));
    say('done');
  } catch (e) { say('fail ' + (e.stack || e)); }
  app.quit();
});
app.on('window-all-closed', () => {});
