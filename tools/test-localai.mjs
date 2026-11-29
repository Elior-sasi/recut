// downloads the built-in AI (engine + model) and asks it one navigation question about a fake TV menu
// runs in CI on every change to the built-in AI (see .github/workflows/localai.yml)
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);
const { create } = require('../localai.js');
const dir = process.env.RECUT_AI_DIR || path.join(os.homedir(), '.recut-ai-test');
const ai = create(dir);
const t0 = Date.now();
let lastLog = 0;
await ai.install(p => { if (Date.now() - lastLog > 5000) { lastLog = Date.now(); console.log(p.step, (p.got / 1e9).toFixed(2), '/', (p.total / 1e9).toFixed(2), 'GB'); } });
console.log('installed', JSON.stringify(ai.meta()), Math.round((Date.now() - t0) / 1000) + 's');
const img = 'data:image/png;base64,' + fs.readFileSync(new URL('../test/tv-menu.png', import.meta.url)).toString('base64');
const prompt = `You control an Android TV streamer with a remote. You see one photo of the TV screen.
Goal: Open the TV series "המשרד".
Reply with JSON only: {"keys":[...],"done":false,"say":"short note"}. Allowed keys: up, down, left, right, ok, back, home.`;
const t1 = Date.now();
const text = await ai.ask(img, prompt + '\nAnswer with the JSON object only.');
console.log('answer', Math.round((Date.now() - t1) / 1000) + 's', text);
ai.stop();
const j = JSON.parse(/\{[\s\S]*\}/.exec(text)[0]);
if (!Array.isArray(j.keys)) { console.log('LOCALAI FAILED'); process.exit(1); }
console.log('LOCALAI OK');
process.exit(0);
