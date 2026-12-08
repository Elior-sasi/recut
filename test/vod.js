// self-test: a 3-episode recording is split into 3 episodes at the black+silent gaps
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');
process.env.RECUT_EPG_MOCK = '1';
const FFX = process.platform === 'win32' ? path.join(__dirname, '..', 'resources', 'ffmpeg', 'ffmpeg.exe') : 'ffmpeg';
const IN = path.join(__dirname, 'vod3.mp4');
if (!fs.existsSync(IN)) execFileSync(FFX, ['-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=50', '-f', 'lavfi', '-i', 'sine=f=330:d=50',
  '-f', 'lavfi', '-i', 'color=black:s=640x360:r=25:d=1.2', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=1.2',
  '-f', 'lavfi', '-i', 'testsrc=s=640x360:r=25:d=48', '-f', 'lavfi', '-i', 'sine=f=550:d=48',
  '-f', 'lavfi', '-i', 'color=black:s=640x360:r=25:d=1.2', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=1.2',
  '-f', 'lavfi', '-i', 'smptebars=s=640x360:r=25:d=52', '-f', 'lavfi', '-i', 'sine=f=770:d=52',
  '-filter_complex', '[1]aresample=44100,aformat=channel_layouts=mono[a1];[3]aformat=channel_layouts=mono[a3];[5]aresample=44100,aformat=channel_layouts=mono[a5];[7]aformat=channel_layouts=mono[a7];[9]aresample=44100,aformat=channel_layouts=mono[a9];[0][a1][2][a3][4][a5][6][a7][8][a9]concat=n=5:v=1:a=1[v][a]',
  '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac', IN]);
