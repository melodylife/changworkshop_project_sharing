/**
 * Deterministic 4K frame renderer for the harness-loop animation.
 *
 *   node scripts/render-4k.mjs [fps]
 *
 * Renders public/harness-loop-4k.html frame-by-frame via CDP at 1920x1080
 * logical / deviceScaleFactor 2 => 3840x2160, then encodes with the voice track.
 */
import { spawn } from "node:child_process";
import { mkdir, rm, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HTML = path.join(ROOT, "public", "harness-loop-4k.html");
const FRAMES = path.join(ROOT, "build", "s24", "frames");
const AUDIO = path.join(ROOT, "build", "s24", "voice.wav");
const OUT = path.join(ROOT, "build", "harness-loop-4k.mp4");
const PORT = 9334;
const W = 1920, H = 1080, SCALE = 2;
const FPS = Number(process.argv[2] ?? 30);
const CHROME = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PROFILE = "/tmp/pi4k-chrome";
const FFMPEG = process.env.FFMPEG_BIN ?? "ffmpeg";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page");
      if (page?.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(200);
  }
  throw new Error("Chrome DevTools target not found");
}

await rm(FRAMES, { recursive: true, force: true });
await mkdir(FRAMES, { recursive: true });
await rm(PROFILE, { recursive: true, force: true });

const chrome = spawn(CHROME, [
  "--headless=new",
  "--disable-gpu",
  "--no-sandbox",
  "--no-first-run",
  "--hide-scrollbars",
  "--allow-file-access-from-files",
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`,
  `--window-size=${W},${H}`,
  "about:blank",
], { stdio: "ignore" });

const target = await waitForTarget();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve, { once: true });
  ws.addEventListener("error", reject, { once: true });
});

let nextId = 0;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
  }
});
function send(method, params = {}) {
  const id = ++nextId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width: W, height: H, deviceScaleFactor: SCALE, mobile: false,
  screenWidth: W, screenHeight: H,
});
await send("Page.navigate", { url: `file://${HTML}?render=1&v=${Date.now()}` });
await sleep(1200);

for (let i = 0; i < 60; i++) {
  const r = await send("Runtime.evaluate", { expression: "window.__ready === true", returnByValue: true });
  if (r.result?.value) break;
  await sleep(200);
}

const duration = (await send("Runtime.evaluate", { expression: "window.__duration", returnByValue: true })).result.value;
const total = Math.ceil(duration * FPS);
console.log(`rendering ${total} frames @ ${FPS}fps (${duration.toFixed(2)}s) => ${W * SCALE}x${H * SCALE}`);

const started = Date.now();
for (let i = 0; i < total; i++) {
  const t = i / FPS;
  await send("Runtime.evaluate", {
    expression: `new Promise((r) => { window.setTime(${t}); requestAnimationFrame(() => requestAnimationFrame(() => r(1))); })`,
    awaitPromise: true,
  });
  const shot = await send("Page.captureScreenshot", {
    format: "jpeg", quality: 93, fromSurface: true, captureBeyondViewport: false,
  });
  await writeFile(path.join(FRAMES, `f${String(i + 1).padStart(5, "0")}.jpg`), Buffer.from(shot.data, "base64"));
  if (i % 60 === 0 || i === total - 1) {
    const elapsed = (Date.now() - started) / 1000;
    const eta = (elapsed / (i + 1)) * (total - i - 1);
    console.log(`  ${i + 1}/${total}  ${elapsed.toFixed(1)}s elapsed  eta ${eta.toFixed(0)}s`);
  }
}

ws.close();
chrome.kill("SIGKILL");

const files = (await readdir(FRAMES)).filter((f) => f.endsWith(".jpg"));
console.log(`frames written: ${files.length}`);

const ff = spawn(FFMPEG, [
  "-hide_banner", "-y",
  "-framerate", String(FPS),
  "-i", path.join(FRAMES, "f%05d.jpg"),
  "-i", AUDIO,
  "-c:v", "libx264", "-preset", "medium", "-crf", "16",
  "-pix_fmt", "yuv420p", "-profile:v", "high", "-level", "5.2",
  "-x264-params", "keyint=60:min-keyint=30",
  "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
  "-shortest", "-movflags", "+faststart",
  OUT,
], { stdio: ["ignore", "inherit", "inherit"] });

await new Promise((resolve, reject) => {
  ff.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`))));
});
console.log(`done: ${OUT}`);
