// turns the XMLTV guides made by the iptv-org grabbers into small JSON files Recut can read:
//   out/channels.json            [{ id, name, src }]
//   out/ch/<id>.json             [[startMs, endMs, title, desc], ...]
// usage: node tools/epg-split.mjs out yes:guide-yes.xml ftv:guide-ftv.xml
import fs from 'fs';
import path from 'path';

const [, , outDir, ...inputs] = process.argv;
fs.mkdirSync(path.join(outDir, 'ch'), { recursive: true });
const unesc = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&amp;/g, '&').trim();
const xmltvTime = t => { // 20261129203000 +0200
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\s*([+-]\d{2})(\d{2})?/.exec(t || '');
  if (!m) return NaN;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const off = (+m[7]) * 60 + Math.sign(+m[7] || 1) * (+(m[8] || 0));
  return utc - off * 60000;
};
const channels = [];
let total = 0;
for (const spec of inputs) {
  const [src, file] = spec.split(':');
  if (!fs.existsSync(file)) { console.warn('missing', file); continue; }
  const xml = fs.readFileSync(file, 'utf8');
  const names = {};
  for (const m of xml.matchAll(/<channel id="([^"]+)">([\s\S]*?)<\/channel>/g)) {
    const dn = /<display-name[^>]*>([\s\S]*?)<\/display-name>/.exec(m[2]);
    names[m[1]] = unesc(dn ? dn[1] : m[1]);
  }
  const progs = {};
  for (const m of xml.matchAll(/<programme([^>]*)>([\s\S]*?)<\/programme>/g)) {
    const a = m[1];
    const ch = (/channel="([^"]+)"/.exec(a) || [])[1];
    const start = xmltvTime((/start="([^"]+)"/.exec(a) || [])[1]);
    const stop = xmltvTime((/stop="([^"]+)"/.exec(a) || [])[1]);
    const title = unesc((/<title[^>]*>([\s\S]*?)<\/title>/.exec(m[2]) || [])[1]);
    const desc = unesc((/<desc[^>]*>([\s\S]*?)<\/desc>/.exec(m[2]) || [])[1]).slice(0, 400);
    if (!ch || !title || !isFinite(start) || !isFinite(stop)) continue;
    (progs[ch] = progs[ch] || []).push([start, stop, title, desc]);
  }
  for (const [xid, list] of Object.entries(progs)) {
    // the ids were set to "<src>.<site_id>" before grabbing; Recut uses the site's own ids
    const siteId = xid.replace(/^[a-z]+\./, '');
    const id = src === 'yes' ? siteId : src + ':' + siteId;
    list.sort((x, y) => x[0] - y[0]);
    // keep the past 15 days from the previous run (the guide offers 14 back) (sources give only today and on), new data wins where they overlap
    const file = path.join(outDir, 'ch', id.replace(/[^\w:-]/g, '_').replace(':', '-') + '.json');
    let old = [];
    try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    const from = list.length ? list[0][0] : Infinity, keepAfter = Date.now() - 15 * 86400e3;
    const merged = old.filter(p => p[0] < from && p[1] > keepAfter).concat(list);
    fs.writeFileSync(file, JSON.stringify(merged));
    channels.push({ id, name: names[xid] || siteId, src });
    total += merged.length;
  }
}
fs.writeFileSync(path.join(outDir, 'channels.json'), JSON.stringify({ updated: Date.now(), channels }));
console.log('channels', channels.length, 'programmes', total);
if (!channels.length) process.exit(1);