require('../main.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
app.whenReady().then(() => setTimeout(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  const errs = [];
  win.webContents.on('console-message', e => { if (e.level === 'error') errs.push(e.message + (process.env.DBGRES ? ' @' + e.lineNumber : '')); });
  await wait(2500);
  const b64 = fs.readFileSync(IN).toString('base64');
  const res = await win.webContents.executeJavaScript(`(async()=>{
    const bin=Uint8Array.from(atob('${b64}'),c=>c.charCodeAt(0));
    const blob=new Blob([bin],{type:'video/mp4'});
    const card=await window.__recutTest.addClip(blob,'video/mp4',25,'בדיקה',true,152,'סדרה (מקור)');
    await new Promise(r=>setTimeout(r,1500));
    { const tl = card.querySelector('.tl'); delete tl.dataset.wave; card.querySelector('.wavebtn').click(); for (let i = 0; i < 60 && !tl.dataset.wave; i++) await new Promise(r=>setTimeout(r,250)); window.__wave = !!tl.dataset.wave; }
    window.__fb = await card.findBreaks(); await window.__recutTest.vodSplit(card,{name:'הסדרה',S:2,E0:4,N:3,L:50,live:[],t0:Date.now(),P:{eps:[4,5,6,9],runIx:0,ai:false},runs:[[4,5,6],[9]]});
    const q=[...document.querySelectorAll('.qitem')].map(x=>x.querySelector('.qname').textContent+' '+x.querySelector('.qmeta span:last-child').textContent);
    // design ג (Elior 2.12): the episodes as a band under the timeline - a click selects one (green) and moves the handles there
    const tps=[...card.querySelectorAll('.tparts .tpart')]; if (tps[1]) tps[1].click();
    // smart black bars (Elior 2.12): 4:3 inside 1920x1080 with dark frames and a logo in the bar in 2 frames → 1440x1080 at 240
    { const C = window.__recutCropFromBoxes, B = [];
      for (let i = 0; i < 20; i++) B.push(i < 3 ? [600, 300, 700, 400] : i < 5 ? [1500, 1080, 240, 0] : [1438, 1080, 241, 0]); // dark ones, logo, the picture
      const a = C(B, 1920, 1080), full = C(Array(10).fill([1920, 1080, 0, 0]), 1920, 1080), lb = C(Array(10).fill([1920, 800, 0, 140]), 1920, 1080);
      window.__crop = [a && [a.w, a.h, a.x, a.y, a.ratio].join(':'), String(full), lb && [lb.w, lb.h, lb.x, lb.y, lb.ratio].join(':')].join('|'); }
    window.__band = tps.map(b=>b.textContent.split(' · ')[0]).join(',') + '|' + tps.map(b=>b.getAttribute('aria-pressed')).join(',') + '|' + (card.querySelector('.tinfo').textContent.split('התחלה:')[1]||'').trim().split(' ')[0];
    const T = window.__recutTest;
    const eps = T.parseEps('1, 4-7'), runs = T.runsOf(eps);
    // pause after one finished episode: only episode 4 is saved, 5, 6, 9 are remembered
    const n0 = document.querySelectorAll('.qitem').length;
    localStorage.removeItem('recutVodPaused');
    await window.__recutTest.vodSplit(card,{name:'הסדרה',S:2,E0:4,N:3,L:50,live:[50.6],t0:Date.now(),pause:true,userStop:true,P:{name:'הסדרה',S:2,eps:[4,5,6,9],runIx:0,ai:false},runs:[[4,5,6],[9]]});
    const pq=[...document.querySelectorAll('.qitem')].slice(n0).map(x=>x.querySelector('.qname').textContent);
    const pz=JSON.parse(localStorage.getItem('recutVodPaused')||'null');
    const pauseRes={saved:pq, rest:pz&&pz.P.eps, row:!document.getElementById('vPausedRow').hidden, txt:document.getElementById('vPausedTxt').textContent, busy:window.__recutSeriesBusy()};
    await new Promise(r=>setTimeout(r,1700));
    pauseRes.bar = !document.getElementById('serVod').hidden && !document.getElementById('serVodGo').hidden && document.getElementById('serVodEnd').hidden && /מושהית/.test(document.getElementById('serVodTxt').textContent);
    // paused before any episode finished: nothing saved, everything left
    const n1 = document.querySelectorAll('.qitem').length;
    await window.__recutTest.vodSplit(card,{name:'הסדרה',S:2,E0:4,N:3,L:50,live:[],t0:Date.now(),pause:true,userStop:true,P:{name:'הסדרה',S:2,eps:[4,5,6,9],runIx:0,ai:false},runs:[[4,5,6],[9]]});
    pauseRes.none = document.querySelectorAll('.qitem').length - n1;
    pauseRes.rest0 = JSON.parse(localStorage.getItem('recutVodPaused')).P.eps;
    localStorage.removeItem('recutVodPaused');
    // a scheduled broadcast while a series records on the only card
    const now0 = Date.now(), items = T.schedItems(), stopped = [];
    const cards = (() => { try { const l = JSON.parse(localStorage.getItem('recutHdmiList') || '[]'); if (l.length) return l; const p = JSON.parse(localStorage.getItem('recutLastHdmi') || 'null'); return p ? [p] : []; } catch (_) { return []; } })();
    const myCard = cards.length ? cards[0].devLabel : 'X';
    const oldList = localStorage.getItem('recutHdmiList'); localStorage.setItem('recutHdmiList', JSON.stringify([{ devLabel: myCard }])); // one card only
    const fakeVod = t0 => ({ name:'ס', S:1, E0:1, N:5, L:2700, live:[], t0, ctl:{ deviceLabel: myCard, stop(){ stopped.push(1); }, recording(){ return true; } }, runs:[[1,2,3,4,5]], P:{ name:'ס', S:1, eps:[1,2,3,4,5], runIx:0 } });
    const bc = { id:'tbc', title:'שידור', status:'pending', start: now0 + 40*60e3, end: now0 + 70*60e3, chId:'x' };
    items.push(bc);
    let fv = fakeVod(now0 - 40*60e3); T.setVod(fv); T.seriesTick(now0);
    const auto = { endPause: !!fv.pauseAtEnd && !stopped.length };
    bc.start = now0 + 2*60e3; fv = fakeVod(now0 - 10*60e3); T.setVod(fv); T.seriesTick(now0);
    auto.nowPause = !!fv.pause && stopped.length === 1;
    T.setVod(null); items.splice(items.indexOf(bc), 1);
    if (oldList == null) localStorage.removeItem('recutHdmiList'); else localStorage.setItem('recutHdmiList', oldList);
    // after the in-between recording: back to the series (or a note when AI navigation isn't ready)
    localStorage.setItem('recutVodPaused', JSON.stringify({ P:{ name:'ס', S:1, eps:[2,3], L:2700, ai:false }, at: now0, sawRec:true, auto:true, idleFrom: now0 - 120e3 }));
    const keep = items.splice(0); // nothing else due (other tests' leftovers in a reused profile)
    T.seriesTick(now0); items.push(...keep);
    const z2 = JSON.parse(localStorage.getItem('recutVodPaused') || 'null');
    auto.resumeOrTell = !z2 || !!z2.told;
    localStorage.setItem('recutVodPaused', JSON.stringify({ P:{ name:'ס', S:1, eps:[2,3], L:2700 }, at: now0, sawRec:true }));
    T.seriesTick(now0); auto.manualStays = !!JSON.parse(localStorage.getItem('recutVodPaused')) && !JSON.parse(localStorage.getItem('recutVodPaused')).told;
    pauseRes.auto = auto;
    localStorage.removeItem('recutVodPaused');
    await new Promise(r=>setTimeout(r,1700)); pauseRes.barGone = document.getElementById('serVod').hidden;
    // 4.12: a run cut off by a crash - after reopening, the finished episode is split out of the joined raw and the rest waits
    // (resuming by itself); and "פצל לפרקים" on a raw that was left whole
    const rec = {}, nextShown0 = !document.getElementById('vNext').hidden, stat0 = document.getElementById('vStat').textContent;
    { const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('vod-rec', { create: true }), prev = T.setOutDir(dir);
      const fh = await dir.getFileHandle('הסדרה - עונה 2 פרק 4-6 (מקור).mp4', { create: true }), w = await fh.createWritable(); await w.write(blob); await w.close();
      localStorage.removeItem('recutVodPaused');
      localStorage.setItem('recutVodRun', JSON.stringify({ rawBase: 'הסדרה - עונה 2 פרק 4-6 (מקור)', name: 'הסדרה', S: 2, E0: 4, N: 3, L: 50, t0: Date.now() - 200e3, live: [50.6], seen: {}, adb: true, autoSave: false, P: { name: 'הסדרה', S: 2, eps: [4, 5, 6, 9], runIx: 0, ai: true }, at: Date.now() - 60e3 }));
      const names = n => [...document.querySelectorAll('.qitem')].slice(n).map(x => x.querySelector('.qname').textContent);
      const n2 = document.querySelectorAll('.qitem').length;
      rec.ok = await window.__recutVodRecover();
      const pz2 = JSON.parse(localStorage.getItem('recutVodPaused') || 'null');
      localStorage.removeItem('recutVodPaused');
      rec.saved = names(n2); rec.rest = pz2 && pz2.P.eps; rec.auto = !!(pz2 && pz2.auto && pz2.sawRec); rec.gone = !localStorage.getItem('recutVodRun');
      const rc = [...document.querySelectorAll('.card')].filter(c => c.querySelector('.splitbtn') && !c.querySelector('.splitbtn').hidden).pop();
      rec.btn = !!rc; rec.noBtn = card.querySelector('.splitbtn').hidden;
      const n3 = document.querySelectorAll('.qitem').length;
      if (rc) { rc.querySelector('.splitbtn').click(); for (let i = 0; i < 120 && document.querySelectorAll('.qitem').length < n3 + 3; i++) await new Promise(r => setTimeout(r, 250)); }
      rec.split = names(n3);
      // nothing finished before the crash: nothing saved, the whole run waits
      localStorage.setItem('recutVodRun', JSON.stringify({ rawBase: 'הסדרה - עונה 2 פרק 4-6 (מקור)', name: 'הסדרה', S: 2, E0: 4, N: 3, L: 50, t0: Date.now() - 200e3, live: [], seen: {}, adb: true, autoSave: false, P: { name: 'הסדרה', S: 2, eps: [4, 5, 6, 9], runIx: 0, ai: true }, at: Date.now() - 60e3 }));
      const n4 = document.querySelectorAll('.qitem').length;
      await window.__recutVodRecover();
      rec.none = document.querySelectorAll('.qitem').length - n4; rec.rest0 = (JSON.parse(localStorage.getItem('recutVodPaused') || '{"P":{}}').P.eps);
      localStorage.removeItem('recutVodPaused'); localStorage.removeItem('recutVodRun');
      T.setOutDir(prev);
    }
    return {rec, wave: window.__wave, pauseRes, q, stat: stat0, fb: window.__fb, band: window.__band, crop: window.__crop, eps, runs, label: T.epsLabel(eps), nextShown: nextShown0};
  })()`, true);
  // STING+ by its UI tree (a simulated app): search → type → result → episode 3 / the last episode
  // channel logo: a mark in the top-right corner from 10s to 290s of a 300s recording, random picture elsewhere
  res.logo = await win.webContents.executeJavaScript(`(async () => {
    const w = 160, h = 90, fps = 2, n = 600, data = new Uint8Array(w * h * n);
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let f = 0; f < n; f++) {
      const base = Math.floor(rnd() * 200);
      for (let i = 0; i < w * h; i++) data[f * w * h + i] = (base + Math.floor(rnd() * 50)) & 255;
      const t = f / fps;
      if (t >= 10 && t < 290) for (let y = 4; y < 16; y++) for (let x = 128; x < 152; x++) data[f * w * h + y * w + x] = ((x + y) % 4 < 2) ? 235 : 60;
    }
    const sp = window.__recutLogoSpan({ data, w, h, fps }, 0, 300);
    if (!sp) return 'none';
    // frame-exact: the logo really is on from 10.4s to 289.7s
    const frame = (t, k) => { const d = new Uint8Array(w * h); const base = (k * 37) % 200; for (let i = 0; i < w * h; i++) d[i] = (base + (i * 7 + k) % 50) & 255; if (t >= 10.4 && t < 289.7) for (let y = 4; y < 16; y++) for (let x = 128; x < 152; x++) d[y * w + x] = ((x + y) % 4 < 2) ? 235 : 60; return d; };
    const card = { grayWindow: async (t0, len) => { const n = Math.round(len * 30), out = new Uint8Array(w * h * n); for (let k = 0; k < n; k++) out.set(frame(t0 + k / 30, k), k * w * h); return { data: out, w, h, fps: 30, t0 }; } };
    const ex = await window.__recutLogoExact(card, sp);
    // ad finder: the logo gone 100-160s (an ad break) → that piece has no logo, the programme has it
    const d2 = new Uint8Array(data); for (let f = 200; f < 320; f++) for (let y = 4; y < 16; y++) for (let x = 128; x < 152; x++) d2[f * w * h + y * w + x] = 90;
    const G2 = { data: d2, w, h, fps }, M = window.__recutLogoModel(G2, 0, 300, 0.6);
    const cov = (a, b) => { let on = 0; for (let f = M.fr(a); f < M.fr(b); f++) if (M.on(G2, f)) on++; return on / (M.fr(b) - M.fr(a)); };
    const adOk = M && cov(100, 160) < 0.15 && cov(20, 90) > 0.6;
    // learned logo: remembered from the clean recording, found again where it shows only ~40% of the time
    window.__recutLogoMem.remember('ברוטו - עונה 1 פרק 27', window.__recutLogoModel(G2, 0, 300, 0.6));
    const d3 = new Uint8Array(data); for (let f = 0; f < 600; f++) if (Math.floor(f / 7) % 5 > 1) for (let y = 4; y < 16; y++) for (let x = 128; x < 152; x++) d3[f * w * h + y * w + x] = 90;
    const G3 = { data: d3, w, h, fps };
    const fresh = window.__recutLogoModel(G3, 0, 300, 0.6), known = window.__recutLogoModel(G3, 0, 300, 0.6, 'ברוטו - עונה 1 פרק 28 (מקור)');
    // an uploaded picture (twice the size, on a transparent background) finds the logo; a drawn box learns it
    const pw = 56, ph = 28, pg = [], pa = [];
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) { const lx = Math.floor((x - 4) / 2) + 128, ly = Math.floor((y - 4) / 2) + 4, inL = x >= 4 && x < 52 && y >= 4 && y < 28; pg.push(inL ? (((lx + ly) % 4 < 2) ? 235 : 60) : 0); pa.push(inL ? 255 : 0); }
    const fromPic = window.__recutLogoFromPic(G2, 0, 300, { w: pw, h: ph, g: pg, a: pa });
    const boxM = window.__recutLogoLearnRect(G2, 0, 300, { x0: 126 / 160, y0: 2 / 90, x1: 154 / 160, y1: 18 / 90 });
    const picOk = fromPic && fromPic.mask.length >= 20 && boxM && boxM.mask.length >= 20 && fromPic.mask.every(([off]) => (off % 160) >= 120 && Math.floor(off / 160) < 20);
    const memOk = picOk && !fresh && known && known.known && window.__recutLogoMem.key('ברוטו - עונה 1 פרק 28 (מקור)') === 'ברוטו';
    return sp.map(x => Math.round(x)).join(',') + '|' + ex.map(x => x.toFixed(1)).join(',') + (adOk ? '|ads' : '|noads') + (memOk ? '|mem' : '|nomem');
  })()`);
  res.ui = await win.webContents.executeJavaScript(`(async () => {
    const B = (x1, y1, x2, y2) => '[' + x1 + ',' + y1 + '][' + x2 + ',' + y2 + ']';
    const rows = ['אבגדהוזחטיכךלמם', 'נןסעפףצץקרשת:\\'"', '⌫␣0987654321⊕-,'];
    let screen = 'series0', typed = '', fr = 0, fc = 0, menuI = 0, epI = 0, inEps = false, epPage = 0;
    const SYN = { 1: 'ברוטו מגיע לאקדמיה הראשונה', 2: 'מפגש עם הנינג׳ות הזקנים בכפר', 3: 'שיעור ראשון בזריקת כוכבים', 4: 'שרדה מגלה סוד על אביו של ברוטו בלילה', 5: 'מבחן הסיום מתקרב והלחץ עולה', 6: 'קרב גדול בשער הכפר בבוקר' };
    const menu = ['ראשי', 'ערוצים', 'ישראלי', 'סרטים', 'סדרות', 'דוקו', 'ילדים', 'CatchUp', '⌕', '⚙'];
    const menuX = i => 1600 - i * 150;
    const DB = ['דרגון בול Z', 'דרגון בול GT', 'דרגון בול Kai']; let di = 0, dbPick = ''; // Elior 8.12: STING+ writes "Kai", TMDB "דרגון בול Z קאי"
    let EPS = 6, gi = 0, jump = false, drop = 0, fi = 0, trimSp = false, bsJump = false, swallow = 0;
    // mapped live 2.12: "חיפוש" → a results page with a VOD row of films; OK → the film's page ("מערבון, 2010, 106 דקות", "לצפייה" focused)
    const FILMS = [['אומץ אמיתי', 106, 2010], ['חבורת המערב הפרוע (מדובב)', 98, 1990], ['חבורת המערב הפרוע (מדובב)', 92, 2021], ['חבורת המערב הפרוע (מתורגם)', 92, 2021], ['אקדוחנים צעירים', 102, 1988], ['סרט בתשלום', 100, 2020, true], ['סרט שנקנה', 95, 2019, true, true]];
    const sim = {
      reads: 0,
      ui() {
        this.reads++;
        const nodes = [];
        const hub = () => menu.forEach((m, i) => nodes.push({ text: m, id: 'widget_main_hub_menu_item_text', bounds: B(menuX(i) - 50, 74, menuX(i) + 50, 123), focused: (screen === 'hub' && menuI === i) || (screen === 'search' && fr === -1 && m === '⌕') }));
        if (screen === 'hub') hub();
        if (screen === 'search') {
          hub();
          rows.forEach((r, ri) => [...r].forEach((ch, ci) => nodes.push({ text: ch === '␣' ? '⊟' : ch === '⌫' ? '⊠' : ch, id: 'widget_search_CTextView', bounds: B(1683 - ci * 100, 224 + ri * 102, 1767 - ci * 100, 308 + ri * 102), focused: fr === ri && fc === ci })));
          nodes.push({ text: (trimSp ? typed.replace(/ +$/, '') : typed) + '_', id: 'widget_search_text', bounds: B(955, 553, 1775, 639) });
          nodes.push({ text: 'חיפוש', id: 'widget_notification_action_text', bounds: B(740, 574, 875, 614), focused: fr === 2.5 && fc === 0 });
          nodes.push({ text: 'נקה', id: 'widget_notification_action_text', bounds: B(587, 574, 722, 614), focused: fr === 2.5 && fc === 1 });
          if (typed.includes('ברוטו')) nodes.push({ text: 'ברוטו', id: 'res_title', bounds: B(1400, 700, 1700, 740), focused: fr === 3 });
          if (fr === 3) nodes.find(n => n.id === 'res_title').focused = true;
          if (typed.length >= 2 && /^ב[ור]/.test(typed)) nodes.push({ text: 'בורוטו', id: 'widget_suggestion_text', bounds: B(1300, 760, 1770, 800) }); // STING+ offers the CatchUp spelling for both (2.12 live)
          if (/^חבורת המ/.test(typed)) nodes.push({ text: 'חבורת המערב הפרוע (מדובב)', id: 'widget_suggestion_text', bounds: B(1300, 760, 1770, 800) });
          if (fr === 4) nodes.push({ text: typed + ' (טקסט חופשי)', id: 'widget_suggestion_text', bounds: B(1300, 700, 1770, 740), focused: true });
        }
        if (screen === 'filmres') {
          nodes.push({ text: 'VOD', id: 'widget_horizontal_container_title', bounds: B(200, 176, 1920, 226) });
          FILMS.forEach((f, i) => { const x = 1329 - (i - Math.max(0, fi - 1)) * 470;
            nodes.push({ text: '', id: '', cls: 'FrameLayout', bounds: B(x - 22, 209, x + 520, 517), focused: fi === i });
            nodes.push({ text: f[0], id: 'widget_horizontal_container_item_title', bounds: B(x + 200, 429, x + 480, 463) });
            nodes.push({ text: f[1] + ' דקות', id: 'widget_horizontal_container_item_duration', bounds: B(x + 360, 471, x + 480, 499) });
            if (f[3]) nodes.push({ text: 'בתשלום', id: 'widget_generic_content_item_logo_tag', bounds: B(x - 22, 258, x, 300) }); });
          nodes.push({ text: 'CatchUp', id: 'widget_horizontal_container_title', bounds: B(200, 577, 1920, 627) });
        }
        if (screen === 'dbres') {
          nodes.push({ text: 'VOD', id: 'widget_horizontal_container_title', bounds: B(200, 176, 1920, 226) });
          DB.forEach((t, i) => { const x = 1329 - (i - Math.max(0, di - 1)) * 470;
            nodes.push({ text: '', id: '', cls: 'FrameLayout', bounds: B(x - 22, 209, x + 520, 517), focused: di === i });
            nodes.push({ text: t, id: 'widget_horizontal_container_item_title', bounds: B(x + 200, 429, x + 480, 463) });
            nodes.push({ text: 'עונה 1', id: 'widget_horizontal_container_item_duration', bounds: B(x + 360, 471, x + 480, 499) }); });
        }
        if (screen === 'filmpage') {
          const f = FILMS[fi];
          nodes.push({ text: f[0], id: 'widget_actionmenu_content_info_title', bounds: B(100, 80, 1770, 149) });
          nodes.push({ text: f[1] + ' דקות', id: 'widget_actionmenu_content_info_duration_or_price', bounds: B(1659, 167, 1770, 199) });
          nodes.push({ text: 'מערבון, ' + f[2] + ', ' + f[1] + ' דקות', id: 'widget_actionmenu_content_info_sub_action_title', bounds: B(1491, 214, 1770, 252) });
          nodes.push({ text: '', id: '', bounds: B(1626, 638, 1770, 818), focused: true });
          nodes.push({ text: f[3] && !f[4] ? 'רכישה ל 48 שעות ₪ 24.90' : 'לצפייה', id: 'widget_actionmenu_action_text', bounds: B(1626, 788, 1770, 818) }); // mapped live 2.12: a paid film not bought
        }
        if (screen === 'vodres') { // seen live: the focus box overlaps the row title
          nodes.push({ text: '', id: '', cls: 'FrameLayout', bounds: B(1307, 209, 1849, 517), focused: true });
          nodes.push({ text: 'ברוטו', id: 'widget_horizontal_container_item_title', bounds: B(1729, 429, 1810, 463) });
          nodes.push({ text: 'עונה 1', id: 'widget_horizontal_container_item_duration', bounds: B(1730, 471, 1809, 499) });
          nodes.push({ text: 'VOD', id: 'widget_horizontal_container_title', bounds: B(200, 176, 1920, 226) });
        }
        if (screen === 'grid') { // 4 a row, RTL, the focused row scrolled into the top two
          const top = Math.max(0, Math.floor(gi / 4) - 1);
          for (let e = 1; e <= EPS; e++) {
            const r = Math.floor((e - 1) / 4) - top, c = (e - 1) % 4; if (r < 0 || r > 2) continue;
            const x = 1600 - c * 440, y = 150 + r * 300;
            nodes.push({ text: '', id: 'tile', bounds: B(Math.max(0, x - 300), y, x + 200, y + 250), focused: gi === e - 1 });
            nodes.push({ text: 'ברוטו - פרק ' + e, id: 'widget_horizontal_container_item_title', bounds: B(x, y + 250, x + 184, y + 280) });
            nodes.push({ text: 'פרק ' + e + ' | 23 דקות', id: 'widget_horizontal_container_item_duration', bounds: B(x + 5, y + 287, x + 183, y + 310) });
          }
        }
        if (screen === 'eppage') {
          nodes.push({ text: 'ברוטו - פרק ' + epPage, id: 'widget_actionmenu_content_info_title', bounds: B(100, 80, 1770, 149) });
          nodes.push({ text: SYN[epPage], id: 'widget_actionmenu_content_info_synopsis', bounds: B(1020, 232, 1770, 411) });
          nodes.push({ text: 'לצפייה', id: 'widget_actionmenu_action_text', bounds: B(1626, 606, 1770, 671), focused: true });
        }
        if (screen === 'series' || screen === 'series0') {
          nodes.push({ text: 'ברוטו', id: 'widget_actionmenu_content_info_title', bounds: B(100, 80, 1770, 149) });
          nodes.push({ text: '', id: 'play', bounds: B(1626, 456, 1770, 671), focused: !inEps });
          nodes.push({ text: '⊞', id: 'widget_actionmenu_action_icon', bounds: B(1626, 460, 1770, 540) });
          nodes.push({ text: 'הוספה לרשימה', id: 'widget_actionmenu_action_text', bounds: B(1626, 560, 1770, 640) });
          nodes.push({ text: 'עונה 1', id: 'widget_horizontal_container_title', bounds: B(200, 560, 1860, 600) });
          const inRow = EPS > 12 ? 12 : EPS;
          for (let e = 1; e <= inRow + (EPS > 12 ? 1 : 0); e++) {
            const x = 1544 - (e - 1 - Math.max(0, epI - 2)) * 485;
            nodes.push({ text: '', id: 'tile', bounds: B(x - 297, 612, x + 245, 827), focused: inEps && epI === e - 1 });
            if (e > inRow) { nodes.push({ text: (EPS - 12) + ' נוספים', id: 'widget_horizontal_container_item_title', bounds: B(x, 827, x + 144, 833) }); nodes.push({ text: 'הצג הכל', id: 'widget_horizontal_container_item_label', bounds: B(x - 190, 736, x + 13, 815) }); continue; }
            nodes.push({ text: 'ברוטו - פרק ' + e, id: 'widget_horizontal_container_item_title', bounds: B(x, 827, x + 206, 833) });
            nodes.push({ text: 'פרק ' + e + ' | 23 דקות', id: 'widget_horizontal_container_item_duration', bounds: B(x + 5, 827, x + 205, 874) });
          }
        }
        return { ok: true, nodes: nodes.map(n => Object.assign({ desc: '', cls: 'TextView' }, n)) };
      },
      keys(ks) {
        for (const k of ks) {
          if (screen === 'series0') { if (k === 'back') screen = 'hub'; continue; }
          if (screen === 'hub') { if (k === 'left') menuI = Math.min(menu.length - 1, menuI + 1); if (k === 'right') menuI = Math.max(0, menuI - 1); if (k === 'ok' && menu[menuI] === '⌕') { screen = 'search'; fr = -1; } continue; }
          if (screen === 'search') {
            if (swallow > 0) { swallow--; continue; } // seen live 2.12: the first arrow after STING+ moved the focus is lost
            if (fr === -1) { if (k === 'down') { fr = 0; fc = 0; } if (k === 'left' || k === 'right') { menuI = menu.indexOf('⌕') + (k === 'left' ? 1 : -1); screen = 'hub'; } continue; } // the menu shows the focused item's page
            if (fr === 4) { if (k === 'up') { fr = 2.5; fc = 0; } continue; } // seen live: the focus jumps onto a suggestion; UP = the buttons
            if (drop > 0 && /left|right/.test(k) && --drop === 0) continue; // one arrow lost on the way
            if (fr === 3) { if (k === 'ok') { screen = 'series'; inEps = false; epI = 0; } if (k === 'up') fr = 2.5; continue; }
            if (fr === 2.5) { if (k === 'left') fc = 1; if (k === 'right') fc = 0; if (k === 'up') { fr = 2; fc = 0; } if (k === 'down' && typed.includes('ברוטו')) fr = 3; if (k === 'ok' && fc === 1) typed = ''; if (k === 'ok' && fc === 0 && typed.includes('ברוטו')) screen = 'vodres'; if (k === 'ok' && fc === 0 && /^דרגון בול/.test(typed)) { screen = 'dbres'; di = 0; } if (k === 'ok' && fc === 0 && (['סרט בתשלום', 'סרט שנקנה'].includes(typed) || typed.length >= 5 && 'חבורת המערב הפרוע'.startsWith(typed))) { screen = 'filmres'; fi = 0; } continue; }
            if (k === 'left') fc = Math.min(14, fc + 1); if (k === 'right') fc = Math.max(0, fc - 1);
            if (k === 'up') fr = fr === 0 || (fr === 2 && fc === 0) ? -1 : fr - 1; // seen live 2.12: UP from row 1 and from ⌫ = the menu's magnifier
            if (k === 'down') { if (fr === 2) { fr = 2.5; fc = 0; } else fr = fr + 1; }
            if (k === 'ok') { const ch = rows[fr][fc]; if (ch === '⌫') typed = typed.slice(0, -1); else typed += ch === '␣' ? ' ' : ch; if (jump && ch !== '⌫') fr = 4; if (bsJump && ch !== '⌫' && ch !== '␣') { fr = 2; fc = 0; swallow = 2; } }
            continue;
          }
          if (screen === 'filmres') { if (k === 'left') fi = Math.min(FILMS.length - 1, fi + 1); if (k === 'right') fi = Math.max(0, fi - 1); if (k === 'ok') screen = 'filmpage'; if (k === 'back') screen = 'search'; continue; }
          if (screen === 'filmpage') { if (k === 'back') screen = 'filmres'; continue; }
          if (screen === 'dbres') { if (k === 'left') di = Math.min(DB.length - 1, di + 1); if (k === 'right') di = Math.max(0, di - 1); if (k === 'ok') { dbPick = DB[di]; screen = 'series'; inEps = false; epI = 0; } if (k === 'back') screen = 'search'; continue; }
          if (screen === 'vodres') { if (k === 'ok') { screen = 'series'; inEps = false; epI = 0; } if (k === 'back') screen = 'search'; continue; }
          if (screen === 'eppage') { if (k === 'back') screen = 'series'; continue; }
          if (screen === 'grid') { const c = gi % 4; if (k === 'left' && c < 3 && gi + 1 < EPS) gi++; if (k === 'right' && c > 0) gi--; if (k === 'down' && gi + 4 < EPS) gi += 4; if (k === 'up' && gi >= 4) gi -= 4; if (k === 'ok') { screen = 'eppage'; epPage = gi + 1; } if (k === 'back') screen = 'series'; continue; }
          if (screen === 'series' && inEps && k === 'ok' && EPS > 12 && epI === 12) { screen = 'grid'; gi = 0; continue; }
          if (screen === 'series' && inEps && k === 'ok') { screen = 'eppage'; epPage = epI + 1; continue; }
          if (screen === 'series') { if (k === 'down') inEps = true; if (inEps && k === 'left') epI = Math.min(EPS > 12 ? 12 : EPS - 1, epI + 1); if (inEps && k === 'right') epI = Math.max(0, epI - 1); }
        }
        return { ok: true };
      }
    };
    window.__recutUiSim = sim;
    const out = {};
    try {
      const r = await window.__recutUi.find('h', 'ברוטו', 'פרק 3');
      out.typed = typed; out.ep3 = r.ok && r.ep === 3 && r.min === 23;
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const r2 = await window.__recutUi.find('h', 'ברוטו', 'האחרון');
      out.last = r2.ok && r2.ep === EPS;
      // an older airing: 1 episode back by the guide's count, but its description is episode 4's
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const r3 = await window.__recutUi.find('h', 'ברוטו', 'האחרון', () => {}, { fromLast: 1, desc: 'בפרק הזה שרדה מגלה סוד על אביו של ברוטו בלילה שקט' });
      out.byDesc = r3.ok && r3.ep === 4 && screen === 'eppage';
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      // the search screen still open with the last text, the focus on backspace (seen live)
      screen = 'search'; typed = 'ברוטו'; fr = 2; fc = 0; inEps = false; epI = 0;
      const r5 = await window.__recutUi.find('h', 'ברוטו', 'פרק 2');
      out.leftover = r5.ok && r5.ep === 2 ? 'ok' : (r5.err || 'ep ' + r5.ep);
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const r4 = await window.__recutUi.find('h', 'ברוטו', 'עונה 1', () => {}, { list: true });
      out.list = r4.ok ? r4.list.map(x => x.ep + ':' + x.min).join(',') : r4.err;
      // a long season (seen live: 12 in the row, then "הצג הכל / 54 נוספים" → a grid)
      EPS = 30;
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const g1 = await window.__recutUi.find('h', 'ברוטו', 'פרק 27');
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const g2 = await window.__recutUi.find('h', 'ברוטו', 'האחרון');
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const g3 = await window.__recutUi.find('h', 'ברוטו', 'עונה 1', () => {}, { list: true });
      out.grid = [g1.ok && g1.ep, g2.ok && g2.ep, g3.ok && g3.list.length].join(',') + (g1.err || '') + (g2.err || '');
      // next episode while still in the grid (after the previous one): no search, straight to it
      screen = 'grid'; gi = 26; typed = '';
            const g4 = await window.__recutUi.find('h', 'בורוטו', 'עונה 1 פרק 28');
      out.grid += '|' + (g4.ok && g4.ep === 28 && typed === '' ? 'direct' : (g4.err || 'ep ' + g4.ep + ' typed ' + typed));
      EPS = 6;
      // TMDB's spelling has no VOD row (2.12 live: "בורוטו" = the channel's CatchUp, VOD = "ברוטו"): the spelling without a ו
      localStorage.setItem('recutStingNames', JSON.stringify({ 'ברט': 'בורוטו' })); // an older wrong one (2.12 live) - replaced by the spelling that has VOD
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const rs0 = sim.reads; const sp1 = await window.__recutUi.find('h', 'בורוטו', 'פרק 3'); out.spellReads = sim.reads - rs0;
      out.spell = (sp1.ok && sp1.ep === 3 ? 'ok' : (sp1.err || 'ep ' + sp1.ep)) + '|' + (JSON.parse(localStorage.getItem('recutStingNames') || '{}')['ברט'] || '');
      // yes's own spelling, learnt from its page when the title was picked: typed first, no detour through "בורוטו"
      localStorage.removeItem('recutStingNames'); localStorage.setItem('recutYesNames', JSON.stringify({ 'ברט': 'ברוטו' }));
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const rd0 = sim.reads; const yy = await window.__recutUi.find('h', 'בורוטו', 'פרק 2');
      out.yes = (yy.ok && yy.ep === 2 ? 'ok' : (yy.err || 'ep ' + yy.ep)) + '|' + (sim.reads - rd0 < (out.spellReads || 999) ? 'shorter' : 'longer');
      localStorage.removeItem('recutYesNames');
      // a name with a Latin word (Elior 8.12): typed up to it ("דרגון בול"), the VOD tile found by words (Kai = קאי, not "Z" / "GT")
      localStorage.removeItem('recutStingNames');
      screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0;
      const dk = await window.__recutUi.find('h', 'דרגון בול Z קאי', 'עונה 1', () => {}, { list: true });
      out.kai = (dk.ok ? 'ok' : dk.err) + '|' + typed + '|' + dbPick + '|' + Object.values(JSON.parse(localStorage.getItem('recutStingNames') || '{}')).join(',');
      localStorage.removeItem('recutStingNames');
      // faster typing (Elior 2.12): the focus jumps onto a suggestion after every letter, and one arrow gets lost - still typed right
      screen = 'search'; typed = ''; fr = 0; fc = 0; jump = true; drop = 3; // (live 2.12 trace: the box does show a trailing space - "חבורת _")
      const reads0 = sim.reads;
      const tt = await window.__recutUi.type('h', 'החברים שלי');
      out.fast = (tt ? 'ok' : 'fail') + '|' + typed + '|' + (sim.reads - reads0);
      jump = false; drop = 0;
      // live 2.12: after a letter STING+ put the focus on ⌫ and the next arrow was lost - UP went to the menu (= its pages): rescued
      screen = 'search'; typed = 'חבורת '; fr = 0; fc = 0; bsJump = true; menuI = 0;
      const tj = await window.__recutUi.type('h', 'המערב');
      out.bsJump = (tj ? 'ok' : 'fail') + '|' + typed + '|' + screen;
      bsJump = false; swallow = 0;
      // a film (mapped live 2.12): results page → the VOD tile → its page; the 2021 one is wanted, the 1990 one is skipped by its year
      screen = 'series0'; typed = ''; fr = 0; fc = 0; jump = true; drop = 2; menuI = 0;
      const fm = await window.__recutUi.find('h', 'חבורת המערב הפרוע', '', () => {}, { movie: true, year: 2021 });
      out.film = (fm.ok ? 'ok' : fm.err) + '|' + screen + '|' + fi + '|' + fm.min;
      // dubbed / subtitled: the chosen version; only the other one there → it, with a note; a paid-only film isn't opened
      jump = false; drop = 0;
      screen = 'series0'; typed = ''; fr = 0; fc = 0; menuI = 0;
      const fs = await window.__recutUi.find('h', 'חבורת המערב הפרוע', '', () => {}, { movie: true, year: 2021, dub: 'sub', versions: true });
      out.vers = (fs.versions || []).join(',') + '|' + window.__recutBothVersions(fs.versions);
      screen = 'series0'; typed = ''; fr = 0; fc = 0; menuI = 0;
      const fd = await window.__recutUi.find('h', 'חבורת המערב הפרוע', '', () => {}, { movie: true, year: 1990, dub: 'sub' });
      screen = 'series0'; typed = ''; fr = 0; fc = 0; menuI = 0;
      const fp = await window.__recutUi.find('h', 'סרט בתשלום', '', () => {}, { movie: true });
      const fpOk = fp.ok ? 'opened' : /בתשלום ולא נקנה/.test(fp.err) && screen === 'filmres';
      screen = 'series0'; typed = ''; fr = 0; fc = 0; menuI = 0;
      const fb = await window.__recutUi.find('h', 'סרט שנקנה', '', () => {}, { movie: true });
      out.bought = (fb.ok ? 'ok' : fb.err) + '|' + fb.min;
      out.dub = [fs.ok && /מתורגם/.test(fs.tileTitle) && !fs.dubNote, fd.ok && fd.dubNote, fpOk].join('|');
      jump = false; drop = 0;
      // the film button follows its queued item: queued → searching → recording ("עצור") → recorded; "בטל" is its own link
      {
        const q = window.__recutQueueByName({ title: 'סרט בדיקה', len: 90, movie: true });
        const it = window.__recutStore().items.find(i => i.id === q.id), b = document.getElementById('vpRec'), x = document.getElementById('vpRecX');
        window.__recutVpRecQueued(q); const s1 = b.textContent.slice(0, 6) + '/' + x.hidden;
        it.status = 'recording'; window.__recutVpRecLive(); const s2 = b.textContent + '/' + x.textContent;
        it.status = 'done'; window.__recutVpRecLive(); const s3 = b.textContent + '/' + x.hidden;
        window.__recutStore().items = window.__recutStore().items.filter(i => i !== it); window.__recutVpRecReset();
        out.filmBtn = [s1, s2, s3].join('|');
      }
      // 6.12: startVod with ADB (a live "r is not defined" after the episode was found - nothing recorded, no test reached it):
      // the simulated STING+ finds the episode, "לצפייה" is pressed, the recording starts with STING+'s episode name kept
      {
        const T = window.__recutTest, oldApp = localStorage.getItem('recutTvApp'); localStorage.removeItem('recutTvApp');
        const card = document.createElement('div'); card.appendChild(document.createElement('video'));
        let rec = false; const started = [];
        const ctl = { deviceLabel: 'sim', card, itemId: '', recording: () => rec, stop() { rec = false; }, start: async o => { rec = true; started.push(o.name); } };
        const lit = [];
        window.__recutTvSim = { ctl, playing: true, status: async () => ({ paired: true, list: [{ host: 'h', adb: true }] }), tune: async () => ({ ok: true }), restartApp: async () => ({ ok: true }),
          key: async k => sim.keys([k]), adLit: async () => ({ ok: true, lit: false }) };
        screen = 'series0'; typed = ''; inEps = false; epI = 0; menuI = 0; fr = 0; fc = 0;
        let sv = '';
        try {
          await T.startVod({ name: 'ברוטו', S: 1, eps: [3], L: 1380, ai: true, remote: true, allowDup: true });
          const v = T.getVod();
          sv = v ? [started.join(','), v.E0, v.seen && v.seen[0] && v.seen[0].E, rec, v.adb].join('|') : 'novod:' + document.getElementById('vStat').textContent;
          if (v) { v.stopped = true; rec = false; T.setVod(null); }
        } catch (e) { sv = 'THROW ' + (e && e.message); }
        localStorage.removeItem('recutVodRun'); if (oldApp != null) localStorage.setItem('recutTvApp', oldApp);
        out.startVod = sv;
        // the channel's opener (lit on ADB's screenshot, no "פרסומת" on the picture) stays; a real ad is cut
        const adCase = async ocrText => {
          const t0 = Date.now(), v = { host: 'h', S: 1, E0: 1, N: 1, L: 1380, live: [], seen: {}, t0, stopped: false, ctl: { card: null, recording: () => false } };
          window.__recutTvSim.adLit = async () => ({ ok: true, lit: Date.now() - t0 < 900 });
          window.__recutTvSim.ocr = async () => ocrText;
          T.setVod(v); await window.__recutAdWatch(v, 0, t0); T.setVod(null);
          return v.playAts && v.playAts[0] != null ? +v.playAts[0].toFixed(1) : 'kept';
        };
        const a1 = await adCase(''), a2 = await adCase('פרסומת 00:10');
        out.adWatch = a1 + '|' + (typeof a2 === 'number' && a2 > 0.8 && a2 < 2.6 ? 'cut' : a2);
        window.__recutTvSim = null;
      }
      // the film's service: remembered per film, the phone's "catchName" takes it, the catch-up tries only that one
      {
        const st = window.__recutStore(); const n0 = st.items.length;
        window.__recutFilmSvc.set('סרט השירות', 'web');
        const q1 = await window.__recutExtraCmd.catchName({ title: 'סרט השירות', movie: true, year: 2020, len: 90, when: Date.now() + 3600e3 });
        const it1 = st.items.find(i => i.id === q1.id);
        window.__recutFilmSvc.set('סרט אחר', '');
        const q2 = await window.__recutExtraCmd.catchName({ title: 'סרט אחר', movie: true, len: 90, when: Date.now() + 3600e3 });
        const it2 = st.items.find(i => i.id === q2.id);
        // FREE TV allows 2 streams: a third item at the same time is flagged (its own channel live + 2 films from the site)
        { const t = Date.now() + 5 * 3600e3, mk = (id, o) => Object.assign({ id, title: id, status: 'pending', start: t, end: t + 3600e3 }, o);
          const add = [mk('c1', { chId: 'ftv:9000001', ch: 'x' }), mk('c2', { type: 'catchup', movie: true, svcPref: 'web' }), mk('c3', { type: 'catchup', movie: true, svcPref: 'web', start: t + 600e3 }), mk('c4', { type: 'catchup', movie: true, svcPref: 'web', start: t + 2 * 3600e3, end: t + 3 * 3600e3 })];
          st.items.push(...add); out.clash = window.__recutWebClashes().filter(x => /^c[0-9]$/.test(x)).sort().join(',');
          st.items = st.items.filter(i => !add.includes(i)); window.__recutCancelQueued('nonexistent'); }
        // files saved twice: "<name> (2)" and the same episode in its series folder
        { const T = window.__recutTest, root = await (await navigator.storage.getDirectory()).getDirectoryHandle('dups', { create: true }), prev = T.setOutDir(root);
          const mk = async (d, n) => { const w = await (await d.getFileHandle(n, { create: true })).createWritable(); await w.write(new Blob(['x'])); await w.close(); };
          for (const n of ['סדרה - עונה 1 פרק 5.mp4', 'סדרה - עונה 1 פרק 5 (2).mp4', 'a.mp4', 'b.mp4', 'b (2).mp4', 'c (מקור).mp4', 'c (מקור) (2).mp4']) await mk(root, n);
          const sd = await (await root.getDirectoryHandle('סדרה', { create: true })).getDirectoryHandle('עונה 1', { create: true }); await mk(sd, 'פרק 5.mp4'); await mk(sd, 'פרק 6.mp4');
          const g = await window.__recutFindDups(); out.dups = g.map(x => x.length).sort().join(',');
          // the settings backup: written into the save folder, restored back
          const fsv0 = localStorage.getItem('recutFilmSvc'); localStorage.setItem('recutFilmSvc', JSON.stringify({ 'בדיקה': 'web' }));
          const bk = await window.__recutBackup(false);
          const txt = await (await (await root.getFileHandle('Recut - גיבוי הגדרות.json')).getFile()).text();
          localStorage.setItem('recutFilmSvc', '{}');
          await window.__recutRestore(txt);
          out.backup = (bk.ok ? 'ok' : bk.err) + '|' + (JSON.parse(localStorage.getItem('recutFilmSvc'))['בדיקה'] || '') + '|' + (JSON.parse(txt).ls.recutClips ? 'clips' : 'noclips');
          localStorage.setItem('recutFilmSvc', fsv0 || '{}');
          T.setOutDir(prev); }
        { const S = window.__recutSerSvc; S.set('סדרת השירות', 'web'); const a = S.of('סדרת השירות'); S.set('סדרת השירות', 'ftv'); out.serSvc = a + '|' + (S.of('סדרת השירות') || '-'); S.set('סדרת השירות', ''); }
        { const k = window.__recutPickSvc, sp = window.__recutSplitSvc({ name: 'x', S: 1, eps: [1, 2, 3], epSvc: { 1: 'sting', 2: 'web', 3: 'sting' }, webAlt: [2, 3] }), one = window.__recutSplitSvc({ name: 'x', S: 1, eps: [4], epSvc: { 4: 'web' } });
          out.pick = [k('', '', true, true), k('', '', false, true), k('', '', null, true), k('', '', false, false), k('web', '', true, false), k('', 'web', true, true), k('sting', '', false, true)].join(',')
            + '|' + sp.P.eps.join('+') + ':' + sp.P.svc + ':' + sp.P.webAlt.join('+') + '|' + sp.Pw.eps.join('+') + ':' + sp.Pw.svc + '|' + one.P.svc + ':' + (one.Pw ? 'x' : '-'); }
        out.gt = String(window.__recutNameMatch('דרגון בול GT', "דרגון בול ג'י-טי")) + String(window.__recutNameMatch('דרגון בול סופר', "דרגון בול ג'י-טי"));
        { const W = window.__recutWebFollow, F = window.__recutFollow, orig = window.__recutWebAvail;
          F.add({ title: 'סדרת המעקב', S: 1, fromEp: 2 }); const f = F.list().find(x => x.title === 'סדרת המעקב');
          window.__recutWebAvail = async () => { const m = new Map([[1, 20], [2, 21], [3, 22]]); m.title = 'סדרת המעקב'; m.names = {}; return m; };
          W.setAir([]); W.reset(); const r1 = await W.check(); W.reset(); const r2 = await W.check(); // the second finds them queued already
          W.setAir([{ id: f.id, start: Date.now() - 60e3, end: Date.now() + 60e3 }]);
          out.follow = (r1.queued || []).join(';') + '|' + (r2.queued || []).length;
          window.__recutWebAvail = orig; F.del(f.id);
          const st = JSON.parse(localStorage.getItem('recutSched') || '{}'); (st.items || []).filter(i => i.vod && i.vod.name === 'סדרת המעקב').forEach(i => window.__recutCancelQueued && window.__recutCancelQueued(i.id)); }
        out.filmSvc = [window.__recutFilmSvc.of('סרט השירות'), it1 && it1.svcPref, window.__recutCatchOrder(it1 || {}).join('+'), window.__recutCatchOrder(it2 || { movie: true }).join('+')].join('|');
        window.__recutCancelQueued(q1.id); window.__recutCancelQueued(q2.id); window.__recutFilmSvc.set('סרט השירות', ''); // saved: a pending web film left behind opened FREE TV's window in the next test
      }
      out.err = (out.err || '') + (r3.err || '');
      out.err = (r.err || '') + (r2.err || '');
    } catch (e) { out.err = String(e.stack || e); }
    window.__recutUiSim = null;
    return out;
  })()`, true);
  // FREE TV by its UI tree (mapped live 2.12): search → show → episode 3, the list, the player back at 00:00, CATCH UP by channel + time
  res.ftv = await win.webContents.executeJavaScript(`(async () => {
    const B = (x1, y1, x2, y2) => '[' + x1 + ',' + y1 + '][' + x2 + ',' + y2 + ']';
    const MENU = ['חיפוש', 'ראשי', 'ערוצים', 'CATCH UP', 'לוח השידורים', 'סרטים', 'סדרות'];
    const CH = ['10 STARS', 'כאן 11', 'ערוץ 12', 'רשת 13', 'ערוץ 14', 'i24NEWS', 'ערוץ 16'];
    let screen = 'home', mi = 1, q = '', ime = false, ri = -1, row = 0, epI = 0, t = 0, scrub = false, playing = false, ci = 0, cr = 0, cc = 0, chI = 0, keys = [];
    const sim = {
      restart() { screen = 'home'; mi = 1; q = ''; ime = false; ri = -1; row = 0; epI = 0; },
      text(x) { if (screen === 'search' && ime) q = x; },
      ui() {
        const n = [];
        if (screen === 'home') { n.push({ text: 'צפייה', id: 'play_button', bounds: B(1546, 736, 1724, 799), focused: true }); n.push({ text: 'ערוצים ', id: 'oneLineTitle', bounds: B(0, 908, 1752, 954) }); }
        if (screen === 'menu') MENU.forEach((m, i) => { n.push({ text: '', id: 'menu_item', cls: 'ViewGroup', bounds: B(1600, 200 + i * 72, 1896, 272 + i * 72), focused: mi === i }); n.push({ text: m, id: 'title', bounds: B(1700, 220 + i * 72, 1816, 253 + i * 72) }); });
        if (screen === 'search') {
          n.push({ text: q || 'חיפוש', id: 'lb_search_text_editor', cls: 'p', bounds: B(364, 86, 1516, 142), focused: ri < 0 });
          if (q.includes('הופה')) {
            n.push({ text: 'סדרות', id: 'oneLineTitle', bounds: B(20, 232, 1860, 278) });
            ['טיפה טופה', 'הופה היי - הדור הבא', 'המופע של חזי דין'].forEach((x, i) => { n.push({ text: '', id: 'card', cls: 'ViewGroup', bounds: B(1461 - i * 447, 300, 1884 - i * 447, 530), focused: ri === i }); n.push({ text: x, id: 'title', bounds: B(1461 - i * 447, 545, 1884 - i * 447, 578) }); });
            n.push({ text: 'סרטים', id: 'oneLineTitle', bounds: B(20, 655, 1860, 701) });
            n.push({ text: 'הופה בסרט', id: 'title', bounds: B(1461, 968, 1884, 1001) });
          }
        }
        if (screen === 'details') {
          n.push({ text: 'צפייה', id: 'actionButton', cls: 'Button', bounds: B(1607, 534, 1815, 602), focused: row === 0 });
          n.push({ text: 'עונה 1', id: 'actionButton', cls: 'Button', bounds: B(1644, 965, 1820, 1033), focused: row === 1 });
          const first = Math.max(0, epI - 2);
          for (let e = first; e < Math.min(9, first + 4); e++) {
            const x = 1488 - (e - first) * 458;
            if (row === 2 && e === epI) n.push({ text: '', id: 'materialCard', cls: 'CardView', bounds: B(x - 118, 696, x + 332, 956), focused: true });
            n.push({ text: 'פרק ' + (e + 1), id: 'keshetEpisodeTitleText', bounds: B(x, 900, x + 304, 928) });
            n.push({ text: (7 + (e % 3)) + ' דקות', id: 'keshetEpisodeTimeText', bounds: B(x - 90, 900, x - 27, 928) });
          }
        }
        if (screen === 'player') {
          if (scrub || t < 5) { n.push({ text: '0' + Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'), id: 'current_time', bounds: B(112, 892, 228, 932) }); n.push({ text: '', id: 'playback_progress_bar', cls: 'SeekBar', bounds: B(256, 892, 1724, 932), focused: true }); }
          if (playing && t < 5) n.push({ text: 'סיווג צפייה: ', id: 'pictogramTitle', bounds: B(1670, 72, 1860, 120) });
        }
        if (screen === 'cu') { n.push({ text: ' CATCH UP לכל הערוצים', id: 'oneLineTitle', bounds: B(0, 508, 1752, 554) }); n.push({ text: '', id: 'cardContainer', cls: 'ViewGroup', bounds: B(1567 - ci * 194, 578, 1752 - ci * 194, 804), focused: true }); }
        if (screen === 'ch') {
          const st = 6 * 60 + cc * 30 - cr * 0, a = Math.floor(st / 60), b = st % 60, e = st + 30;
          const f = x => String(Math.floor(x / 60) % 24).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0');
          n.push({ text: 'תוכנית ' + cr + '-' + cc, id: 'catalogPreviewViewMovieTitle', bounds: B(940, 87, 1728, 247) });
          n.push({ text: CH[chI], id: 'mainInfoChannelName', bounds: B(1438, 266, 1522, 301) });
          n.push({ text: '‎' + f(st) + ' - ' + f(e), id: 'mainInfoTime', bounds: B(1265, 263, 1422, 304) });
          n.push({ text: 'שודר היום', id: 'oneLineTitle', bounds: B(0, 508, 1752, 554) });
          n.push({ text: '', id: 'cardContainer', cls: 'ViewGroup', bounds: B(1423, 578, 1752, 804), focused: true });
        }
        return { ok: true, nodes: n.map(x => Object.assign({ desc: '', cls: 'TextView' }, x)) };
      },
      keys(ks) {
        for (const k of ks) {
          keys.push(k);
          if (k === 'back') {
            if (screen === 'home') { screen = 'menu'; mi = 1; }
            else if (screen === 'search' && ime) ime = false;
            else if (screen === 'ch') screen = 'cu';
            else if (screen === 'player') { if (scrub) scrub = false; else screen = 'details'; }
            else if (screen !== 'menu') screen = 'home';
            continue;
          }
          if (screen === 'menu') { if (k === 'down') mi = Math.min(MENU.length - 1, mi + 1); if (k === 'up') mi = Math.max(0, mi - 1); if (k === 'ok') { screen = MENU[mi] === 'חיפוש' ? 'search' : MENU[mi] === 'CATCH UP' ? 'cu' : 'home'; ri = -1; ci = 0; } continue; }
          if (screen === 'search') {
            if (ri < 0) { if (k === 'ok') ime = true; if (k === 'down' && !ime && q.includes('הופה')) ri = 0; continue; }
            if (k === 'left') ri = Math.min(2, ri + 1); if (k === 'right') ri = Math.max(0, ri - 1); if (k === 'up') ri = -1;
            if (k === 'ok' && ri === 1) { screen = 'details'; row = 0; epI = 0; }
            continue;
          }
          if (screen === 'details') { if (k === 'down') row = Math.min(2, row + 1); if (k === 'up') row = Math.max(0, row - 1); if (row === 2 && k === 'left') epI = Math.min(8, epI + 1); if (row === 2 && k === 'right') epI = Math.max(0, epI - 1); if (k === 'ok' && row === 2) { screen = 'player'; t = 3; playing = true; scrub = false; } continue; }
          if (screen === 'player') { if (k === 'left') { scrub = true; playing = false; t = Math.max(0, t - 10); } if (k === 'ok' && scrub) { scrub = false; playing = true; } continue; }
          if (screen === 'cu') { if (k === 'left') ci = Math.min(6, ci + 1); if (k === 'right') ci = Math.max(0, ci - 1); if (k === 'ok') { screen = 'ch'; chI = ci; cr = 0; cc = 0; } continue; }
          if (screen === 'ch') { if (k === 'down') cr = Math.min(13, cr + 1); if (k === 'up') cr = Math.max(0, cr - 1); if (k === 'left') cc = Math.min(30, cc + 1); if (k === 'right') cc = Math.max(0, cc - 1); continue; }
        }
        return { ok: true };
      }
    };
    window.__recutUiSim = sim;
    const out = {};
    try {
      const F = window.__recutFtv;
      await F.start('h');
      const r = await F.find('h', 'הופה היי - הדור הבא', 'עונה 1 פרק 3');
      out.ep3 = r.ok ? r.ep + ':' + r.min : r.err;
      out.ready = await F.ready('h', false) && screen === 'player' && t === 0 && scrub;
      sim.keys(['ok']); out.playing = playing && !scrub;
      await F.start('h');
      const l = await F.find('h', 'הופה היי - הדור הבא', 'עונה 1', () => {}, { list: true });
      out.list = l.ok ? l.list.map(x => x.ep).join(',') + '|' + l.list[1].min : l.err;
      await F.start('h');
      const air = new Date(); air.setHours(8, 30, 0, 0);
      const c = await F.catchFind('h', { ch: 'קשת 12', air: +air });
      out.catch = c.ok ? c.tileTitle + '|' + c.min : c.err + ' ' + screen + ' ' + keys.slice(-30).join(' ');
      out.order = [F.order('x', '', true).join(), F.order('y', '', false).join(), F.order('y', 'ftv').join(), F.free({ ch: 'כאן 11' }), F.free({ ch: 'yes TV Drama' }), F.chKey('i24NEWS'), F.chKey('ערוץ 12')].join(' ');
    } catch (e) { out.err = String(e.stack || e); }
    window.__recutUiSim = null;
    return out;
  })()`, true);
  // scheduling a series "when the computer is free": after a pending recording that would overlap it
  res.free = await win.webContents.executeJavaScript(`(() => {
    const T = window.__recutTest, items = T.schedItems(), now = Date.now();
    const keep = items.splice(0);
    items.push({ id: 'fx', title: 'x', status: 'pending', start: now + 10 * 60e3, end: now + 40 * 60e3, chId: 'x' });
    const a = window.__recutFreeSlot({ eps: [1, 2], L: 600 });
    items.splice(0); const b = window.__recutFreeSlot({ eps: [1, 2], L: 600 }); items.push(...keep);
    const days = document.getElementById('vDay').options.length, times = document.getElementById('vTime').options.length;
    return [a > now + 40 * 60e3, b < now + 3 * 60e3, days, times, /^היום · /.test(document.getElementById('vDay').options[0].textContent)].join(',');
  })()`);
  res.bar = await win.webContents.executeJavaScript(`(() => {
    const w = 160, h = 90, n = 60, d = new Uint8Array(w * h * n);
    for (let f = 0; f < n; f++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[f * w * h + y * w + x] = y > 72 ? (f < 21 ? 5 : 120) : 45;
    const a = window.__recutFtvBarEnd({ data: d, w, h, fps: 30 });
    const clean = new Uint8Array(w * h * 10).fill(80);
    // the bar found within 2s (lead) when the window starts before it
    const d2 = new Uint8Array(w * h * 90); for (let f = 0; f < 90; f++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d2[f * w * h + y * w + x] = f < 30 ? 2 : y > 72 ? (f < 51 ? 5 : 120) : 45;
    const lead = window.__recutFtvBarEnd({ data: d2, w, h, fps: 30 }, 2);
    // whole recording at 2/s: episode (110), bright end screen 440-444, black, bar 445-447.5, next episode
    const fps = 2, N = 1000, g = new Uint8Array(w * h * N);
    for (let f = 0; f < N; f++) { const t = f / fps; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[f * w * h + y * w + x] = t >= 440 && t < 444 ? 230 : t >= 444 && t < 445 ? 3 : t >= 445 && t < 447.5 ? (y > 72 ? 12 : 42) : 110; }
    const bars = window.__recutFtvBars({ data: g, w, h, fps }).map(b => b.t0 + ':' + b.end).join(';');
    return [a && a.toFixed(2), window.__recutFtvBarEnd({ data: clean, w, h, fps: 30 }), lead && lead.toFixed(2), bars].join(',');
  })()`);
  // round 2 (Elior 2.12): cut corrections learned only when 3 agree; opening / ending cut; stalls; quality; the whole pass
  res.r2 = await win.webContents.executeJavaScript(`(async () => {
    const C = window.__recutCut, X = window.__recutR2, out = {};
    out.agree = [C.agree([1, 1.5, 1.2]), C.agree([1, 6, 1]), C.agree([0.1, 0.2, 0.1]), C.agree([2, 2])].join();
    let seed = 7; const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const noise = s => { const a = new Int16Array(4000 * s); for (let i = 0; i < a.length; i++) a[i] = (rnd() * 2 - 1) * 12000; return a; };
    const cat = (...p) => { const n = p.reduce((t, x) => t + x.length, 0), o = new Int16Array(n); let k = 0; for (const x of p) { o.set(x, k); k += x.length; } return o; };
    const T = noise(25);
    const fp = a => X.fingerprints(a);
    const p1 = fp(cat(noise(30), T, noise(60))), p2 = fp(cat(noise(50), T, noise(40)));
    const whole = fp(cat(noise(20), T, noise(60))), cut = fp(cat(T.subarray(4000 * 9), noise(80))), none = fp(noise(100));
    const r = x => { const c = X.edgeCheck(x, [p1, p2], false); return c ? (c.strong ? 'S' : 'W') : '-'; };
    out.edge = [r(whole), r(cut), r(none)].join('');
    const t1 = fp(cat(noise(40), T)), t2 = fp(cat(noise(55), T));
    const re = x => { const c = X.edgeCheck(x, [t1, t2], true); return c ? (c.strong ? 'S' : 'W') : '-'; };
    out.edge += '/' + [re(fp(cat(noise(50), T))), re(fp(cat(noise(50), T.subarray(0, 4000 * 14)))), re(fp(noise(70)))].join('');
    const st = X.stallCheck({ freeze: [[100, 106], [200, 210]], frozenAround: [[300, 304]], silence: [[100.5, 106], [300, 304]] }, 600, []);
    const st2 = X.stallCheck({ freeze: [[200, 210]], frozenAround: [], silence: [] }, 600, [[400, 402]]);
    out.stall = st.hard.length + ':' + st.list.map(x => x.kind[0]).join('') + '|' + st2.hard.length + ':' + st2.warn.length;
    const q = []; for (let t = 0; t < 600; t++) q.push({ t, blur: t >= 300 && t < 500 ? 8 : 5, block: 3 });
    const qa = X.qualityCheck({ quality: q }, 600, { q: [{ blur: 5, block: 3 }, { blur: 5.1, block: 3 }] });
    const qb = X.qualityCheck({ quality: q.map(x => ({ t: x.t, blur: 5, block: 3 })) }, 600, { q: [{ blur: 5, block: 3 }, { blur: 5.1, block: 3 }] });
    out.q = qa.hard.length + ':' + qb.hard.length + ':' + qb.warn.length;
    const mprof = { sw: { 1: { yair: 1, dori: 2, sipur: 2, בהקמה: 3 }, 2: { yair: 1, dori: 2, sipur: 3, בהקמה: 2 } }, ew: { 1: { בפרק: 50, הבא: 50, בהקמה: 9 }, 2: { בפרק: 48, הבא: 48, בהקמה: 7 } } };
    const mk = (sw, ew) => X.markCheck(sw, ew, 600, mprof).map(x => x.strong ? 'S' : 'W').join('');
    out.marks = [mk({ yair: 1, בהקמה: 2 }, { בפרק: 552 }), mk({ בהקמה: 2 }, { בהקמה: 590 }), mk({ dori: 1 }, { הבא: 596 })].join('|') + '|' + Object.keys(X.txtWords([{ t: 3, txt: 'una producción de YAIR DORI' }])).join(',');
    // the whole pass on a simulated episode: no findings, then the profile keeps it
    window.__recutPcmSim = (p, t, len) => noise(Math.round(len));
    window.__recutAnSim = () => ({ ok: true, freeze: [], frozenAround: [], silence: [], quality: q.map(x => ({ t: x.t, blur: 5, block: 3 })) });
    const ep = { show: 'סדרת בדיקה ' + Date.now(), S: 1, E: 3 };
    const res = await window.__recutRound2('x.mp4', 'x', ep, 600);
    const prof = await X.PRO.get(X.showKey(ep.show));
    out.pass = res.hard.length + ':' + Object.keys((prof && prof.mid) || {}).join() + ':' + ((prof && prof.q) || []).length;
    window.__recutPcmSim = null; window.__recutAnSim = null;
    return out;
  })()`).catch(e => ({ err: e.message }));
  if (process.env.SHOT) {
    await win.webContents.executeJavaScript(`localStorage.setItem('recutVodPaused', JSON.stringify({ P: { name: 'הדרך של נועה', S: 1, eps: [3, 4, 5], L: 2700 }, at: Date.now() }))`);
    await wait(1800); fs.writeFileSync(require('path').join(__dirname, 'vod-bar.png'), (await win.webContents.capturePage({ x: 0, y: 0, width: 1400, height: 170 })).toPNG());
    await win.webContents.executeJavaScript(`localStorage.removeItem('recutVodPaused')`);
  }
  console.log('VOD', JSON.stringify(res));
  console.log('ERRS', JSON.stringify(errs));
  const secs = res.q.map(x => parseFloat(x.split(' ').pop()));
  // STING+ spells names its own way: matched by words (ג'י-טי = GT, בורוטו = ברוטו), not other shows of the franchise
  const names = await win.webContents.executeJavaScript(`(() => { const m = window.__recutNameMatch; return [m('דרגון בול GT', "דרגון בול ג'י-טי"), m('ברוטו', 'בורוטו'), m('דרגון בול סופר', "דרגון בול ג'י-טי"), m('דרגון בול', "דרגון בול ג'י-טי"), m('Dragon Ball GT', "דרגון בול ג'י-טי", 'Dragon Ball GT'), m('דרגון בול Kai', 'דרגון בול Z קאי'), m('דרגון בול סופר', 'Dragon Ball Super'), m('דרגון בול GT', 'דרגון בול Z קאי')].join(','); })()`).catch(e => 'ERR ' + e.message);
  console.log('NAMES', names);
  const ok = names === 'true,true,false,false,true,true,true,false' && res.ui.kai === 'ok|דרגון בול|דרגון בול Kai|דרגון בול Kai' && JSON.stringify(res.eps) === '[1,4,5,6,7]' && JSON.stringify(res.runs) === '[[1],[4,5,6,7]]' && res.label === '1, 4-7' && res.nextShown && res.q.length === 3 && /עונה 2 פרק 4/.test(res.q[0]) && /פרק 6/.test(res.q[2]) && Math.abs(secs[0] - 50.6) < 1.5 && Math.abs(secs[1] - 49.2) < 1.5 && !errs.length
    && res.rec.ok && res.rec.saved.length === 1 && /פרק 4/.test(res.rec.saved[0]) && JSON.stringify(res.rec.rest) === '[5,6,9]' && res.rec.auto && res.rec.gone && res.rec.btn && res.rec.noBtn && res.rec.split.length === 3 && /פרק 6/.test(res.rec.split[2]) && res.rec.none === 0 && JSON.stringify(res.rec.rest0) === '[4,5,6,9]'
    && res.pauseRes.saved.length === 1 && /פרק 4/.test(res.pauseRes.saved[0]) && JSON.stringify(res.pauseRes.rest) === '[5,6,9]' && res.pauseRes.row && res.pauseRes.busy
    && res.wave && res.pauseRes.bar && res.pauseRes.barGone && res.pauseRes.auto.endPause && res.pauseRes.auto.nowPause && res.pauseRes.auto.resumeOrTell && res.pauseRes.auto.manualStays && res.pauseRes.none === 0 && JSON.stringify(res.pauseRes.rest0) === '[4,5,6,9]' && res.ui && res.ui.ep3 && res.ui.last && res.ui.byDesc && res.ui.list === '1:23,2:23,3:23,4:23,5:23,6:23' && res.logo === '10,290|10.4,289.7|ads|mem' && res.ui.leftover === 'ok' && res.ui.grid === '27,30,30|direct' && res.ui.typed === 'ברוטוברוטו'.slice(0, 5) && /^ok\|החברים שלי\|\d+$/.test(res.ui.fast || '') && /^פרק 4,פרק 5,פרק 6(,שאר ההקלטה)?\|false,true,false(,false)?\|00:5\d/.test(res.band || '') && res.crop === '1440:1080:240:0:4:3|null|1920:800:0:140:' && res.ui.film === 'ok|filmpage|2|92' && res.ui.bsJump === 'ok|חבורת המערב|search' && res.ui.bought === 'ok|95' && res.ui.dub === 'true|לא היה מתורגם - הוקלט מדובב|true' && res.ui.vers === 'חבורת המערב הפרוע (מדובב),חבורת המערב הפרוע (מתורגם)|true' && res.ui.spell === 'ok|ברוטו' && res.ui.yes === 'ok|shorter' && res.ui.filmBtn === '✓ בתור/false|● מקליט עכשיו/עצור|✓ הוקלט/true'
    && res.ftv && res.ftv.ep3 === '3:9' && res.ftv.ready && res.ftv.playing && res.ftv.list === '1,2,3,4,5,6,7,8,9|8' && res.ftv.catch === 'תוכנית 0-5 · ערוץ 12|30' && res.ftv.order === 'ftv,sting sting,ftv ftv true false i24 12' && res.free === 'true,true,8,48,true' && res.bar === '0.70,,1.70,445:440' && res.r2 && res.r2.agree === '1.2,0,0,0' && res.r2.edge === '-SW/-SW' && res.r2.stall === '1:תע|0:1' && res.r2.q === '1:0:0' && res.r2.pass === '0:3:1' && res.r2.marks === '|WW|S|una,producción,yair,dori';
  const ok2 = /^ברוטו - .*3 \(מקור\)\|3\|3\|true\|true$/.test(res.ui.startVod || '') && res.ui.adWatch === 'kept|cut' && res.ui.filmSvc === 'web|web|web|sting+ftv' && res.ui.clash === 'c1,c2,c3' && res.ui.dups === '2,3' && res.ui.backup === 'ok|web|noclips' && res.ui.serSvc === 'web|-' && res.ui.follow === 'סדרת המעקב:2,3|0' && res.ui.gt === 'truefalse' && res.ui.pick === 'sting,web,sting,,,web,|1+3:sting:3|2:web|web:-';
  console.log('UIERR', res.ui.err); if (process.env.DBGRES) console.log('RES', JSON.stringify(res));
  console.log('STARTVOD', res.ui.startVod, 'ADWATCH', res.ui.adWatch, 'FILMSVC', res.ui.filmSvc, 'CLASH', res.ui.clash, 'DUPS', res.ui.dups, 'BACKUP', res.ui.backup, 'SERSVC', res.ui.serSvc, 'PICK', res.ui.pick, 'GT', res.ui.gt, 'KAI', res.ui.kai, 'FOLLOW', res.ui.follow);
  console.log(ok && ok2 ? 'VODTEST OK' : 'VODTEST FAILED');
  app.exit(ok && ok2 ? 0 : 1);
}, 300));
