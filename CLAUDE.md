# Recut

Elior's Windows app: record (HDMI capture card / screen / window) → cut → save, in one place. Hebrew RTL UI in a Premiere-like look.

- `main.js` Electron main: permissions (camera/mic/screen/folders auto-allowed for the local page), screen/window picker, native ffmpeg engine over IPC (`ff:*`), recording icon (white R + blinking dot, `build/icons`), self-update (electron-updater, GitHub releases of this public repo).
- `background.js` (main): tray + close-to-tray, start with Windows (`--hidden`), wake-from-sleep task (`schtasks` "Recut Wake", WakeToRun, `--wake`), powerSaveBlocker while recording, global hotkey Ctrl+Alt+R, yes TV guide (`svc.yes.co.il` broadcast-schedule API, cached in userData; `RECUT_EPG_MOCK=1` for tests), disk free, Android TV remote (`androidtv-remote`, pairing cert in userData/tv.json; tune = wake → optional app link → digits → OK).
- `preload.js` exposes `window.recut` (`bg`, `epg`, `tv`, `pathOf`).
- Scheduler lives in the page (`index.html`, last block): localStorage `recutSched` {items, rules}, `recutBg` settings, `recutChNum`, `recutLastHdmi` (reopened automatically for a scheduled recording). After a scheduled recording the ad finder (black + silence) proposes the content parts as green segments.
- VOD series (tab "סדרה מ-VOD", for Elior's own series): he starts episode 1 paused; Recut sends PLAY via the streamer, records, watches the picture/sound live (black+silent = episode end; frozen 20s → OK on a "next episode" screen; frozen 75s → stop), then splits at exact black/silence breaks near the expected length and queues one file per episode ("<series> - עונה S פרק E.mp4"). No navigation inside the yes/HOT apps.
- `app/index.html` the whole UI (single file, also still runs in a plain browser with ffmpeg.wasm as fallback). `NATIVE_APP` / `NATIVE` = running inside Recut.
- Export codecs: H.264 / HEVC / AV1. NVENC when the GPU allows (probed with a tiny encode), else libx264 veryfast / libx265 / libsvtav1. Smart Cut edges are encoded in the recording's own codec.
- Recording codec (MediaRecorder): H.264 / HEVC / AV1 when the machine supports it; saved in localStorage `recutRecCodec`.
- CI: `.github/workflows/build.yml` on every push to main: npm ci → version 1.<run>.0 → BtbN ffmpeg → `npx electron test/run.js` (SELFTEST OK) → `npx electron test/sched.js` (SCHEDTEST OK) → `npx electron test/vod.js` (VODTEST OK) → electron-builder NSIS + publish release → installer smoke test.
- Elior is on Windows only, RTX 4050 laptop GPU. Accessibility matters (labels, contrast, large targets, reduced motion). Reply to him in Hebrew.
