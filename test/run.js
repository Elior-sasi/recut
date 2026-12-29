// self-test: boots the real app window, then drives the export engine
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');
process.env.RECUT_SELFTEST = '1';
const DRVM = require('path').join(require('os').tmpdir(), 'recut-drvmock-' + Date.now()); require('fs').mkdirSync(DRVM, { recursive: true });
process.env.RECUT_DRIVE_MOCK = DRVM; // Drive = a folder (the end fix below)
// test clip: 12s 720p H.264 + AAC, made with the same ffmpeg the app ships
const FFX = process.platform === 'win32' ? path.join(__dirname, '..', 'resources', 'ffmpeg', 'ffmpeg.exe') : 'ffmpeg';
const IN = path.join(__dirname, 'in.mp4');
if (!fs.existsSync(IN)) execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=12',
  '-f', 'lavfi', '-i', 'sine=f=440:d=12', '-c:v', 'libx264', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', IN]);
// like a Recut recording: HEVC with the 1/30000 timescale MediaRecorder writes (the x265 edges get 1/15360)
const INH = path.join(__dirname, 'in_hevc.mp4');
if (!fs.existsSync(INH)) execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=12',
  '-f', 'lavfi', '-i', 'sine=f=440:d=12', '-c:v', 'libx265', '-x265-params', 'keyint=60:bframes=0:ref=1:ctu=32:no-sao=1:no-amp=1:no-open-gop=1:log-level=error', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000', '-c:a', 'aac', '-shortest', INH]);
