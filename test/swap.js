// "החלף שמע מקובץ": drives the real window - the two hidden file inputs get real files (like the picker), then the card's own
// buttons. Synthetic files: 30fps picture with head / tail junk against a 25fps file of the same sound that leads or lags,
// a file of another content, one that runs faster (drift), and a sound that can't be copied into MP4.
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
process.env.RECUT_SELFTEST = '1';
const FFX = process.platform === 'win32' ? path.join(__dirname, '..', 'resources', 'ffmpeg', 'ffmpeg.exe') : 'ffmpeg';
const D = path.join(__dirname, 'swap'); fs.mkdirSync(D, { recursive: true });
const ff = a => execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
const P = n => path.join(D, n);
// speech-like bursts of noise (not periodic), 60s; other noise for heads and tails
const talk = seed => `aevalsrc='(random(${seed})*2-1)*0.5*gt(sin(2*PI*0.83*t)*sin(2*PI*0.29*t+1)+0.3*sin(2*PI*2.1*t)\\,0.1)':s=44100:d=60`;
const junk = (d, seed) => `anoisesrc=d=${d}:c=pink:seed=${seed}:a=0.25:r=44100`;
const wav = (name, head, body, tail, extra = '') => ff(['-f', 'lavfi', '-i', junk(head, 11), ...(typeof body === 'string' && body.endsWith('.wav') ? ['-i', body] : ['-f', 'lavfi', '-i', body]), '-f', 'lavfi', '-i', junk(tail, 13),
  '-filter_complex', `[0:a][1:a][2:a]concat=n=3:v=0:a=1${extra}[a]`, '-map', '[a]', '-ac', '1', P(name)]);
