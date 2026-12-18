/* Recut feature logic shared by the page and Node tests.
   1) ad-break evidence, 2) export integrity report, 4) episode library,
   5) immediate-alert de-duplication. No subtitle matching here. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.RecutFeatures = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const num = (v, d = 0) => Number.isFinite(+v) ? +v : d;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const median = values => {
    const a = (values || []).filter(Number.isFinite).sort((x, y) => x - y);
    if (!a.length) return null;
    const m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  const normText = value => String(value || '')
    .replace(/[\u0591-\u05c7"'׳״`]/g, '')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const fmtClock = sec => {
    sec = Math.max(0, Math.round(num(sec)));
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
  };
  const fmtDur = sec => {
    sec = Math.max(0, Math.round(num(sec)));
    if (sec < 60) return sec + ' שנ׳';
    if (sec < 3600) return Math.round(sec / 60 * 10) / 10 + ' דק׳';
    return Math.round(sec / 360) / 10 + ' שעות';
  };

  function parseEpisodeName(name) {
    const base = String(name || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, '').replace(/ \(\d+\)$/, '');
    let m = /^(.+?) - עונה (\d+) פרק (\d+)(?: - (.+))?$/.exec(base) ||
      /^(.+?) - S(\d+)E(\d+)(?: - (.+))?$/i.exec(base);
    if (m) return { show: m[1].trim(), S: +m[2], E: +m[3], epName: (m[4] || '').trim() };
    m = /^(.+?)\/עונה (\d+)\/פרק (\d+)(?: - (.+))?$/.exec(String(name || '').replace(/\\/g, '/').replace(/\.[^.]+$/, ''));
    return m ? { show: m[1].split('/').pop().trim(), S: +m[2], E: +m[3], epName: (m[4] || '').trim() } : null;
  }
  const episodeKey = ep => ep ? normText(ep.show) + '|' + (+ep.S || 1) + '|' + (+ep.E || 0) : '';

  /* ---------- 1: ad breaks ---------- */
  // levels: [{t, db}] about once a second. A sustained level far from the
  // programme median is evidence, never proof on its own.
  function loudnessRuns(levels, opts = {}) {
    const rows = (levels || []).map(x => ({ t: num(x.t), db: num(x.db, -120) }))
      .filter(x => x.db > -119).sort((a, b) => a.t - b.t);
    if (rows.length < 20) return { median: median(rows.map(x => x.db)), runs: [] };
    const base = median(rows.map(x => x.db));
    const minDelta = opts.minDelta == null ? 6 : opts.minDelta;
    const minSec = opts.minSec == null ? 8 : opts.minSec;
    const runs = [];
    let cur = null;
    const close = end => {
      if (!cur) return;
      cur.e = end;
      if (cur.e - cur.s >= minSec) {
        cur.db = median(cur.values);
        cur.delta = cur.db - base;
        delete cur.values;
        runs.push(cur);
      }
      cur = null;
    };
    for (const row of rows) {
      const delta = row.db - base;
      const side = delta >= minDelta ? 'loud' : delta <= -minDelta ? 'quiet' : '';
      if (!side) { close(row.t); continue; }
      if (cur && (cur.side !== side || row.t - cur.last > 2.5)) close(cur.last + 1);
      if (!cur) cur = { s: row.t, e: row.t + 1, last: row.t, side, values: [] };
      cur.last = row.t; cur.e = row.t + 1; cur.values.push(row.db);
    }
    close(rows[rows.length - 1].t + 1);
    return { median: base, runs };
  }

  function overlap(a, b, c, d) { return Math.max(0, Math.min(b, d) - Math.max(a, c)); }

  // Score each piece between black/silence transitions. Existing short-piece
  // and logo rules stay in charge; loudness and a clear return strengthen or
  // weaken the proposal and explain it. Nothing is cut here: the caller marks
  // pieces for Elior's approval.
  function scoreAdPieces(pieces, signals = {}) {
    const loud = signals.loudnessRuns || [];
    const blacks = signals.blacks || [];
    const silences = signals.silences || [];
    const logo = typeof signals.logoCoverage === 'function' ? signals.logoCoverage : null;
    const out = (pieces || []).map((pc, i) => {
      const p = { ...pc, reasons: [...(pc.reasons || [])], score: num(pc.score) };
      const len = Math.max(0, p.e - p.s);
      if (p.ad) { p.score += 2; p.reasons.push('רצף קטעים קצרים בין מעברים שחורים'); }
      const loudHit = loud.map(r => ({ r, ov: overlap(p.s, p.e, r.s, r.e) }))
        .sort((a, b) => b.ov - a.ov)[0];
      if (loudHit && len && loudHit.ov / len >= 0.55) {
        p.score += 2;
        p.loudnessDelta = loudHit.r.delta;
        p.reasons.push('עוצמת קול ' + (loudHit.r.delta > 0 ? 'גבוהה' : 'נמוכה') +
          ' מהתוכנית בכ־' + Math.abs(Math.round(loudHit.r.delta)) + 'dB');
        if (!p.ad && len <= 300 && loudHit.r.e - loudHit.r.s >= 20) p.candidate = true;
      }
      if (logo) {
        const cov = logo(p.s, p.e);
        if (cov != null) {
          p.logoCoverage = cov;
          if (cov <= 0.15 && len <= 300) {
            p.ad = true; p.score += 3; p.reasons.push('לוגו הערוץ נעלם');
          } else if (cov >= 0.6) {
            p.ad = false; p.score -= 4; p.reasons.push('לוגו הערוץ נשאר על המסך');
          }
        }
      }
      const edge = t => blacks.some(([a, b]) => Math.abs((a + b) / 2 - t) <= 2) &&
        silences.some(([a, b]) => a < t + 1 && b > t - 1);
      if (p.ad && i + 1 < pieces.length && edge(p.e)) {
        p.score += 1; p.returnAt = p.e; p.reasons.push('חזרה מהפסקה: שחור ושקט בסוף');
      }
      if (p.ad && i > 0 && edge(p.s)) {
        p.score += 1; p.reasons.push('תחילת הפסקה: שחור ושקט');
      }
      if (p.candidate && (p.logoCoverage != null && p.logoCoverage <= 0.15 || edge(p.s) || edge(p.e))) p.ad = true;
      p.confidence = !p.ad && !p.candidate ? 'programme' : p.score >= 5 ? 'high' : p.score >= 3 ? 'medium' : 'low';
      p.reasons = [...new Set(p.reasons)];
      return p;
    });
    // A return is stronger when the next piece looks like the programme again:
    // logo back, or loudness back near the median (not in a loudness run).
    for (let i = 0; i + 1 < out.length; i++) {
      const p = out[i], next = out[i + 1];
      if (!p.ad || next.ad) continue;
      const logoBack = next.logoCoverage != null && next.logoCoverage >= 0.6;
      const soundBack = !loud.some(r => overlap(next.s, next.e, r.s, r.e) > Math.min(10, (next.e - next.s) * 0.5));
      if (logoBack || soundBack) {
        p.returnAt = p.e;
        p.score += logoBack ? 2 : 1;
        p.reasons.push(logoBack ? 'החזרה מההפסקה: הלוגו חזר' : 'החזרה מההפסקה: עוצמת הקול חזרה לרמה הרגילה');
        p.confidence = p.score >= 5 ? 'high' : p.score >= 3 ? 'medium' : 'low';
      }
    }
    return out;
  }

  function adReviewRuns(pieces) {
    const runs = [];
    for (const p of pieces || []) {
      if (!p.ad && !p.candidate) continue;
      const last = runs[runs.length - 1];
      if (last && Math.abs(last.e - p.s) <= 0.1) {
        last.e = p.e; last.pieces.push(p);
        last.score = Math.max(last.score, p.score || 0);
        last.reasons = [...new Set(last.reasons.concat(p.reasons || []))];
        last.returnAt = p.returnAt || last.returnAt; last.approved = last.approved && !!p.ad;
      } else {
        runs.push({ s: p.s, e: p.e, approved: !!p.ad, pieces: [p], score: p.score || 0,
          reasons: [...(p.reasons || [])], returnAt: p.returnAt || null });
      }
    }
    for (const r of runs) r.confidence = r.score >= 5 ? 'high' : r.score >= 3 ? 'medium' : 'low';
    return runs;
  }

  /* ---------- 2: export integrity ---------- */
  function audioJumps(levels, opts = {}) {
    const rows = (levels || []).map(x => ({ t: num(x.t), db: clamp(num(x.db, -90), -90, 6) }))
      .sort((a, b) => a.t - b.t);
    const threshold = opts.threshold == null ? 12 : opts.threshold;
    const win = opts.window == null ? 5 : opts.window;
    const jumps = [];
    for (let i = win; i + win <= rows.length; i++) {
      const before = median(rows.slice(i - win, i).map(x => x.db));
      const after = median(rows.slice(i, i + win).map(x => x.db));
      const delta = after - before;
      if (Math.abs(delta) < threshold) continue;
      const t = rows[i].t;
      const last = jumps[jumps.length - 1];
      if (last && t - last.t <= win) {
        if (Math.abs(delta) > Math.abs(last.delta)) Object.assign(last, { t, before, after, delta });
      } else jumps.push({ t, before, after, delta });
    }
    // The median windows notice a step a few seconds early; refine to the
    // largest one-second change around it so the report points at the join.
    for (const jump of jumps) {
      let best = null;
      for (let i = 1; i < rows.length; i++) {
        if (Math.abs(rows[i].t - jump.t) > win) continue;
        const delta = rows[i].db - rows[i - 1].db;
        if (!best || Math.abs(delta) > Math.abs(best.delta)) best = { t: rows[i].t, delta };
      }
      if (best && Math.sign(best.delta) === Math.sign(jump.delta)) jump.t = best.t;
    }
    return jumps;
  }

  function integrityReport(check, opts = {}) {
    const r = check || {};
    const dur = num(r.dur);
    const blacks = (r.blacks || []).map(x => Array.isArray(x) ? { s: x[0], e: x[1] } : x)
      .filter(x => num(x.e) > num(x.s)).sort((a, b) => a.s - b.s);
    const silences = (r.silences || []).map(x => Array.isArray(x) ? { s: x[0], e: x[1] } : x)
      .filter(x => num(x.e) > num(x.s)).sort((a, b) => a.s - b.s);
    const jumps = r.jumps || audioJumps(r.levels || []);
    const blk = r.blk == null ? blacks.reduce((n, x) => n + x.e - x.s, 0) : num(r.blk);
    const sil = r.sil == null ? silences.reduce((n, x) => n + x.e - x.s, 0) : num(r.sil);
    const silMax = r.silMax == null ? Math.max(0, ...silences.map(x => x.e - x.s)) : num(r.silMax);
    const hard = [], warn = [], lines = [];
    if (!dur) hard.push('לא הצלחתי לקרוא את אורך הקובץ');
    if (r.hasAudio === false || (dur && sil > dur * 0.5) || silMax > 90) {
      hard.push('בלי קול' + (r.hasAudio === false ? '' : ' (' + fmtDur(sil) + ' שקט)'));
    }
    if (dur && blk > dur * 0.4) hard.push('מסך שחור (' + fmtDur(blk) + ')');
    const expected = num(opts.expected);
    if (expected && dur && dur < expected * 0.85) {
      hard.push('קצר מדי (' + Math.round(dur / 60) + ' מתוך ' + Math.round(expected / 60) + ' דק׳)');
    }
    const longBlack = blacks.filter(x => x.e - x.s >= 8 && !(x.s < 2 || x.e > dur - 2));
    if (longBlack.length && !hard.some(x => x.startsWith('מסך שחור'))) {
      warn.push('שחור ארוך ב־' + longBlack.slice(0, 3).map(x => fmtClock(x.s) + ' (' + fmtDur(x.e - x.s) + ')').join(', '));
    }
    const longSil = silences.filter(x => x.e - x.s >= 20 && x.e - x.s <= 90 && !(x.s < 2 || x.e > dur - 2));
    if (longSil.length && !hard.some(x => x.startsWith('בלי קול'))) {
      warn.push('שקט ארוך ב־' + longSil.slice(0, 3).map(x => fmtClock(x.s) + ' (' + fmtDur(x.e - x.s) + ')').join(', '));
    }
    if (jumps.length) {
      warn.push('קפיצת קול ב־' + jumps.slice(0, 3).map(x =>
        fmtClock(x.t) + ' (' + (x.delta > 0 ? '+' : '') + Math.round(x.delta) + 'dB)').join(', '));
    }
    if (r.peak != null && num(r.peak) > -0.3) warn.push('הקול מגיע כמעט לחיתוך (' + Math.round(num(r.peak) * 10) / 10 + 'dB)');
    lines.push('אורך ' + fmtClock(dur));
    lines.push(blacks.length ? 'שחור: ' + fmtDur(blk) + ' ב־' + blacks.length + ' קטעים' : 'שחור: לא נמצא קטע ארוך');
    lines.push(silences.length ? 'שקט: ' + fmtDur(sil) + ', הארוך ' + fmtDur(silMax) : 'שקט: לא נמצא קטע ארוך');
    lines.push(jumps.length ? 'קפיצות קול: ' + jumps.length : 'קפיצות קול: לא נמצאו');
    const ok = !hard.length;
    return {
      ok, hard, warn, lines, dur, blk, sil, silMax, blacks, silences, jumps,
      summary: hard.length ? hard.join(', ') : warn.length ? 'לבדיקה: ' + warn.join(' · ') : 'תקין · ' + lines.join(' · ')
    };
  }

  /* ---------- 4: episode library ---------- */
  function libraryEntries(input = {}) {
    const map = new Map();
    const get = (key, seed) => {
      if (!map.has(key)) map.set(key, {
        key, title: seed.title || '', show: seed.show || '', S: seed.S || null, E: seed.E || null,
        epName: seed.epName || '', recorded: false, cut: false, drive: 'unknown',
        status: '', note: '', t: 0, size: 0, path: '', check: ''
      });
      const e = map.get(key);
      for (const k of ['title', 'show', 'epName', 'path']) if (!e[k] && seed[k]) e[k] = seed[k];
      if (seed.S && !e.S) e.S = seed.S;
      if (seed.E && !e.E) e.E = seed.E;
      return e;
    };
    const keyFor = (name, ep) => ep ? 'ep|' + episodeKey(ep) : 'file|' + normText(String(name || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, ''));
    const seedFor = (name, ep) => ep ? {
      title: ep.show + ' - עונה ' + ep.S + ' פרק ' + ep.E + (ep.epName ? ' - ' + ep.epName : ''),
      show: ep.show, S: ep.S, E: ep.E, epName: ep.epName
    } : { title: String(name || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, ''), show: String(name || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, '') };

    for (const [key, t] of Object.entries(input.have || {})) {
      const parts = key.split('|');
      if (parts.length < 3) continue;
      const ep = { show: parts.slice(0, -2).join('|'), S: +parts[parts.length - 2], E: +parts[parts.length - 1] };
      const e = get('ep|' + episodeKey(ep), seedFor('', ep));
      e.recorded = true; e.cut = true; e.t = Math.max(e.t, num(t) > 1e11 ? num(t) : 0);
    }
    for (const item of input.items || []) {
      const expand = item.type === 'vod' && item.vod && Array.isArray(item.vod.eps)
        ? item.vod.eps.map(E => ({ name: item.vod.name + ' - עונה ' + (item.vod.S || 1) + ' פרק ' + E + '.mp4' }))
        : [{ name: item.title || '' }];
      for (const x of expand) {
        const ep = parseEpisodeName(x.name);
        const e = get(keyFor(x.name, ep), seedFor(x.name, ep));
        e.t = Math.max(e.t, num(item.start));
        if (['recording', 'starting'].includes(item.status)) e.status = 'מקליט עכשיו';
        else if (item.status === 'pending') e.status = e.status || 'מתוזמן';
        else if (item.status === 'done') { e.recorded = true; e.status = e.cut ? e.status : 'הוקלט, מחכה לחיתוך'; }
        else if (['failed', 'missed'].includes(item.status)) {
          e.status = item.status === 'missed' ? 'פוספס' : 'נכשל';
          e.note = item.note || e.note;
        }
        if (item.note && !e.note && ['failed', 'missed'].includes(item.status)) e.note = item.note;
      }
    }
    for (const raw of input.raws || []) {
      const ep = parseEpisodeName(raw.name);
      const e = get(keyFor(raw.name, ep), seedFor(raw.name, ep));
      e.recorded = true; e.t = Math.max(e.t, num(raw.t)); e.size = Math.max(e.size, num(raw.size));
      if (raw.used) e.cut = true;
      if (!e.status) e.status = raw.used ? 'נחתך' : 'הוקלט, מחכה לחיתוך';
    }
    for (const file of input.files || []) {
      const rel = file.rel || file.name || '';
      const ep = parseEpisodeName(rel) || parseEpisodeName(file.name);
      const e = get(keyFor(rel, ep), { ...seedFor(rel, ep), path: rel });
      e.recorded = true; e.cut = true; e.path = rel;
      e.t = Math.max(e.t, num(file.t)); e.size = Math.max(e.size, num(file.size));
      if (!e.status || /מחכה/.test(e.status)) e.status = 'נחתך ונשמר';
    }
    for (const q of input.queue || []) {
      const ep = parseEpisodeName(q.name);
      const e = get(keyFor(q.name, ep), seedFor(q.name, ep));
      e.recorded = true;
      if (q.status === 'done') e.cut = true;
      e.status = q.status === 'encoding' ? 'נחתך עכשיו' : q.status === 'error' ? 'החיתוך נכשל' :
        q.status === 'pending' ? 'מחכה לחיתוך' : e.status;
      if (q.err) e.note = q.err;
    }
    const driveRank = { unknown: 0, gone: 1, stopped: 2, failed: 3, queued: 4, uploading: 5, done: 6 };
    for (const d of input.drive || []) {
      const rel = String(d.path || d.name || '').replace(/\\/g, '/');
      const ep = parseEpisodeName(rel) || parseEpisodeName(d.name);
      const e = get(keyFor(rel, ep), seedFor(d.name || rel, ep));
      e.recorded = true; e.cut = true; e.t = Math.max(e.t, num(d.t));
      const st = d.status || 'unknown';
      if ((driveRank[st] || 0) >= (driveRank[e.drive] || 0)) e.drive = st;
      if (st === 'failed' && d.err) e.note = d.err;
    }
    for (const c of input.checks || []) {
      const ep = parseEpisodeName(c.name);
      if (!ep && !c.name) continue;
      const e = get(keyFor(c.name, ep), seedFor(c.name, ep));
      if (num(c.t) >= num(e.checkT)) {
        e.checkT = num(c.t);
        e.check = c.report || c.why || (c.ok ? 'תקין' : 'לבדיקה');
        e.checkOk = c.ok !== false;
      }
    }
    const driveText = { done: 'ב־Drive', uploading: 'עולה ל־Drive', queued: 'ממתין ל־Drive',
      failed: 'ההעלאה ל־Drive נכשלה', stopped: 'ההעלאה ל־Drive נעצרה', gone: 'הקובץ נמחק לפני ההעלאה', unknown: 'Drive: לא ידוע' };
    return [...map.values()].map(e => {
      if (!e.status) e.status = e.cut ? 'נחתך ונשמר' : e.recorded ? 'הוקלט' : 'מתוזמן';
      e.driveText = driveText[e.drive] || driveText.unknown;
      e.search = normText([e.title, e.show, e.epName, e.path, e.status, e.driveText].join(' '));
      delete e.checkT;
      return e;
    }).sort((a, b) => (b.t - a.t) || a.title.localeCompare(b.title, 'he'));
  }

  function filterLibrary(entries, query, filter) {
    const q = normText(query);
    return (entries || []).filter(e => {
      if (q && !e.search.includes(q)) return false;
      if (!filter || filter === 'all') return true;
      if (filter === 'recorded') return e.recorded && !e.cut;
      if (filter === 'cut') return e.cut && e.drive !== 'done';
      if (filter === 'drive') return e.drive === 'done';
      if (filter === 'problem') return /נכשל|פוספס/.test(e.status) || e.drive === 'failed' || e.checkOk === false;
      if (filter === 'waiting') return /מתוזמן|מחכה|מקליט/.test(e.status) || ['queued', 'uploading'].includes(e.drive);
      return true;
    });
  }

  /* ---------- 5: immediate alerts ---------- */
  function alertDecision(previous, alert, now = Date.now(), cooldownMs = 10 * 60e3) {
    const key = [alert.kind || 'alert', alert.id || normText(alert.title), alert.day || ''].join('|');
    const seen = { ...(previous || {}) };
    for (const k of Object.keys(seen)) if (now - seen[k] > 14 * 86400e3) delete seen[k];
    if (seen[key] && now - seen[key] < cooldownMs) return { send: false, key, seen };
    seen[key] = now;
    return { send: true, key, seen };
  }

  return {
    normText, fmtClock, fmtDur, parseEpisodeName, episodeKey,
    loudnessRuns, scoreAdPieces, adReviewRuns,
    audioJumps, integrityReport,
    libraryEntries, filterLibrary, alertDecision
  };
});
