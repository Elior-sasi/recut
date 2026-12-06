// FREE TV's guide straight from its site (Elior 6.12 - the community grabber returned 0 programmes for every channel):
// every channel the site lists, 14 days back (its catch-up) to 3 days ahead, written as XMLTV for epg-split.mjs.
// The site answers at most 24 hours per call, several channels at once (liveId[] repeated).
// usage: node tools/epg-ftv.mjs guide-ftv.xml
import fs from 'fs';

const out = process.argv[2] || 'guide-ftv.xml';
const API = 'https://web.freetv.tv/api/products';
const get = async u => { for (let k = 0; k < 3; k++) { try { const r = await fetch(u); if (r.ok) return await r.json(); } catch (_) {} await new Promise(r => setTimeout(r, 1500)); } return null; };
const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isoP = t => new Date(t).toISOString().slice(0, 16) + '+0000';
const xt = t => new Date(t).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';

const lives = await get(API + '/lives?platform=BROWSER&maxResults=200');
const chans = ((lives && lives.items) || []).filter(l => l && l.id && l.title && !l.radio && !/כבדי שמיעה|מונגש/.test(l.title));
let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<tv>\n';
for (const c of chans) xml += `<channel id="ftv.${c.id}"><display-name lang="he">${esc(String(c.title).trim())}</display-name></channel>\n`;
const day0 = Math.floor(Date.now() / 86400e3) * 86400e3;
let n = 0;
const seen = new Set();
for (let d = -14; d <= 3; d++) {
  const since = day0 + d * 86400e3;
  for (let i = 0; i < chans.length; i += 10) {
    const ids = chans.slice(i, i + 10).map(c => 'liveId[]=' + c.id).join('&');
    const list = await get(`${API}/lives/programmes?${ids}&since=${encodeURIComponent(isoP(since))}&till=${encodeURIComponent(isoP(since + 86400e3))}&lang=HEB&platform=BROWSER`);
    for (const p of Array.isArray(list) ? list : []) {
      const s = Date.parse(p.since), e = Date.parse(p.till), id = p.live && p.live.id;
      if (!id || !p.title || !isFinite(s) || !isFinite(e) || e <= s || seen.has(id + ':' + s)) continue;
      seen.add(id + ':' + s);
      xml += `<programme start="${xt(s)}" stop="${xt(e)}" channel="ftv.${id}"><title lang="he">${esc(String(p.title).trim())}</title><desc lang="he">${esc(String(p.description || p.lead || '').trim().slice(0, 400))}</desc></programme>\n`;
      n++;
    }
  }
}
fs.writeFileSync(out, xml + '</tv>\n');
console.log('freetv channels', chans.length, 'programmes', n);
