/**
 * Record the harness-loop animation to MP4 via Chrome DevTools screencast.
 *
 *   node scripts/record-loop.mjs
 *
 * Requires: Chrome, ffmpeg. The page must be served at 127.0.0.1:4317.
 */
import { spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHROME = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FFMPEG = process.env.FFMPEG_BIN ?? "ffmpeg";
const PORT = 9333;
const URL = "http://127.0.0.1:4317/loop?clean=1&step=1&paused=1";
const FRAMES = "/tmp/pi-loop-frames";
const PROFILE = "/tmp/pi-loop-chrome";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "build", "harness-loop.mp4");
const CAPTURE_MS = 23_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForTargets() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === "page");
        if (page?.webSocketDebuggerUrl) return page;
      }
    } catch {}
    await sleep(200);
  }
  throw new Error("Chrome DevTools target not found");
}

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--no-first-run",
    "--hide-scrollbars",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    "--window-size=1200,1040",
    "--force-device-scale-factor=1",
    "about:blank",
  ],
  { stdio: "ignore" },
);

try {
  const target = await waitForTargets();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  const frames = [];

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
      return;
    }
    if (msg.method === "Page.screencastFrame") {
      const { data, sessionId, metadata } = msg.params;
      frames.push({ data, ts: metadata.timestamp });
      send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    }
  });

  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1200,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send("Page.navigate", { url: URL });
  await sleep(1800);

  await rm(FRAMES, { recursive: true, force: true });
  await mkdir(FRAMES, { recursive: true });

  await send("Page.startScreencast", {
    format: "jpeg",
    quality: 90,
    maxWidth: 1200,
    maxHeight: 900,
    everyNthFrame: 1,
  });

  // The clean mode hides the controls; clicking the (hidden) play button starts playback.
  await send("Runtime.evaluate", {
    expression: "document.getElementById('play').click()",
  });

  await sleep(CAPTURE_MS);
  await send("Page.stopScreencast").catch(() => {});
  ws.close();

  if (frames.length < 30) throw new Error(`Too few frames: ${frames.length}`);

  for (let i = 0; i < frames.length; i++) {
    await writeFile(
      path.join(FRAMES, `${String(i).padStart(5, "0")}.jpg`),
      Buffer.from(frames[i].data, "base64"),
    );
  }

  const t0 = frames[0].ts;
  const t1 = frames[frames.length - 1].ts;
  let fps = (frames.length - 1) / Math.max(0.001, t1 - t0);
  fps = Math.min(60, Math.max(10, fps));

  console.log(`frames=${frames.length} duration=${(t1 - t0).toFixed(2)}s fps=${fps.toFixed(2)}`);

  const ff = spawn(
    FFMPEG,
    [
      "-y",
      "-framerate",
      fps.toFixed(3),
      "-i",
      path.join(FRAMES, "%05d.jpg"),
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "20",
      "-vf",
      "scale=1200:900:flags=lanczos",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      OUT,
    ],
    { stdio: "inherit" },
  );

  const code = await new Promise((resolve) => ff.on("close", resolve));
  if (code !== 0) throw new Error(`ffmpeg exited ${code}`);
  console.log(`wrote ${OUT}`);
} finally {
  chrome.kill("SIGKILL");
}