if (!fs.existsSync(P('ok'))) {
  ff(['-f', 'lavfi', '-i', talk(0), '-ac', '1', P('m.wav')]);
  wav('a.wav', 3, P('m.wav'), 4);          // picture file: the content starts at 3s, 67s in all
  wav('b.wav', 1.2, P('m.wav'), 0.5);      // the content starts at 1.2s → off = -1.8 (the new sound leads)
  wav('b2.wav', 5, P('m.wav'), 6);         // the content starts at 5s → off = +2 (lags), covers the whole picture file
  wav('c.wav', 1.2, "anoisesrc=d=60:c=white:seed=99:a=0.5:r=44100,volume='gt(sin(2*PI*0.61*t)*sin(2*PI*0.23*t+2)\\,0.05)':eval=frame", 0.5); // another content
  wav('d.wav', 1.2, P('m.wav'), 0.5, ',atempo=1.004'); // runs faster: the offset moves ~240ms over the minute
  const vid = (out, size, fps, wavName, a) => ff(['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=${fps}:d=80`, '-i', P(wavName), '-c:v', 'libx264', '-preset', 'veryfast', '-g', String(fps * 2), '-pix_fmt', 'yuv420p', ...a, '-shortest', P(out)]);
  vid('A.mp4', '1280x720', 30, 'a.wav', ['-c:a', 'aac', '-b:a', '128k']);
  vid('B.mp4', '640x360', 25, 'b.wav', ['-c:a', 'aac', '-b:a', '96k']);
  vid('B2.mp4', '640x360', 25, 'b2.wav', ['-c:a', 'aac', '-b:a', '96k']);
  vid('C.mp4', '640x360', 25, 'c.wav', ['-c:a', 'aac', '-b:a', '96k']);
  vid('Dr.mp4', '640x360', 25, 'd.wav', ['-c:a', 'aac', '-b:a', '96k']);
  vid('F.mkv', '640x360', 25, 'b.wav', ['-c:a', 'flac']);
  // like an OBS recording (Elior 6.12): mkv, a keyframe every 250 frames (8.3s), B-frames - "-ss <keyframe>" on a copy starts one keyframe early there
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=80', '-i', P('a.wav'), '-c:v', 'libx264', '-preset', 'veryfast', '-g', '250', '-keyint_min', '250', '-sc_threshold', '0', '-bf', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', P('Aobs.mkv')]);
  fs.writeFileSync(P('ok'), '1');
}
const sha = f => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
const SRC = ['Aobs.mkv', 'A.mp4', 'B.mp4', 'B2.mp4', 'C.mp4', 'Dr.mp4', 'F.mkv'];
const before = Object.fromEntries(SRC.map(f => [f, sha(P(f))]));
const info = f => spawnSync(FFX, ['-hide_banner', '-i', f]).stderr.toString();
require('../main.js');
app.whenReady().then(() => setTimeout(async () => {
  const win = BrowserWindow.getAllWindows()[0], wc = win.webContents;
  const errs = [];
  wc.on('console-message', e => { if (e.level === 'error' || e.level === 3) errs.push(String(e.message || e)); });
  await new Promise(r => setTimeout(r, 2500));
  const js = c => wc.executeJavaScript(c);
  wc.debugger.attach('1.3');
  const setFile = async (selector, file) => { // what the file picker does: the input gets a real file and fires "change"
    const { root } = await wc.debugger.sendCommand('DOM.getDocument', { depth: 0 });
    const { nodeId } = await wc.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
    await wc.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [file] });
  };
  const waitFor = async (code, ms = 120000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(code)) return true; await new Promise(r => setTimeout(r, 400)); } return false; };
  const card = `document.querySelector('[data-clip]')`;
  const state = () => js(`(() => { const s = ${card}.swapState(); return { on: s.on, ok: s.res && s.res.ok, why: s.res && s.res.why, good: s.res && s.res.good, heard: s.res && s.res.heard, spread: s.res && s.res.spread, off: s.off, inPt: s.inPt, outPt: s.outPt, dur: s.dur, v: s.plan && s.plan.v, a: s.plan && s.plan.a, lines: s.plan && s.plan.lines.join(' | '), est: s.plan && s.plan.estMb, status: s.status, needFull: s.needFull, hasOut: !!s.out,
    head: (${card}.querySelector('.swhead') || {}).textContent || '', fmt: ${card}.querySelector('.fmt').value, muted: ${card}.querySelector('video').muted }; })()`);
  const pick = async file => { // the card's own "החלף שמע מקובץ" input
    await js(`${card}.swap.on = false; ${card}.swap.res = null; 1`);
    await setFile('[data-clip] .swapfile', P(file));
    await waitFor(`!${card}.querySelector('.swapbtn').disabled && (${card}.swap.on || /❌/.test(${card}.querySelector('.status').textContent))`);
    return state();
  };
  const save = async name => { // the existing "חתוך ושמור" button; no save folder in the test → the result waits for "בחר איפה לשמור"
    await js(`${card}.querySelector('.exp').click(); 1`);
    await waitFor(`!${card}.querySelector('.exp').disabled && /✅|❌|⚠️/.test(${card}.querySelector('.status').textContent) && !/סונכרן/.test(${card}.querySelector('.status').textContent)`, 240000);
    const st = await state();
    if (st.hasOut) {
      const b = await js(`(async()=>{const a=new Uint8Array(await ${card}.swapState().out.arrayBuffer());let s='';for(let i=0;i<a.length;i+=32768)s+=String.fromCharCode.apply(null,a.subarray(i,i+32768));return btoa(s)})()`);
      fs.writeFileSync(P(name), Buffer.from(b, 'base64'));
    }
    return st;
  };
  // is the saved sound where the picture file's own sound was? (the picture is copied from A, so A's sound is the ruler):
  // out time t = A time t + s, checked near the start and near the end
  const syncOf = async (out, s, len) => js(`(async () => {
    const S = window.__recutSwap, ff = await S.ff();
    const o = await S.pcm(ff, ${JSON.stringify(P(out))}), a = await S.pcm(ff, ${JSON.stringify(P('A.mp4'))});
    const at = t => { const p = S.fine(o, a, 2000, t, ${s}, 8, 0.25); return p && !p.silent ? { err: Math.round((p.off - ${s}) * 1000), score: +p.score.toFixed(2) } : null; };
    return { start: at(Math.max(0.5, 4.5 - ${s})), end: at(${len} - 13), secs: +(o.length / 2000).toFixed(2) };
  })()`);
  // which source frame each saved frame is (decoded frames' md5: testsrc2 frames are all different): saved time + shift = source time
  const md5s = f => { const o = spawnSync(FFX, ['-v', 'error', '-i', f, '-an', '-f', 'framemd5', '-'], { maxBuffer: 1 << 28 }).stdout.toString(); const tb = /#tb 0: (\d+)\/(\d+)/.exec(o); const k = tb ? +tb[1] / +tb[2] : 1; return o.split('\n').filter(l => /^0,/.test(l)).map(l => { const p = l.split(',').map(x => x.trim()); return [+p[2] * k, p[5]]; }); };
  const picMap = (out, src) => { const h = new Map(md5s(src).map(([t, m]) => [m, t])); const d = md5s(out).filter(([, m]) => h.has(m)).map(([t, m]) => h.get(m) - t); return d.length ? { n: d.length, min: +Math.min(...d).toFixed(3), max: +Math.max(...d).toFixed(3) } : { n: 0 }; };
  const res = {}, bad = [];
  const near = (x, y, tol) => typeof x === 'number' && Math.abs(x - y) <= tol;
  try {
    // 0. an OBS-like picture file: the copied picture must sit where the cut says (it ran one keyframe = 8.3s early)
    await setFile('#swapVideoIn', P('Aobs.mkv'));
    if (!(await waitFor(`!!${card} && !!${card}.swapState && ${card}.swapState().dur > 60`))) throw new Error('the OBS-like file did not open in the editor');
    res.obs = await pick('B.mp4');
    res.obsSave = await save('out_obs.mp4');
    res.obsPic = res.obsSave && res.obsSave.hasOut ? picMap(P('out_obs.mp4'), P('Aobs.mkv')) : null;
    await js(`${card}.querySelector('.delbtn') && (window.confirm = () => true, ${card}.querySelector('.delbtn').click()); 1`);
    await new Promise(r => setTimeout(r, 800));
    // 1. top-bar button's input: the 30fps picture file opens in the editor and asks for the sound's file
    await setFile('#swapVideoIn', P('A.mp4'));
    if (!(await waitFor(`!!${card} && !!${card}.swapState && ${card}.swapState().dur > 60`))) throw new Error('the picture file did not open in the editor');
    res.asked = await js(`${card}.querySelector('.swapbtn').classList.contains('primary') + '|' + ${card}.querySelector('.fname').value`);
    // 2. the same content at 25fps, leading by 1.8s: synced, the common part suggested, Smart Cut + copied sound
    res.lead = await pick('B.mp4');
    res.leadFix = await js(`(() => { const c = ${card}; const a = c.swapFix(100), b = c.swapFix(0); return +(b - a).toFixed(3); })()`);
    res.leadSave = await save('out_lead.mp4');
    res.leadInfo = info(P('out_lead.mp4')).split('\n').filter(l => /Stream|Duration/.test(l)).join(' / ');
    res.leadSync = await syncOf('out_lead.mp4', res.lead.inPt, res.lead.outPt - res.lead.inPt);
    // 3. the sound lags by 2s and covers the whole picture file: nothing is cut, both tracks copied
    res.lag = await pick('B2.mp4');
    res.lagSave = await save('out_lag.mp4');
    res.lagInfo = info(P('out_lag.mp4')).split('\n').filter(l => /Stream|Duration/.test(l)).join(' / ');
    res.lagSync = await syncOf('out_lag.mp4', 0, 67);
    // 4. another content / a file that runs faster: no guess, the problem is shown, manual shift offered
    res.other = await pick('C.mp4');
    res.drift = await pick('Dr.mp4');
    // 5. a sound MP4 can't hold as it is (FLAC): said before the save, then encoded to AAC
    res.flac = await pick('F.mkv');
    await js(`${card}.querySelector('.expandbtn').click(); ${card}.querySelector('.swapbox').scrollIntoView({ block: 'center' }); 1`); await new Promise(r => setTimeout(r, 700));
    await wc.capturePage().then(img => fs.writeFileSync(P('shot.png'), img.toPNG()));
    await js(`${card}.querySelector('.expandbtn').click(); 1`);
    res.flacSave = await save('out_flac.mp4');
    res.flacInfo = info(P('out_flac.mp4')).split('\n').filter(l => /Stream|Duration/.test(l)).join(' / ');
    res.flacSync = await syncOf('out_flac.mp4', res.flac.inPt, res.flac.outPt - res.flac.inPt);
    // 6. cancel: the clip is back to its own sound and formats
    res.off = await js(`(() => { const c = ${card}; c.swapOff(); return c.swap.on + '|' + c.querySelector('.fmt').disabled + '|' + c.querySelector('video').muted + '|' + c.querySelector('.swapbox').style.display; })()`);
    res.left = await js(`(async () => { const names = []; for (const n of ['in.mp4', 'out.mp4', 'swapout.mp4', 'swp_a.mp4', 'swp_b.mp4', 'swp_b.mkv', 'sc_vid.mp4', 'sc_aud.m4a']) { try { if (await window.recut.size(n) >= 0) names.push(n); } catch (_) {} } return names.join(','); })()`);
  } catch (e) { bad.push('threw: ' + e.message); }
  const after = Object.fromEntries(SRC.map(f => [f, sha(P(f))]));
  res.sourcesSame = SRC.every(f => before[f] === after[f]);
  console.log('RESULT', JSON.stringify(res, null, 1));
  console.log('CONSOLE_ERRORS', JSON.stringify(errs));
  const one = s => (s.match(/Stream #/g) || []).length === 2 && /Video: h264/.test(s) && /Audio: aac/.test(s) && /1280x720/.test(s);
  const L = res.lead || {}, G = res.lag || {}, F = res.flac || {};
  { const o = res.obs || {}, pm = res.obsPic || {};
    if (!(o.ok && near(o.off, -1.823, 0.012) && pm.n > 1200 && pm.max - pm.min < 0.002 && Math.abs(pm.min - o.inPt) < 0.04)) bad.push('OBS-like file: the copied picture is not where the cut says ' + JSON.stringify(pm) + ' inPt ' + o.inPt); }
  if (!/^true\|A - שמע חדש$/.test(res.asked || '')) bad.push('open');
  if (!(L.ok && near(L.off, -1.8, 0.012) && near(L.inPt, 1.8, 0.02) && near(L.outPt, 63.5, 0.06) && L.v === 'smart' && L.a === 'copy' && L.fmt === 'mp4' && L.muted)) bad.push('lead sync');
  if (!near(res.leadFix, 0.1, 0.001)) bad.push('manual shift');
  if (!(res.leadSave && res.leadSave.hasOut && one(res.leadInfo || '') && res.leadSync && res.leadSync.start && res.leadSync.end && Math.abs(res.leadSync.start.err) <= 3 && Math.abs(res.leadSync.end.err) <= 3 && near(res.leadSync.secs, 61.7, 0.3))) bad.push('lead save');
  if (!(G.ok && near(G.off, 2, 0.012) && near(G.inPt, 0, 0.02) && near(G.outPt, G.dur, 0.06) && G.v === 'copy' && G.a === 'copy')) bad.push('lag sync');
  if (!(res.lagSave && res.lagSave.hasOut && one(res.lagInfo || '') && res.lagSync && res.lagSync.start && res.lagSync.end && Math.abs(res.lagSync.start.err) <= 3 && Math.abs(res.lagSync.end.err) <= 3)) bad.push('lag save');
  if (!(res.other && res.other.on && res.other.ok === false && res.other.why === 'weak' && res.other.off === 0 && /לא סנכרנתי/.test(res.other.head))) bad.push('other content');
  if (!(res.drift && res.drift.ok === false && res.drift.why === 'drift' && /ההיסט משתנה/.test(res.drift.head))) bad.push('drift');
  if (!(F.ok && F.a === 'aac' && /AAC 192k/.test(F.lines || '') && /גודל משוער/.test(F.lines || '') && F.est > 1)) bad.push('flac plan');
  if (!(res.flacSave && res.flacSave.hasOut && one(res.flacInfo || '') && res.flacSync && res.flacSync.start && Math.abs(res.flacSync.start.err) <= 3 && Math.abs(res.flacSync.end.err) <= 3)) bad.push('flac save');
  if (res.off !== 'false|false|false|none') bad.push('cancel');
  if (res.left) bad.push('files left in the engine folder: ' + res.left);
  if (!res.sourcesSame) bad.push('a source file changed');
  if (errs.length) bad.push('console errors');
  console.log(bad.length ? 'SWAPTEST FAILED: ' + bad.join(', ') : 'SWAPTEST OK');
  app.exit(bad.length ? 1 : 0);
}, 500));
