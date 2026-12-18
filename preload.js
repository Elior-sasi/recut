// Recut - bridge between the page and the native engine
const { contextBridge, ipcRenderer, webUtils } = require('electron');

let logCb = null, progCb = null;
ipcRenderer.on('ff:log', (_e, line) => { if (logCb) logCb(line); });
ipcRenderer.on('ff:progress', (_e, p) => { if (progCb) progCb(p); });

contextBridge.exposeInMainWorld('recut', {
  native: true,
  caps: () => ipcRenderer.invoke('ff:caps'),
  put: (name, chunk, append) => ipcRenderer.invoke('ff:put', name, chunk, append),
  link: (name, src, size) => ipcRenderer.invoke('ff:link', name, src, size),
  workFree: () => ipcRenderer.invoke('ff:free'),
  size: name => ipcRenderer.invoke('ff:size', name),
  read: (name, off, len) => ipcRenderer.invoke('ff:read', name, off, len),
  del: name => ipcRenderer.invoke('ff:del', name),
  exec: args => ipcRenderer.invoke('ff:exec', args),
  tag: (file, tags, poster) => ipcRenderer.invoke('ff:tag', file, tags, poster),
  check: file => ipcRenderer.invoke('ff:check', file),
  tail: file => ipcRenderer.invoke('ff:tail', file),
  trimEnd: (file, t) => ipcRenderer.invoke('ff:trimEnd', file, t),
  loud: (file, target) => ipcRenderer.invoke('ff:loud', file, target),
  head: file => ipcRenderer.invoke('ff:head', file),
  gray: (file, o) => ipcRenderer.invoke('ff:gray', file, o),
  trimStart: (file, t, exact) => ipcRenderer.invoke('ff:trimStart', file, t, exact),
  join: (files, out) => ipcRenderer.invoke('ff:join', files, out),
  analyze: file => ipcRenderer.invoke('ff:analyze', file),
  pcm: (file, t, len) => ipcRenderer.invoke('ff:pcm', file, t, len),
  stills: (file, from, len, every) => ipcRenderer.invoke('ff:stills', file, from, len, every),
  webEdges: (file, s, e) => ipcRenderer.invoke('ff:webEdges', file, s, e),
  webGaps: (file, s, e) => ipcRenderer.invoke('ff:webGaps', file, s, e),
  prof: { get: k => ipcRenderer.invoke('prof:get', k), set: (k, v) => ipcRenderer.invoke('prof:set', k, v), dump: () => ipcRenderer.invoke('prof:dump'), load: o => ipcRenderer.invoke('prof:load', o) },
  replaceFile: (a, b) => ipcRenderer.invoke('fs:replace', a, b),
  delUploaded: p => ipcRenderer.invoke('fs:delUploaded', p),
  exists: p => ipcRenderer.invoke('fs:exists', p),
  onLog: cb => { logCb = cb; },
  onProgress: cb => { progCb = cb; },
  version: () => ipcRenderer.invoke('app:version'),
  // real path of a File on disk ('' when it has none) - lets ffmpeg read big recordings in place
  regrant: () => ipcRenderer.invoke('fs:regrant'),
  sys: { flags: o => ipcRenderer.invoke('sys:flags', o), accent: () => ipcRenderer.invoke('sys:accent'), theme: t => ipcRenderer.invoke('sys:theme', t), onAccent: cb => ipcRenderer.on('sys:accent', (_e, a) => cb(a)) },
  web: { open: (u, n, hidden) => ipcRenderer.invoke('web:open', u, n || 0, !!hidden), eval: (c, n) => ipcRenderer.invoke('web:eval', c, n || 0), nav: (u, n) => ipcRenderer.invoke('web:nav', u, n || 0), close: n => ipcRenderer.invoke('web:close', n), capture: (echo, n) => ipcRenderer.invoke('web:capture', !!echo, n || 0), api: p => ipcRenderer.invoke('web:api', p), logged: n => ipcRenderer.invoke('web:logged', n || 0), diag: (n, info) => ipcRenderer.invoke('web:diag', n || 0, info) },
  rec: { open: (p, base, ext) => ipcRenderer.invoke('rec:open', p, base, ext), write: (id, buf) => ipcRenderer.invoke('rec:write', id, buf), close: (id, expect) => ipcRenderer.invoke('rec:close', id, expect), abort: id => ipcRenderer.invoke('rec:abort', id) },
  wd: { good: w => ipcRenderer.invoke('wd:good', w), canary: r => ipcRenderer.invoke('wd:canary', r), openDir: () => ipcRenderer.invoke('wd:openDir'), beat: b => ipcRenderer.invoke('wd:beat', b), log: (what, o) => ipcRenderer.invoke('wd:log', what, o), info: () => ipcRenderer.invoke('wd:info'), armPick: () => ipcRenderer.invoke('wd:armPick'), swapRecover: (p, skip) => ipcRenderer.invoke('fs:swapRecover', p, skip) },
  locateDir: (name, probes) => ipcRenderer.invoke('fs:locateDir', name, probes),
  pickDir: () => ipcRenderer.invoke('fs:pickDir'),
  mkdirp: (root, sub) => ipcRenderer.invoke('fs:mkdirp', root, sub),
  pathOf: file => { try { return webUtils.getPathForFile(file) || ''; } catch (_) { return ''; } },
  bg: {
    settings: s => ipcRenderer.invoke('bg:settings', s),
    next: txt => ipcRenderer.invoke('bg:next', txt),
    show: () => ipcRenderer.invoke('bg:show'),
    notify: (title, body) => ipcRenderer.invoke('bg:notify', title, body),
    recording: on => ipcRenderer.invoke('bg:recording', on),
    busy: on => ipcRenderer.invoke('bg:busy', on),
    diskFree: p => ipcRenderer.invoke('bg:diskFree', p),
    wakeTimes: t => ipcRenderer.invoke('bg:wakeTimes', t),
    onHotkey: cb => ipcRenderer.on('hotkey:rec', () => cb())
  },
  epg: {
    channels: () => ipcRenderer.invoke('epg:channels'),
    day: (id, ymd) => ipcRenderer.invoke('epg:day', id, ymd),
    source: () => ipcRenderer.invoke('epg:source')
  },
  tv: {
    discover: () => ipcRenderer.invoke('tv:discover'),
    pair: (host, name) => ipcRenderer.invoke('tv:pair', host, name),
    code: c => ipcRenderer.invoke('tv:code', c),
    onNeedCode: cb => ipcRenderer.on('tv:needCode', () => cb()),
    tune: o => ipcRenderer.invoke('tv:tune', o),
    key: (k, host) => ipcRenderer.invoke('tv:key', k, host),
    keys: (k, host) => ipcRenderer.invoke('tv:keys', k, host),
    text: (t, host) => ipcRenderer.invoke('tv:text', t, host),
    imeArm: host => ipcRenderer.invoke('tv:imeArm', host),
    keysLive: (k, host) => ipcRenderer.invoke('tv:keysLive', k, host),
    ui: host => ipcRenderer.invoke('tv:ui', host),
    adLit: host => ipcRenderer.invoke('tv:adLit', host),
    status: () => ipcRenderer.invoke('tv:status'),
    currentApp: host => ipcRenderer.invoke('tv:currentApp', host),
    restartApp: (pkg, host) => ipcRenderer.invoke('tv:restartApp', pkg, host),
    playing: (host, pkg) => ipcRenderer.invoke('tv:playing', host, pkg),
    litBox: (host, box) => ipcRenderer.invoke('tv:litBox', host, box),
    anim: (host, off) => ipcRenderer.invoke('tv:anim', host, off),
    keysFast: (keys, host, gap) => ipcRenderer.invoke('tv:keysFast', keys, host, gap),
    trace: line => ipcRenderer.invoke('tv:trace', String(line || '').slice(0, 300)),
    adb: (host, on) => ipcRenderer.invoke('tv:adb', host, on),
    adbProbe: host => ipcRenderer.invoke('tv:adbProbe', host),
    pullApk: pkg => ipcRenderer.invoke('tv:pullApk', pkg),
    audioOut: set => ipcRenderer.invoke('tv:audioOut', set),
    forget: host => ipcRenderer.invoke('tv:forget', host)
  },
  ocr: png => ipcRenderer.invoke('ocr:read', png),
  ai: {
    setKey: (provider, key, model) => ipcRenderer.invoke('ai:setKey', provider, key, model),
    status: () => ipcRenderer.invoke('ai:status'),
    test: () => ipcRenderer.invoke('ai:test'),
    step: (img, goal, history) => ipcRenderer.invoke('ai:step', img, goal, history),
    localStatus: () => ipcRenderer.invoke('ai:localStatus'),
    installLocal: () => ipcRenderer.invoke('ai:installLocal'),
    uninstallLocal: () => ipcRenderer.invoke('ai:uninstallLocal'),
    onProgress: cb => ipcRenderer.on('ai:progress', (_e, p) => cb(p))
  },
  meta: {
    search: (q, all) => ipcRenderer.invoke('meta:search', q, all),
    titleKey: k => ipcRenderer.invoke('meta:titleKey', k),
    title: id => ipcRenderer.invoke('meta:title', id),
    season: (id, n) => ipcRenderer.invoke('meta:season', id, n),
    yesName: (slugs, movie) => ipcRenderer.invoke('meta:yesName', slugs, movie)
  },
  gcal: {
    status: () => ipcRenderer.invoke('gcal:status'),
    connect: () => ipcRenderer.invoke('gcal:connect'),
    sync: items => ipcRenderer.invoke('gcal:sync', items),
    client: (id, secret) => ipcRenderer.invoke('gcal:client', id, secret),
    disconnect: () => ipcRenderer.invoke('gcal:disconnect')
  },
  drive: {
    status: () => ipcRenderer.invoke('drive:status'),
    connect: full => ipcRenderer.invoke('drive:connect', full),
    folders: at => ipcRenderer.invoke('drive:folders', at),
    mkdir: at => ipcRenderer.invoke('drive:mkdir', at),
    disconnect: () => ipcRenderer.invoke('drive:disconnect'),
    enqueue: (file, folder, quiet) => ipcRenderer.invoke('drive:enqueue', file, folder, quiet),
    retry: id => ipcRenderer.invoke('drive:retry', id),
    cancel: id => ipcRenderer.invoke('drive:cancel', id),
    retryAll: () => ipcRenderer.invoke('drive:retryAll'),
    clearDone: () => ipcRenderer.invoke('drive:clearDone'),
    states: files => ipcRenderer.invoke('drive:states', files),
    doneList: () => ipcRenderer.invoke('drive:doneList'),
    fetch: (folder, name) => ipcRenderer.invoke('drive:fetch', folder, name),
    dropFetched: p => ipcRenderer.invoke('drive:dropFetched', p),
    onUpdate: cb => ipcRenderer.on('drive:update', (_e, st) => cb(st)),
    onDone: cb => ipcRenderer.on('drive:done', (_e, f) => cb(f))
  },
  onNotifyReq: cb => ipcRenderer.on('bg:notifyReq', (_e, t, b) => cb(t, b)),
  remote: {
    config: on => ipcRenderer.invoke('remote:config', on),
    newToken: () => ipcRenderer.invoke('remote:newToken'),
    pin: () => ipcRenderer.invoke('remote:pin'),
    state: s => ipcRenderer.invoke('remote:state', s),
    frame: (jpg, label) => ipcRenderer.invoke('remote:frame', jpg, label),
    reply: (id, res) => ipcRenderer.invoke('remote:reply', id, res),
    push: (topic, title, body, o) => ipcRenderer.invoke('remote:push', topic, title, body, o),
    onCmd: cb => ipcRenderer.on('remote:cmd', (_e, id, cmd, args) => cb(id, cmd, args)),
    onWantFrame: cb => ipcRenderer.on('remote:wantFrame', (_e, on) => cb(on)),
    onTuned: cb => ipcRenderer.on('remote:tuned', (_e, n) => cb(n))
  },
  onUpdateReady: cb => ipcRenderer.on('update-ready', (_e, v) => cb(v)),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  openExternal: url => ipcRenderer.invoke('app:openExternal', url),
  // screen/window picker: cb(list) must resolve to {id, audio} or null
  onPickSource: cb => ipcRenderer.on('pick-source', async (_e, token, list) => {
    let c = null;
    try { c = await cb(list); } catch (_) {}
    ipcRenderer.send('pick-source-reply', token, c);
  })
});