require('../main.js');
app.whenReady().then(() => setTimeout(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  const errs = [];
  win.webContents.on('console-message', (e) => { const m = e.message || e; if ((e.level === 'error' || e.level === 3)) errs.push(String(m)); });
  await new Promise(r => setTimeout(r, 2500));
  const b64 = fs.readFileSync(path.join(__dirname, 'in.mp4')).toString('base64');
  const res = await win.webContents.executeJavaScript(`(async () => {
    const out = {};
    out.native = !!window.recut;
    out.caps = await window.recut.caps();
    out.title = document.title;
    out.err = (document.querySelector('#err') || {}).textContent || '';
    const bin = Uint8Array.from(atob('${b64}'), c => c.charCodeAt(0));
    const blob = new Blob([bin], { type: 'video/mp4' });
    const base = { blob, inExt: 'mp4', hasAudio: true, s: 1.3, e: 8.7, segs: null, fmt: 'mp4', vf: null, crop: null, stretch: 0 };
    const binH = Uint8Array.from(atob('${fs.readFileSync(INH).toString('base64')}'), c => c.charCodeAt(0));
    const blobH = new Blob([binH], { type: 'video/mp4' });
    for (const [label, job] of [
      ['smart_h264', { ...base, mode: 'smart', precise: false, codec: 'h264' }],
      ['fast', { ...base, mode: 'fast', precise: false, codec: 'h264' }],
      ['precise_hevc', { ...base, mode: 'precise', precise: true, codec: 'hevc', fmt: 'mov' }],
      ['smart_av1_mov', { ...base, mode: 'smart', precise: false, codec: 'av1', fmt: 'mov' }],
      ['segs_hevc', { ...base, mode: 'precise', precise: true, codec: 'hevc', segs: [[0.5, 3], [6, 9]] }],
      ['scale_h264', { ...base, mode: 'precise', precise: true, codec: 'h264', vf: 'scale=640:-2' }],
      ['smart_rec_hevc', { ...base, blob: blobH, mode: 'smart', precise: false, codec: 'hevc' }],
      ['smart_frames', { ...base, s: 1.37, e: 6.73, mode: 'smart', precise: false, codec: 'h264' }],
      ['smart_segs', { ...base, mode: 'smart', precise: false, codec: 'h264', segs: [[0.5, 3], [6, 9]] }]
    ]) {
      try {
        const t0 = performance.now();
        const o = await window.__recutTest.processTrim(job, { status: () => {} });
        out[label] = { size: o.size, fmt: o.fmt, ms: Math.round(performance.now() - t0) };
        window['__o_' + label] = o;
      } catch (e) { out[label] = 'ERR ' + e.message; }
    }
    return out;
  })()`);
  // pull outputs back and probe them
  for (const k of ['smart_h264', 'precise_hevc', 'smart_av1_mov', 'segs_hevc', 'scale_h264', 'smart_rec_hevc', 'smart_frames', 'smart_segs']) {
    if (typeof res[k] !== 'object') continue;
    const b = await win.webContents.executeJavaScript(`(async()=>{const a=new Uint8Array(await window.__o_${k}.arrayBuffer());let s='';for(let i=0;i<a.length;i+=32768)s+=String.fromCharCode.apply(null,a.subarray(i,i+32768));return btoa(s)})()`);
    fs.writeFileSync(path.join(__dirname, 'out_' + k + '.' + res[k].fmt), Buffer.from(b, 'base64'));
  }
  await win.webContents.capturePage().then(img => fs.writeFileSync(path.join(__dirname, 'shot.png'), img.toPNG()));
  console.log('RESULT', JSON.stringify(res, null, 1));
  console.log('CONSOLE_ERRORS', JSON.stringify(errs));
  const want = { smart_rec_hevc: 'mp4', smart_h264: 'mp4', fast: 'mp4', precise_hevc: 'mov', smart_av1_mov: 'mp4', segs_hevc: 'mp4', scale_h264: 'mp4' };
  const bad = Object.keys(want).filter(k => typeof res[k] !== 'object' || !(res[k].size > 10000) || res[k].fmt !== want[k]);
  if (!res.native || errs.length) bad.push('app');
  // the video lasts as long as the sound (a timescale mismatch stretched smart-cut video ~2x)
  const FP = process.platform === 'win32' ? path.join(__dirname, 'ffprobe.exe') : 'ffprobe'; // CI copies it next to the tests (not shipped)
  // Smart Cut to the frame (Elior 2.12): exact frame count, the first frame is the source's frame at the cut, several ranges
  // stay Smart Cut (no full re-encode), the sound is one piece as long as the picture
  try {
    const FPX = process.platform === 'win32' ? path.join(__dirname, 'ffprobe.exe') : 'ffprobe';
    const FXX = process.platform === 'win32' ? path.join(__dirname, '..', 'resources', 'ffmpeg', 'ffmpeg.exe') : 'ffmpeg';
    const frames = f => +execFileSync(FPX, ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', f]).toString().trim();
    const durs = f => execFileSync(FPX, ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'csv=p=0', f]).toString().trim().split(/\s+/).map(l => l.split(','));
    const fA = path.join(__dirname, 'out_smart_frames.mp4'), fB = path.join(__dirname, 'out_smart_segs.mp4');
    const nA = frames(fA), nB = frames(fB);
    const psnr = r => { const o = require('child_process').spawnSync(FXX, ['-hide_banner', '-i', fA, '-i', IN, '-filter_complex', '[0:v]trim=end_frame=1,setpts=PTS-STARTPTS[a];[1:v]trim=start_frame=' + r + ':end_frame=' + (r + 1) + ',setpts=PTS-STARTPTS[b];[a][b]psnr', '-f', 'null', '-']); const m = /average:([\d.]+|inf)/.exec(String(o.stderr)); return m ? (m[1] === 'inf' ? 99 : +m[1]) : 0; };
    const p42 = psnr(42), p41 = psnr(41);
    const dA = durs(fA), vd = +((dA.find(x => x[0] === 'video') || [])[1]), ad = +((dA.find(x => x[0] === 'audio') || [])[1]);
    console.log('FRAMES', nA, nB, p42.toFixed(1), p41.toFixed(1), vd, ad, res.smart_segs && res.smart_segs.ms);
    if (nA !== 160 || nB !== 165 || !(p42 > 30 && p42 > p41 + 3) || !(Math.abs(vd - ad) < 0.1)) bad.push('smart frames ' + [nA, nB, p42, p41, vd, ad].join('/'));
  } catch (e) { bad.push('smart frames ' + e.message); }
  // a recording Smart Cut can't join (other parameter sets than x265's edges - like the capture card's HEVC, 17.12) is saved
  // by copy + an MP4 edit list: nothing encoded (more frames stored than shown), the first shown frame = source frame 39 (1.3s)
  try {
    const FPX = process.platform === 'win32' ? path.join(__dirname, 'ffprobe.exe') : 'ffprobe';
    const FXX = process.platform === 'win32' ? path.join(__dirname, '..', 'resources', 'ffmpeg', 'ffmpeg.exe') : 'ffmpeg';
    const f = path.join(__dirname, 'out_smart_rec_hevc.mp4');
    const stored = +execFileSync(FPX, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames', '-of', 'csv=p=0', f]).toString().trim();
    const shown = +execFileSync(FPX, ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', f]).toString().trim();
    const o = require('child_process').spawnSync(FXX, ['-hide_banner', '-i', f, '-i', INH, '-filter_complex', '[0:v]trim=end_frame=1,setpts=PTS-STARTPTS[a];[1:v]trim=start_frame=39:end_frame=40,setpts=PTS-STARTPTS[b];[a][b]psnr', '-f', 'null', '-']);
    const m = /average:([\d.]+|inf)/.exec(String(o.stderr)), p = m ? (m[1] === 'inf' ? 99 : +m[1]) : 0;
    console.log('EDITCOPY', stored, shown, p);
    if (!(stored > shown && shown === 222 && p > 60)) bad.push('edit copy ' + [stored, shown, p].join('/'));
  } catch (e) { bad.push('edit copy ' + e.message); }
  for (const k of ['smart_h264', 'smart_rec_hevc']) {
    try {
      const f = path.join(__dirname, 'out_' + k + '.mp4');
      const d = execFileSync(FP, ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'csv=p=0', f]).toString().trim().split(/\s+/).map(l => l.split(','));
      const vd = +((d.find(x => x[0] === 'video') || [])[1]), ad = +((d.find(x => x[0] === 'audio') || [])[1]);
      console.log('DUR', k, vd, ad);
      if (!(Math.abs(vd - ad) < 0.5 && Math.abs(vd - 7.4) < 0.6)) bad.push('duration ' + k + ' ' + vd + '/' + ad);
      // and it decodes end to end (an mp4 keeps one set of parameter sets: a copied body from another encoder didn't)
      const FX = process.platform === 'win32' ? path.join(__dirname, '..', 'resources', 'ffmpeg', 'ffmpeg.exe') : 'ffmpeg';
      let derr = '';
      try { execFileSync(FX, ['-v', 'error', '-i', f, '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { derr = String(e.stderr || e.message); }
      const r = require('child_process').spawnSync(FX, ['-v', 'error', '-i', f, '-f', 'null', '-']); derr += String(r.stderr || '');
      console.log('DECODE', k, derr.split('\n').filter(Boolean).length);
      if (derr.trim()) bad.push('decode ' + k);
    } catch (e) { bad.push('probe ' + k + ' ' + e.message); }
  }
  // an open clip of a recording keeps its cut points and opens again after a restart
  const clips = await win.webContents.executeJavaScript(`(async () => {
    const blob = new Blob([await (await fetch('file://' + ${JSON.stringify(INH)})).arrayBuffer()], { type: 'video/mp4' });
    localStorage.removeItem('recutClips');
    const card = await window.__recutTest.addClip(blob, 'video/mp4', 30, 'בדיקה', true, 7, 'שם לבדיקה', { raw: 'rec_a.mp4' });
    card.querySelector('.fname').value = 'שם ששונה';
    await new Promise(r => setTimeout(r, 2500));
    const st = JSON.parse(localStorage.getItem('recutClips') || '[]');
    const old = window.__recutTest.setOutDir({ getFileHandle: async n => ({ getFile: async () => new File([blob], n, { type: 'video/mp4' }) }) });
    card.remove();
    const n = await window.__recutRestoreClips();
    window.__recutTest.setOutDir(old);
    const back = [...document.querySelectorAll('.card[data-clip]')].find(c => c.clipId === (st[0] || {}).id);
    const r = st.length + ':' + (st[0] && st[0].raw) + ':' + (st[0] && st[0].name) + ':' + n + ':' + (back ? back.querySelector('.fname').value : '-');
    if (back) back.dropQuiet();
    return r + ':' + JSON.parse(localStorage.getItem('recutClips') || '[]').length;
  })()`).catch(e => 'ERR ' + e.message);
  console.log('CLIPS', clips);
  // the save list too: an episode waiting to be saved comes back after a restart
  const qr = await win.webContents.executeJavaScript(`(async () => {
    const T = window.__recutTest, blob = new File([new Uint8Array(10)], 'x');
    T.queueReset(); localStorage.removeItem('recutQueue');
    T.queueRaw(blob, 'rec_q.mp4', 'פרק 9.mp4', { s: 12.5, e: 99, fmt: 'mp4', mode: 'smart' });
    const saved = JSON.parse(localStorage.getItem('recutQueue') || '[]').length;
    T.queueReset();
    const old = T.setOutDir({ getFileHandle: async n => ({ getFile: async () => new File([new Uint8Array(10)], n) }) });
    const n = await window.__recutRestoreQueue();
    T.setOutDir(old);
    const r = saved + ':' + n + ':' + T.queueNames().join(',');
    T.queueReset(); localStorage.removeItem('recutQueue');
    return r;
  })()`).catch(e => 'ERR ' + e.message);
  console.log('QUEUE', qr);
  if (qr !== '1:1:פרק 9.mp4|12.5|rec_q.mp4') bad.push('queue restore ' + qr);
  if (clips !== '1:rec_a.mp4:שם ששונה:1:שם ששונה:0') bad.push('clip restore ' + clips);
  // the saved-episode check: a clip with sound passes, a silent one is "בלי קול" and gets one automatic re-record
  const SIL = path.join(__dirname, 'in_silent.mp4');
  if (!fs.existsSync(SIL)) execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=12', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', SIL]);
  const chk = await win.webContents.executeJavaScript(`(async () => {
    const a = await window.recut.check(${JSON.stringify(IN)}), b = await window.recut.check(${JSON.stringify(SIL)});
    localStorage.removeItem('recutRedo'); localStorage.removeItem('recutChecks');
    let asked = null; const keep = window.__recutSchedVod; window.__recutSchedVod = async (P, t) => { asked = P; return { ok: true, msg: 'x' }; };
    await window.__recutCheckEp(${JSON.stringify(SIL)}, 'בדיקה - עונה 2 פרק 5.mp4');
    await window.__recutCheckEp(${JSON.stringify(SIL)}, 'בדיקה - עונה 2 פרק 5.mp4');
    window.__recutSchedVod = keep;
    const log = JSON.parse(localStorage.getItem('recutChecks') || '[]');
    const bk = JSON.parse(localStorage.getItem('recutBroken') || '{}'); localStorage.removeItem('recutBroken');
    // the raw goes once its episodes are checked + uploaded (upload may come first)
    let delRaw = ''; const keepDel = window.__recutDelRaw; window.__recutDelRaw = async n => { delRaw = n; };
    window.__recutRawDelReg('raw_x.mp4', ['ש|1|1', 'ש|1|2']);
    await window.__recutRawDelMark(null, 'up', 'C:/v/ש1.mp4'); await window.__recutRawDelMark('ש|1|1', 'ok', 'C:/v/ש1.mp4');
    const mid = delRaw;
    await window.__recutRawDelMark('ש|1|2', 'ok', 'C:/v/ש2.mp4'); await window.__recutRawDelMark(null, 'up', 'C:/v/ש2.mp4');
    window.__recutDelRaw = keepDel; const rawDel = (mid || '-') + '/' + delRaw;
    const tmp = ${JSON.stringify(path.join(require('os').tmpdir(), 'recut-rep-'))} + Date.now();
    const rep = await window.recut.replaceFile(tmp + '-new.mp4', tmp + '-old.mp4');
    return [Math.round(a.dur), a.sil < 1, Math.round(b.sil), asked && asked.name + '/' + asked.S + '/' + asked.eps.join() + '/' + asked.allowDup, log.length, log[0] && log[0].why, Object.keys(bk).join(), rep.ok, rawDel].join('|');
  })()`).catch(e => 'ERR ' + e.message);
  console.log('CHECK', chk);
  if (!/^12\|true\|1[12]\|בדיקה\/2\/5\/true\|2\|בלי קול.*\|בדיקה\|2\|5\|false\|-\/raw_x\.mp4$/.test(chk)) bad.push('episode check ' + chk);
  // the episode's end: a short tail after a black break is found, the regex knows STING+'s page, the file is cut there
  const TL = path.join(require('os').tmpdir(), 'recut-tail-' + Date.now() + '.mp4');
  execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=75', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=25:d=0.6', '-f', 'lavfi', '-i', 'color=0x3060a0:s=320x180:r=25:d=6', '-filter_complex', '[0][1][2]concat=n=3:v=1:a=0', '-c:v', 'libx264', '-g', '25', TL]);
  const tail = await win.webContents.executeJavaScript(`(async () => {
    const r = await window.recut.tail(${JSON.stringify(TL)});
    const b = (r.blacks || []).pop() || {};
    const re = [window.__recutStingPage('בורוטו - פרק 28\\nפרק 28 | 23 דקות'), window.__recutStingPage('לצפייה'), window.__recutStingPage('Directed by\\nAnimation')].join();
    const t = await window.recut.trimEnd(${JSON.stringify(TL)}, b.s + 0.3);
    const r2 = await window.recut.tail(${JSON.stringify(TL)});
    // ffmpeg master (29.12) keeps the B-frames' reorder delay: 75.3 → 75.52s, so 75-76 is fine
    return [Math.round(r.dur), Math.round(b.s), Math.round(r.dur - b.e), !!r.png, re, t.ok, r2.dur > 75 && r2.dur < 76 ? 75 : r2.dur].join('|');
  })()`).catch(e => 'ERR ' + e.message);
  try { fs.unlinkSync(TL); } catch (_) {}
  console.log('TAIL', tail);
  if (tail !== '82|75|6|true|true,true,false|true|75') bad.push('tail ' + tail);
  // disk space (Elior 8.12): a recording on disk goes to the engine as a hard link (no copy); a wrong size is refused; ENOSPC → Hebrew
  const LK = path.join(require('os').tmpdir(), 'recut-link-' + Date.now() + '.bin'); fs.writeFileSync(LK, Buffer.alloc(1234, 7));
  const lk = await win.webContents.executeJavaScript(`(async () => { const a = await window.recut.link('lk.bin', ${JSON.stringify(LK)}, 1234), b = await window.recut.link('lk2.bin', ${JSON.stringify(LK)}, 99), n = await window.recut.size('lk.bin'), f = await window.recut.workFree(); await window.recut.del('lk.bin'); return [a, b, n, f > 0].join('|'); })()`).catch(e => 'ERR ' + e.message);
  try { fs.unlinkSync(LK); } catch (_) {}
  console.log('LINK', lk);
  if (lk !== 'true|false|1234|true') bad.push('link ' + lk);
  // credits = white logos on black (Elior 8.12, "הדרך של נועה" on FREE TV): they stay - the cut is the real black before the page
  const TC = path.join(require('os').tmpdir(), 'recut-cred-' + Date.now() + '.mp4');
  execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=20', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=25:d=10,drawbox=x=150:y=80:w=24:h=10:color=white:t=fill', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=25:d=0.6', '-f', 'lavfi', '-i', 'color=0x3060a0:s=320x180:r=25:d=6', '-filter_complex', '[0][1][2][3]concat=n=4:v=1:a=0', '-c:v', 'libx264', '-g', '25', TC]);
  const cred = await win.webContents.executeJavaScript(`(async () => { const r = await window.recut.tail(${JSON.stringify(TC)}); const b = (r.blacks || []).pop() || {}; return [Math.round(r.dur), Math.round(b.s), Math.round(r.dur - b.e)].join('|'); })()`).catch(e => 'ERR ' + e.message);
  try { fs.unlinkSync(TC); } catch (_) {}
  console.log('CREDITS', cred);
  if (cred !== '37|30|6') bad.push('credits ' + cred);
  // the channel's logo marks the episode (Elior 17.12): 5s black with a small moving dot (STING+'s circle), 300s of picture with a
  // fixed logo in the top-left corner, 8s black + dot (the page / circle) → both ends cut where the logo starts / stops
  const TG = path.join(require('os').tmpdir(), 'recut-logo-' + Date.now() + '.mp4');
  const dot = 'color=black:s=320x180:r=25:d=%D,drawbox=x=150+20*sin(t*6):y=85:w=8:h=8:color=0x3070ff:t=fill';
  execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', dot.replace('%D', '5'), '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=300,drawbox=x=8:y=6:w=44:h=18:color=red:t=fill,drawbox=x=16:y=10:w=12:h=10:color=white:t=fill,drawbox=x=32:y=10:w=12:h=10:color=white:t=fill', '-f', 'lavfi', '-i', dot.replace('%D', '8'), '-filter_complex', '[0][1][2]concat=n=3:v=1:a=0', '-c:v', 'libx264', '-g', '25', TG]);
  const logo = await win.webContents.executeJavaScript(`(async () => {
    const r = await window.__recutLogoFix(${JSON.stringify(TG)}, 'בדיקה - עונה 1 פרק 1.mp4');
    const t = await window.recut.tail(${JSON.stringify(TG)});
    return [r ? r.length : 0, Math.round(t.dur)].join('|');
  })()`).catch(e => 'ERR ' + e.message);
  try { fs.unlinkSync(TG); } catch (_) {}
  console.log('LOGO', logo);
  if (logo !== '2|300') bad.push('logo cut ' + logo);
  // the next episode's first seconds at the end (Elior 18.12: credits → STING+'s page → the next opener with the logo):
  // the same + 6s of picture with the logo after the page → the end is still cut where the logo went (300s left)
  const TG2 = path.join(require('os').tmpdir(), 'recut-logo2-' + Date.now() + '.mp4');
  const lg = 'drawbox=x=8:y=6:w=44:h=18:color=red:t=fill,drawbox=x=16:y=10:w=12:h=10:color=white:t=fill,drawbox=x=32:y=10:w=12:h=10:color=white:t=fill';
  execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', dot.replace('%D', '5'), '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=300,' + lg, '-f', 'lavfi', '-i', dot.replace('%D', '8'), '-f', 'lavfi', '-i', 'mandelbrot=s=320x180:r=25,trim=duration=6,' + lg, '-filter_complex', '[0][1][2][3]concat=n=4:v=1:a=0', '-c:v', 'libx264', '-g', '25', TG2]);
  const logo2 = await win.webContents.executeJavaScript(`(async () => {
    const r = await window.__recutLogoFix(${JSON.stringify(TG2)}, 'בדיקה - עונה 1 פרק 2.mp4');
    const t = await window.recut.tail(${JSON.stringify(TG2)});
    return [r ? r.length : 0, Math.round(t.dur)].join('|');
  })()`).catch(e => 'ERR ' + e.message);
  console.log('LOGO2', logo2);
  if (logo2 !== '2|300') bad.push('logo cut next ' + logo2);
  // the same fix for episodes already on Drive (Elior 18.12): fetched back, cut, put up again in their place
  execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', dot.replace('%D', '5'), '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=300,' + lg, '-f', 'lavfi', '-i', dot.replace('%D', '8'), '-f', 'lavfi', '-i', 'mandelbrot=s=320x180:r=25,trim=duration=6,' + lg, '-filter_complex', '[0][1][2][3]concat=n=4:v=1:a=0', '-c:v', 'libx264', '-g', '25', TG2]);
  const EPL = path.join(require('os').tmpdir(), 'recut-ep-' + Date.now()); fs.mkdirSync(EPL); const EPF = path.join(EPL, 'פרק 2.mp4'); fs.copyFileSync(TG2, EPF);
  try { fs.unlinkSync(TG2); } catch (_) {}
  const efx = await win.webContents.executeJavaScript(`(async () => {
    localStorage.removeItem('recutEndFix'); try { window.__recutTest.queueReset(); } catch (_) {}
    await window.recut.drive.enqueue(${JSON.stringify(EPF)}, 'Recut/בדיקה/עונה 1');
    for (let i = 0; i < 30 && (await window.recut.drive.states([${JSON.stringify(EPF)}]))[0] !== 'done'; i++) await new Promise(r => setTimeout(r, 500));
    const r = await window.__recutEndFix('test');
    return JSON.stringify(r) + '|' + JSON.stringify((JSON.parse(localStorage.getItem('recutEndFix') || 'null') || {}).done);
  })()`).catch(e => 'ERR ' + e.message);
  let efDur = 0; try { efDur = Math.round(+execFileSync(FP, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(DRVM, 'Recut', 'בדיקה', 'עונה 1', 'פרק 2.mp4')]).toString().trim()); } catch (e) { efDur = 'ERR ' + e.message; }
  console.log('ENDFIX', efx, efDur);
  if (!/"fixed":1/.test(efx) || efDur !== 300) bad.push('end fix ' + efx + ' ' + efDur);
  // a broadcast recorded in two pieces (the capture card dropped out): joined into one file, stream copy
  const J = path.join(require('os').tmpdir(), 'recut-join-' + Date.now());
  for (const k of ['a', 'b']) execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', J + k + '.mp4']);
  const join = await win.webContents.executeJavaScript(`(async () => {
    const r = await window.recut.join([${JSON.stringify(J + 'a.mp4')}, ${JSON.stringify(J + 'b.mp4')}], ${JSON.stringify(J + 'j.mp4')});
    const c = await window.recut.check(${JSON.stringify(J + 'j.mp4')});
    const bad = await window.recut.join([${JSON.stringify(J + 'a.mp4')}], ${JSON.stringify(J + 'x.mp4')});
    return [r.ok, Math.round(c.dur), bad.ok].join('|');
  })()`).catch(e => 'ERR ' + e.message);
  for (const k of ['a', 'b', 'j']) try { fs.unlinkSync(J + k + '.mp4'); } catch (_) {}
  const pp = require('../adb.js').parsePlayers;
  const dump = '  AudioPlaybackConfiguration piid:79 deviceId:2 type:android.media.AudioTrack u/pid:10123/4567 state:started attr:AudioAttributes: usage=USAGE_MEDIA content=CONTENT_TYPE_MOVIE\n  AudioPlaybackConfiguration piid:15 type:android.media.SoundPool u/pid:1000/9 state:started attr:AudioAttributes: usage=USAGE_ASSISTANCE_SONIFICATION content=CONTENT_TYPE_SONIFICATION';
  const pl = [pp(dump, '10123').playing, pp(dump, '999').playing, pp(dump.replace('state:started', 'state:paused'), '10123').paused].join();
  console.log('JOIN', join, pl);
  if (join !== 'true|8|false' || pl !== 'true,false,true') bad.push('join ' + join + ' players ' + pl);
  // round 2's one pass: a frozen, silent stretch (6-10s) is found, blur / blockiness once a second
  const AZ = path.join(require('os').tmpdir(), 'recut-an-' + Date.now() + '.mp4');
  execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=6', '-f', 'lavfi', '-i', 'color=gray:s=640x360:r=30:d=4', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=6',
    '-f', 'lavfi', '-i', 'sine=f=440:d=6', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-f', 'lavfi', '-i', 'sine=f=440:d=6',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1[v];[4:a]atrim=0:4[s];[3:a][s][5:a]concat=n=3:v=0:a=1[a]', '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', AZ]);
  const an = await win.webContents.executeJavaScript(`(async () => { const r = await window.recut.analyze(${JSON.stringify(AZ)}); const p = await window.recut.pcm(${JSON.stringify(AZ)}, 1, 3); const st = await window.recut.stills(${JSON.stringify(AZ)}, 0, 6, 3);
    return [r.ok, (r.freeze || []).map(x => x.map(Math.round).join('-')).join(), (r.silence || []).map(x => x.map(Math.round).join('-')).join(), (r.quality || []).length, Math.round(atob(p.pcm).length / 8000), st.list.length].join('|'); })()`).catch(e => 'ERR ' + e.message);
  try { fs.unlinkSync(AZ); } catch (_) {}
  console.log('ANALYZE', an);
  if (!/^true\|6-10\|6-10\|1[2-6]\|3\|2$/.test(an)) bad.push('analyze ' + an);
  const dupIds = await win.webContents.executeJavaScript(`(()=>{const m={};for(const e of document.querySelectorAll('[id]'))m[e.id]=(m[e.id]||0)+1;return Object.keys(m).filter(k=>m[k]>1)})()`);
  if (dupIds.length) bad.push('duplicate ids: ' + dupIds.join(' '));
  console.log(bad.length ? 'SELFTEST FAILED: ' + bad.join(', ') : 'SELFTEST OK');
  app.exit(bad.length ? 1 : 0);
}, 500));
