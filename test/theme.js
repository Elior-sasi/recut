// self-test: (1) reading "עונה 2 פרק 5" and "עדיין צופה?" from the screen, (2) episode borders from a repeating opening song
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');
process.env.RECUT_EPG_MOCK = '1';
const FFX = process.platform === 'win32' ? path.join(__dirname, '..', 'resources', 'ffmpeg', 'ffmpeg.exe') : 'ffmpeg';
const IN = path.join(__dirname, 'theme3.mp4');
// 3 episodes: cold open (20/32/26s) + the same 15s song + 60s body + 1.2s black/silence
const colds = [20, 32, 26];
if (!fs.existsSync(IN)) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  let fc = '', n = 0;
  const song = "aevalsrc='0.3*sin(2*PI*(300+200*sin(2*PI*0.5*t))*t)+0.2*sin(2*PI*(800+300*sin(2*PI*0.3*t))*t)+0.15*sin(2*PI*(1300+500*sin(2*PI*0.7*t))*t):s=16000:d=15'";
  colds.forEach((c, i) => {
    const parts = [
      ['testsrc2=s=320x180:r=25:d=' + c, 'anoisesrc=d=' + c + ':c=pink:r=16000:a=0.3:seed=' + (11 + i)],
      ['color=c=blue:s=320x180:r=25:d=15', song.slice(0, -1).replace("aevalsrc='", 'aevalsrc=\'') ],
      ['testsrc=s=320x180:r=25:d=60', 'anoisesrc=d=60:c=brown:r=16000:a=0.3:seed=' + (31 + i)],
      ['color=c=black:s=320x180:r=25:d=1.2', 'anullsrc=r=16000:cl=mono:d=1.2']
    ];
    for (const [vsrc, asrc] of parts) {
      args.push('-f', 'lavfi', '-i', vsrc, '-f', 'lavfi', '-i', asrc.includes('aevalsrc') ? song.replace(/'/g, '') : asrc);
      fc += `[${n}:v][${n + 1}:a]`; n += 2;
    }
  });
  fc += `concat=n=${n / 2}:v=1:a=1[v][a0];[a0]aformat=channel_layouts=mono,aresample=16000[a]`;
  args.push('-filter_complex', fc, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac', IN);
  execFileSync(FFX, args);
}
require('../main.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
app.whenReady().then(() => setTimeout(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  const errs = [];
  win.webContents.on('console-message', e => { if (e.level === 'error') errs.push(e.message); });
  await wait(2500);
  const b64 = fs.readFileSync(IN).toString('base64');
  const res = await win.webContents.executeJavaScript(`(async()=>{
    const out = {};
    // (1) OCR on a frame drawn like a TV overlay
    const c = document.createElement('canvas'); c.width = 1280; c.height = 720;
    const x = c.getContext('2d'); x.fillStyle = '#101018'; x.fillRect(0, 0, 1280, 720);
    x.fillStyle = '#fff'; x.font = 'bold 64px Arial, sans-serif'; x.direction = 'rtl'; x.textAlign = 'center';
    x.fillText('עונה 2 פרק 5', 640, 200); x.fillText('עדיין צופה?', 640, 420);
    const t = await window.recut.ocr(c.toDataURL('image/png'));
    out.ocrText = t; out.ep = window.__recutTest.parseEp(t); out.cont = window.__recutTest.hasAny(t);
    // (2) split by the opening song
    const bin = Uint8Array.from(atob('${b64}'), ch => ch.charCodeAt(0));
    const card = await window.__recutTest.addClip(new Blob([bin], { type: 'video/mp4' }), 'video/mp4', 25, 'בדיקה', true, 0, 'סדרה (מקור)');
    await new Promise(r => setTimeout(r, 1500));
    await window.__recutTest.vodSplit(card, { name: 'שיר', S: 1, E0: 1, N: 3, L: 100, live: [], seen: {}, t0: Date.now(), cutOpen: true, cutEnd: false });
    out.q = [...document.querySelectorAll('.qitem')].map(q => q.querySelector('.qname').textContent);
    out.jobs = window.__recutTest.queueJobs ? window.__recutTest.queueJobs() : null;
    out.stat = document.getElementById('vStat').textContent;
    return out;
  })()`, true);
  console.log('THEME', JSON.stringify(res));
  console.log('ERRS', JSON.stringify(errs));
  const J = res.jobs || [];
  const near = (a, b, d) => Math.abs(a - b) <= d;
  const ok = res.ep && res.ep.S === 2 && res.ep.E === 5 && res.cont && res.q.length === 3 && /שיר הפתיחה/.test(res.stat) && !errs.length
    && J.length === 3 && near(J[1].s, 96.2, 1.5) && near(J[2].s, 204.4, 1.5)
    && J[0].segs && near(J[0].segs[0][1], 20, 1.5) && near(J[0].segs[1][0], 35, 1.5);
  console.log(ok ? 'THEMETEST OK' : 'THEMETEST FAILED');
  app.exit(ok ? 0 : 1);
}, 300));
