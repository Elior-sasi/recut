// Recut - the built-in AI: a small vision model (Qwen3-VL 4B) that runs on this computer
// through llama.cpp's llama-server. Free, no API key, nothing leaves the computer.
// Pure Node (no Electron) so it can be tested on its own: node tools/test-localai.mjs
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const MODEL_REPO = 'Qwen/Qwen3-VL-4B-Instruct-GGUF';
const PORT = 18089;
const UA = { 'user-agent': 'Recut' };

function create(baseDir, log = () => {}) {
  const binDir = path.join(baseDir, 'bin');
  const modelDir = path.join(baseDir, 'model');
  const metaFile = path.join(baseDir, 'installed.json');
  let server = null, ready = null, idle = null;

  const meta = () => { try { return JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch (_) { return null; } };
  const exe = () => path.join(binDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const installed = () => { const m = meta(); return !!(m && fs.existsSync(exe()) && fs.existsSync(path.join(modelDir, m.model)) && fs.existsSync(path.join(modelDir, m.mmproj))); };

  async function json(url) {
    const r = await fetch(url, { headers: { ...UA, accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
    return r.json();
  }
  // streams a download to disk, resumes nothing fancy - a partial file is redone
  async function download(url, file, onBytes) {
    const tmp = file + '.part';
    const r = await fetch(url, { headers: UA, redirect: 'follow' });
    if (!r.ok || !r.body) throw new Error('HTTP ' + r.status + ' ' + url);
    const total = +r.headers.get('content-length') || 0;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const out = fs.createWriteStream(tmp);
    let got = 0;
    for await (const chunk of r.body) {
      got += chunk.length;
      if (!out.write(chunk)) await new Promise(res => out.once('drain', res));
      onBytes(got, total);
    }
    await new Promise((res, rej) => out.end(err => err ? rej(err) : res()));
    fs.renameSync(tmp, file);
  }
  function unzip(zip, dir) {
    return new Promise((res, rej) => {
      fs.mkdirSync(dir, { recursive: true });
      // Windows 10+ ships bsdtar, which opens zip files
      // Windows 10+ ships bsdtar (opens .zip); elsewhere tar handles .tar.gz and unzip .zip
      const useTar = process.platform === 'win32' || /\.tar\.gz$/.test(zip);
      execFile(useTar ? 'tar' : 'unzip', useTar ? ['-xf', zip, '-C', dir] : ['-o', '-q', zip, '-d', dir],
        { windowsHide: true }, err => err ? rej(err) : res());
    });
  }
  // finds llama-server inside the unpacked release (it may sit in a sub-folder) and moves everything next to it
  function flatten(dir) {
    const want = path.basename(exe());
    const walk = d => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) { const r = walk(p); if (r) return r; } else if (f === want) return d; } return null; };
    const at = walk(dir);
    if (!at) throw new Error('llama-server not found in the download');
    if (at !== dir) for (const f of fs.readdirSync(at)) fs.renameSync(path.join(at, f), path.join(dir, f));
    if (process.platform !== 'win32') fs.chmodSync(exe(), 0o755);
  }

  // first-time setup: engine (llama.cpp, Vulkan build - runs on NVIDIA/AMD/Intel GPUs, falls back to CPU) + model
  async function install(progress = () => {}) {
    fs.mkdirSync(baseDir, { recursive: true });
    // 1. the engine
    // newest release that already has a build for this computer (a fresh release can still be uploading)
    const rels = await json('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=8');
    const plat = process.platform === 'win32'
      ? [/bin-win-vulkan-x64\.zip$/i, /win.*vulkan.*x64.*\.zip$/i, /bin-win-cpu-x64\.zip$/i, /win.*cpu.*x64.*\.zip$/i]
      : [/bin-ubuntu-vulkan-x64\.(zip|tar\.gz)$/i, /bin-ubuntu-x64\.(zip|tar\.gz)$/i];
    let rel = null, asset = null;
    for (const r of rels) { for (const re of plat) { asset = (r.assets || []).find(a => re.test(a.name)); if (asset) break; } if (asset) { rel = r; break; } }
    if (!asset) throw new Error('no llama.cpp build for this computer (' + ((rels[0] && rels[0].assets) || []).map(a => a.name).slice(0, 12).join(', ') + ')');
    // 2. the model: pick the 4-bit weights + the vision part from the official Qwen repo
    const info = await json('https://huggingface.co/api/models/' + MODEL_REPO);
    const files = (info.siblings || []).map(s => s.rfilename);
    const model = files.find(f => /Q4_K_M\.gguf$/i.test(f) && !/mmproj/i.test(f));
    const mmproj = files.find(f => /mmproj/i.test(f) && /Q8_0\.gguf$/i.test(f)) || files.find(f => /mmproj/i.test(f) && /F16\.gguf$/i.test(f));
    if (!model || !mmproj) throw new Error('model files not found');
    const jobs = [
      { url: asset.browser_download_url, file: path.join(baseDir, /\.tar\.gz$/.test(asset.name) ? 'engine.tar.gz' : 'engine.zip'), label: 'מנוע' },
      { url: `https://huggingface.co/${MODEL_REPO}/resolve/main/${encodeURIComponent(mmproj)}`, file: path.join(modelDir, mmproj), label: 'ראייה' },
      { url: `https://huggingface.co/${MODEL_REPO}/resolve/main/${encodeURIComponent(model)}`, file: path.join(modelDir, model), label: 'מודל' }
    ];
    const done = new Array(jobs.length).fill(0), size = new Array(jobs.length).fill(0);
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      if (i > 0 && fs.existsSync(j.file)) { done[i] = size[i] = fs.statSync(j.file).size; continue; }
      await download(j.url, j.file, (got, total) => {
        done[i] = got; size[i] = total || size[i];
        const all = size.reduce((a, b) => a + b, 0) || 1;
        progress({ step: j.label, got: done.reduce((a, b) => a + b, 0), total: all });
      });
    }
    fs.rmSync(binDir, { recursive: true, force: true });
    await unzip(jobs[0].file, binDir);
    flatten(binDir);
    fs.unlinkSync(jobs[0].file);
    fs.writeFileSync(metaFile, JSON.stringify({ engine: rel.tag_name, model, mmproj, at: Date.now() }));
    return meta();
  }

  // an engine left running by an older Recut (an update replaces the app but may leave its child behind)
  function killStray() { if (process.platform === 'win32') { try { require('child_process').spawnSync('taskkill', ['/F', '/IM', 'llama-server.exe'], { windowsHide: true }); } catch (_) {} } }
  function stop() { clearTimeout(idle); if (server) { try { server.kill(); } catch (_) {} } server = null; ready = null; }
  function start() {
    if (ready) return ready;
    if (!server) killStray();
    const m = meta();
    ready = new Promise((resolve, reject) => {
      server = spawn(exe(), ['-m', path.join(modelDir, m.model), '--mmproj', path.join(modelDir, m.mmproj),
        '--host', '127.0.0.1', '--port', String(PORT), '-ngl', '99', '-c', '6144', '--no-webui'],
        { cwd: binDir, windowsHide: true });
      let errText = '';
      server.stderr.on('data', d => { errText = (errText + d).slice(-2000); });
      server.on('exit', code => { server = null; ready = null; reject(new Error('the AI engine stopped (' + code + '): ' + errText.slice(-300))); });
      const t0 = Date.now();
      const poll = async () => {
        try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return resolve(); } catch (_) {}
        if (Date.now() - t0 > 180000) { stop(); return reject(new Error('the AI engine did not start')); }
        setTimeout(poll, 1000);
      };
      poll();
    });
    ready.catch(() => {});
    return ready;
  }

  // one vision question → the model's text answer
  async function ask(imageDataUrl, prompt, retry = 0) {
    if (!installed()) throw new Error('המנוע המובנה עוד לא הותקן');
    await start();
    clearTimeout(idle);
    let r;
    try {
      r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      signal: AbortSignal.timeout(90000), // a stuck engine (e.g. one left over from before an update) must not hang the run
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        temperature: 0.1, max_tokens: 200, repeat_penalty: 1.3, frequency_penalty: 0.6, response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: imageDataUrl } }, { type: 'text', text: prompt }] }]
      })
      });
    } catch (e) {
      stop(); killStray();
      if (retry < 1) return ask(imageDataUrl, prompt, retry + 1);
      throw new Error('המנוע המובנה לא ענה תוך 90 שניות');
    }
    idle = setTimeout(stop, 5 * 60000); // free the GPU memory when not in use
    const j = await r.json();
    if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
    return ((j.choices || [])[0] || {}).message?.content || '';
  }

  function uninstall() { stop(); fs.rmSync(baseDir, { recursive: true, force: true }); }
  return { installed, install, ask, stop, uninstall, meta };
}

module.exports = { create };
