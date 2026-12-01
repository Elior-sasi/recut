// self-test: boots the real app window, then drives the export engine
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');
process.env.RECUT_SELFTEST = '1';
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
      ['smart_rec_hevc', { ...base, blob: blobH, mode: 'smart', precise: false, codec: 'hevc' }]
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
  for (const k of ['smart_h264', 'precise_hevc', 'smart_av1_mov', 'segs_hevc', 'scale_h264', 'smart_rec_hevc']) {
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
  const dupIds = await win.webContents.executeJavaScript(`(()=>{const m={};for(const e of document.querySelectorAll('[id]'))m[e.id]=(m[e.id]||0)+1;return Object.keys(m).filter(k=>m[k]>1)})()`);
  if (dupIds.length) bad.push('duplicate ids: ' + dupIds.join(' '));
  console.log(bad.length ? 'SELFTEST FAILED: ' + bad.join(', ') : 'SELFTEST OK');
  app.exit(bad.length ? 1 : 0);
}, 500));
