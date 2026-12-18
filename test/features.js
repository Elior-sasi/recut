// Pure-logic tests for ad evidence, export integrity, library and alerts.
// Run with: node test/features.js
const assert = require('assert');
const F = require('../app/features.js');

const levels = [];
for (let t = 0; t < 180; t++) levels.push({ t, db: t >= 60 && t < 120 ? -12 : -24 });
const loud = F.loudnessRuns(levels);
assert.strictEqual(Math.round(loud.median), -24);
assert.strictEqual(loud.runs.length, 1);
assert.deepStrictEqual([loud.runs[0].s, loud.runs[0].e], [60, 120]);

const pieces = [
  { s: 0, e: 60, ad: false },
  { s: 60, e: 90, ad: true },
  { s: 90, e: 120, ad: true },
  { s: 120, e: 180, ad: false }
];
const scored = F.scoreAdPieces(pieces, {
  loudnessRuns: loud.runs,
  blacks: [[59.8, 60.2], [89.8, 90.2], [119.8, 120.2]],
  silences: [[59.7, 60.3], [89.7, 90.3], [119.7, 120.3]],
  logoCoverage: (s, e) => s >= 60 && e <= 120 ? 0 : 0.9
});
assert.ok(scored[1].ad && scored[2].ad);
assert.ok(scored[1].reasons.some(x => x.includes('עוצמת קול')));
assert.ok(scored[1].reasons.some(x => x.includes('לוגו')));
assert.ok(scored[2].reasons.some(x => x.includes('חזרה מההפסקה')));
const runs = F.adReviewRuns(scored);
assert.strictEqual(runs.length, 1);
assert.deepStrictEqual([runs[0].s, runs[0].e, runs[0].confidence], [60, 120, 'high']);

// Logo staying on screen protects programme content even if it is loud.
const protectedPiece = F.scoreAdPieces([{ s: 0, e: 60, ad: true }], {
  loudnessRuns: [{ s: 0, e: 60, delta: 9 }],
  logoCoverage: () => 0.9
})[0];
assert.strictEqual(protectedPiece.ad, false);

const jumpLevels = [];
for (let t = 0; t < 60; t++) jumpLevels.push({ t, db: t < 30 ? -28 : -12 });
const jumps = F.audioJumps(jumpLevels);
assert.strictEqual(jumps.length, 1);
assert.strictEqual(jumps[0].t, 30);
assert.ok(jumps[0].delta >= 15);

const report = F.integrityReport({
  dur: 600, hasAudio: true, blk: 12, sil: 25, silMax: 25,
  blacks: [{ s: 100, e: 112 }], silences: [{ s: 200, e: 225 }], jumps
});
assert.strictEqual(report.ok, true);
assert.strictEqual(report.warn.length, 3);
assert.ok(report.summary.includes('קפיצת קול'));

const broken = F.integrityReport({ dur: 600, hasAudio: true, blk: 300, sil: 400, silMax: 120 });
assert.strictEqual(broken.ok, false);
assert.ok(broken.hard.length >= 2);

const lib = F.libraryEntries({
  have: { 'בורוטו|1|2': 1700000000000 },
  items: [
    { title: 'בורוטו - עונה 1 פרק 3', status: 'done', start: 1700000100000 },
    { title: 'סדרה אחרת - עונה 2 פרק 1', status: 'failed', start: 1700000200000, note: 'כרטיס הלכידה לא הגיב' }
  ],
  raws: [{ name: 'בורוטו - עונה 1 פרק 3.mp4', used: false, t: 1700000300000 }],
  files: [{ rel: 'בורוטו/עונה 1/פרק 2.mp4', t: 1700000400000, size: 123 }],
  drive: [{ name: 'פרק 2.mp4', path: 'C:/Recut/בורוטו/עונה 1/פרק 2.mp4', status: 'done', t: 1700000500000 }],
  checks: [{ name: 'בורוטו - עונה 1 פרק 2.mp4', ok: true, report: 'תקין', t: 1700000600000 }]
});
assert.strictEqual(F.filterLibrary(lib, 'בורוטו', 'all').length, 2);
assert.strictEqual(F.filterLibrary(lib, '', 'drive').length, 1);
assert.strictEqual(F.filterLibrary(lib, '', 'recorded').length, 1);
assert.strictEqual(F.filterLibrary(lib, '', 'problem').length, 1);
assert.strictEqual(lib.find(e => e.E === 2).check, 'תקין');

const first = F.alertDecision({}, { kind: 'capture', id: 'item1' }, 1000);
const second = F.alertDecision(first.seen, { kind: 'capture', id: 'item1' }, 2000);
const later = F.alertDecision(first.seen, { kind: 'capture', id: 'item1' }, 1000 + 11 * 60e3);
assert.deepStrictEqual([first.send, second.send, later.send], [true, false, true]);

console.log('FEATURES OK');
