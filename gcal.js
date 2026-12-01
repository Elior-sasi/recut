// Recut - scheduled recordings in Elior's Google Calendar (feature 5, Elior 1.12).
// Signs in with his own Google Cloud project: by default Calio's iOS OAuth client (public, no secret, PKCE) whose
// redirect is a custom scheme Windows hands to Recut (second-instance argv); if Google refuses that, a "Desktop app"
// client id + secret typed in settings is used with a loopback redirect instead. Events go to a calendar named "Recut".
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const IOS_CLIENT = '871039096659-vg5cq2lfd9g170rd212m40bljvjcuqgh.apps.googleusercontent.com';
const IOS_SCHEME = IOS_CLIENT.split('.').reverse().join('.');
const SCOPE = 'https://www.googleapis.com/auth/calendar';

function create({ app, shell, safeStorage, readJson, writeJson, notify }) {
  let st = readJson('gcal.json', {}); // {client:{id,secret}, rt (encrypted), enc, calId, map:{itemId:{ev,h}}, email}
  const save = () => writeJson('gcal.json', st);
  let at = null, atUntil = 0, pending = null;

  const enc = s => safeStorage.isEncryptionAvailable() ? { v: safeStorage.encryptString(s).toString('base64'), enc: true } : { v: s, enc: false };
  const dec = () => { try { return st.rt ? (st.enc ? safeStorage.decryptString(Buffer.from(st.rt, 'base64')) : st.rt) : ''; } catch (_) { return ''; } };

  function req(method, url, { form, json, token } = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const body = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : null;
      const headers = {};
      if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      if (json) headers['Content-Type'] = 'application/json';
      if (body) headers['Content-Length'] = Buffer.byteLength(body);
      if (token) headers.Authorization = 'Bearer ' + token;
      const r = https.request({ method, hostname: u.hostname, path: u.pathname + u.search, headers, timeout: 20000 }, rs => {
        const ch = []; rs.on('data', c => ch.push(c));
        rs.on('end', () => { const t = Buffer.concat(ch).toString(); let j = null; try { j = t ? JSON.parse(t) : {}; } catch (_) { j = { raw: t }; } resolve({ status: rs.statusCode, j }); });
      });
      r.on('error', reject); r.on('timeout', () => r.destroy(new Error('timeout')));
      if (body) r.write(body); r.end();
    });
  }

  const client = () => (st.client && st.client.id) ? st.client : { id: IOS_CLIENT };

  // sign in: browser → Google → code → tokens
  async function connect() {
    const cl = client(), verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url'), state = crypto.randomBytes(12).toString('hex');
    let redirect, server = null;
    const got = new Promise((resolve, reject) => { pending = { state, resolve, reject }; setTimeout(() => reject(new Error('לא התקבל אישור מ-Google תוך 5 דקות')), 300000); });
    if (cl.secret) { // desktop client: loopback
      server = http.createServer((q, s) => {
        const u = new URL(q.url, 'http://127.0.0.1');
        s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        s.end('<!doctype html><html dir="rtl" lang="he"><meta charset="utf-8"><body style="font:20px system-ui;padding:40px">Recut חובר ליומן. אפשר לסגור את הלשונית.</body></html>');
        handleUrl(u.toString());
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      redirect = 'http://127.0.0.1:' + server.address().port;
    } else {
      try { app.setAsDefaultProtocolClient(IOS_SCHEME); } catch (_) {}
      redirect = IOS_SCHEME + ':/oauthredirect';
    }
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: cl.id, redirect_uri: redirect, response_type: 'code', scope: SCOPE + ' email', state,
      code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent'
    });
    shell.openExternal(url);
    try {
      const code = await got;
      const form = { code, client_id: cl.id, redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier };
      if (cl.secret) form.client_secret = cl.secret;
      const r = await req('POST', 'https://oauth2.googleapis.com/token', { form });
      if (r.status !== 200 || !r.j.refresh_token) throw new Error((r.j && (r.j.error_description || r.j.error)) || ('Google ' + r.status));
      const e = enc(r.j.refresh_token); st.rt = e.v; st.enc = e.enc; at = r.j.access_token; atUntil = Date.now() + (r.j.expires_in - 60) * 1000;
      try { const me = await req('GET', 'https://www.googleapis.com/oauth2/v3/userinfo', { token: at }); st.email = me.j && me.j.email || ''; } catch (_) {}
      st.map = {}; st.calId = ''; save();
      return { ok: true, email: st.email || '' };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
    finally { pending = null; if (server) server.close(); }
  }
  // the redirect: custom scheme (argv of a second Recut launch) or loopback
  function handleUrl(s) {
    if (!pending || !s) return false;
    let u; try { u = new URL(s); } catch (_) { return false; }
    const code = u.searchParams.get('code'), err = u.searchParams.get('error');
    if (u.searchParams.get('state') !== pending.state) return false;
    if (err) pending.reject(new Error(err === 'access_denied' ? 'הגישה ליומן לא אושרה' : err)); else if (code) pending.resolve(code);
    return true;
  }
  function handleArgv(argv) { const s = (argv || []).find(a => String(a).startsWith(IOS_SCHEME + ':')); return s ? handleUrl(s) : false; }

  async function token() {
    if (at && Date.now() < atUntil) return at;
    const rt = dec(); if (!rt) throw new Error('not connected');
    const cl = client(), form = { refresh_token: rt, client_id: cl.id, grant_type: 'refresh_token' };
    if (cl.secret) form.client_secret = cl.secret;
    const r = await req('POST', 'https://oauth2.googleapis.com/token', { form });
    if (r.status !== 200) { if (r.j && r.j.error === 'invalid_grant') { st.rt = ''; save(); notify('Recut - היומן התנתק', 'צריך להתחבר שוב ליומן Google (הגדרות).'); } throw new Error((r.j && r.j.error) || ('Google ' + r.status)); }
    at = r.j.access_token; atUntil = Date.now() + (r.j.expires_in - 60) * 1000; return at;
  }
  const API = 'https://www.googleapis.com/calendar/v3';
  async function calId(t) {
    if (st.calId) return st.calId;
    const list = await req('GET', API + '/users/me/calendarList?maxResults=250', { token: t });
    const found = list.j && (list.j.items || []).find(c => c.summary === 'Recut');
    if (found) { st.calId = found.id; save(); return st.calId; }
    const r = await req('POST', API + '/calendars', { token: t, json: { summary: 'Recut', description: 'הקלטות מתוזמנות של Recut', timeZone: 'Asia/Jerusalem' } });
    if (r.status >= 300) throw new Error((r.j && r.j.error && r.j.error.message) || ('Google ' + r.status));
    st.calId = r.j.id; save(); return st.calId;
  }

  // the page sends the schedule; one event per item, updated when it changes, removed when the item is gone
  let busy = false, again = null;
  async function sync(items) {
    if (!dec()) return { ok: false, err: 'not connected' };
    if (busy) { again = items; return { ok: true, queued: true }; }
    busy = true;
    try {
      const t = await token(), cid = await calId(t);
      st.map = st.map || {};
      const seen = new Set();
      for (const it of (items || []).slice(0, 300)) {
        seen.add(it.id);
        const ev = { summary: it.title, description: it.desc || '', start: { dateTime: new Date(it.start).toISOString() }, end: { dateTime: new Date(Math.max(it.end, it.start + 60e3)).toISOString() }, colorId: it.color || undefined, transparency: 'transparent' };
        const h = crypto.createHash('sha1').update(JSON.stringify(ev)).digest('hex').slice(0, 12);
        const m = st.map[it.id];
        if (m && m.h === h) continue;
        let r;
        if (m && m.ev) { r = await req('PUT', API + '/calendars/' + encodeURIComponent(cid) + '/events/' + encodeURIComponent(m.ev), { token: t, json: ev }); if (r.status === 404 || r.status === 410) r = null; }
        if (!r) r = await req('POST', API + '/calendars/' + encodeURIComponent(cid) + '/events', { token: t, json: ev });
        if (r.status === 404 && !m) { st.calId = ''; } // the calendar was deleted by hand: made again next time
        if (r.status < 300 && r.j.id) st.map[it.id] = { ev: r.j.id, h };
      }
      for (const id of Object.keys(st.map)) {
        if (seen.has(id)) continue;
        await req('DELETE', API + '/calendars/' + encodeURIComponent(cid) + '/events/' + encodeURIComponent(st.map[id].ev), { token: t }).catch(() => {});
        delete st.map[id];
      }
      save();
      return { ok: true };
    } catch (e) { return { ok: false, err: String(e && e.message || e) }; }
    finally { busy = false; if (again) { const a = again; again = null; setTimeout(() => sync(a), 1000); } }
  }

  function status() { return { connected: !!dec(), email: st.email || '', custom: !!(st.client && st.client.id) }; }
  function setClient(id, secret) { st.client = id ? { id: String(id).trim(), secret: String(secret || '').trim() } : null; st.rt = ''; st.map = {}; st.calId = ''; save(); return status(); }
  function disconnect() { st.rt = ''; st.map = {}; at = null; save(); return status(); }
  return { connect, handleArgv, sync, status, setClient, disconnect };
}
module.exports = { create, IOS_SCHEME };
