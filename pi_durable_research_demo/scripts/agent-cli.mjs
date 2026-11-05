#!/usr/bin/env node
/**
 * Small CLI for the pi-durable research demo.
 *
 *   node scripts/agent-cli.mjs status [conversationId]
 *   node scripts/agent-cli.mjs watch  [conversationId]
 *   node scripts/agent-cli.mjs create "调研主题"
 *   node scripts/agent-cli.mjs steer  <id> "聚焦开发者工作流" [--addendum]
 *   node scripts/agent-cli.mjs fork   <id> ["分支主题"]
 *   node scripts/agent-cli.mjs style  <id> dark|warm|mono|editorial
 *   node scripts/agent-cli.mjs report <id>
 *
 * Env: PI_DEMO_URL (default http://127.0.0.1:4317)
 */
const BASE = (process.env.PI_DEMO_URL || "http://127.0.0.1:4317").replace(/\/$/, "");
const [, , command = "help", ...args] = process.argv;

async function api(path, options = {}) {
  const res = await fetch(BASE + path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`${res.status} ${data.error || text || res.statusText}`);
  }
  return data;
}

function one(state, id) {
  const list = state.conversations || [];
  if (!id) return null;
  return list.find((c) => c.id === String(id)) || null;
}

function line(c) {
  const sources = (c.sources || []).length;
  const findings = (c.findings || []).length;
  const steer = (c.steerNotes || []).length;
  return `#${c.id}  ${String(c.status).padEnd(10)} ${String(c.progress).padStart(2)}/9  ` +
    `sources=${sources} findings=${findings} steer=${steer} style=${c.style || "-"}  ${c.topic}`;
}

function printState(state, id) {
  const list = state.conversations || [];
  if (id) {
    const c = one(state, id);
    if (!c) {
      console.error(`conversation #${id} not found`);
      process.exitCode = 1;
      return;
    }
    console.log(line(c));
    console.log("\nlog:");
    for (const l of (c.log || []).slice(-12)) console.log("  " + l);
    console.log("\nreport:", `${BASE}/report/${c.id}`);
    return;
  }
  if (!list.length) {
    console.log("(no conversations)");
    return;
  }
  for (const c of list) console.log(line(c));
  console.log(`\n${list.length} conversation(s) · ${BASE}`);
}

async function status(id) {
  printState(await api("/api/state"), id);
}

async function watch(id) {
  let last = "";
  console.log(`watching ${id ? "#" + id : "all conversations"} · ${BASE}  (Ctrl-C to stop)`);
  const tick = async () => {
    try {
      const state = await api("/api/state");
      const c = one(state, id);
      const text = id ? (c ? line(c) : `#${id} not found`) : (state.conversations || []).map(line).join("\n");
      if (text !== last) {
        console.log(text);
        last = text;
      }
    } catch (error) {
      console.log("error:", error.message);
    }
  };
  await tick();
  setInterval(tick, 1000);
}

async function create(topic) {
  if (!topic) throw new Error('usage: create "topic"');
  const data = await api("/api/conversations", {
    method: "POST",
    body: JSON.stringify({ topic }),
  });
  console.log(`created #${data.id}`);
  console.log(`open: ${BASE}/?c=${data.id}`);
  console.log(`report: ${BASE}/report/${data.id}`);
}

async function steer(id, text, addendum) {
  if (!id || !text) throw new Error('usage: steer <id> "text" [--addendum]');
  const kind = addendum ? "addendum" : "note";
  const data = await api(`/api/conversations/${id}/steer`, {
    method: "POST",
    body: JSON.stringify({ text, kind }),
  });
  console.log(`sent ${kind} to #${id}`);
  const c = one(data.state, id);
  if (c) console.log(line(c));
}

async function fork(id, topic) {
  if (!id) throw new Error('usage: fork <id> ["topic"]');
  const data = await api(`/api/conversations/${id}/fork`, {
    method: "POST",
    body: JSON.stringify(topic ? { topic } : {}),
  });
  console.log(`forked #${id} -> #${data.id}`);
  console.log(`open: ${BASE}/?c=${data.id}`);
}

async function style(id, value) {
  if (!id || !value) throw new Error("usage: style <id> dark|warm|mono|editorial");
  const data = await api(`/api/conversations/${id}/style`, {
    method: "POST",
    body: JSON.stringify({ style: value }),
  });
  console.log(`style #${id} -> ${value}`);
  const c = one(data.state, id);
  if (c) console.log(line(c));
}

function help() {
  console.log(`pi-durable demo CLI · ${BASE}

  status [id]                 list conversations, or show one
  watch  [id]                 poll state once per second
  create "topic"              create a research conversation
  steer  <id> "text" [--addendum]
                              send steer; --addendum triggers extra research
  fork   <id> ["topic"]       fork at the latest entry
  style  <id> dark|warm|mono|editorial
  report <id>                 print the report URL

Examples:
  node scripts/agent-cli.mjs status
  node scripts/agent-cli.mjs watch 45
  node scripts/agent-cli.mjs steer 45 "聚焦开发者，补充成本风险"
  node scripts/agent-cli.mjs steer 45 "多模态 Agent 的成本" --addendum
  node scripts/agent-cli.mjs fork 45 "保守路线"

Raw API:
  curl -s ${BASE}/api/state | jq '.conversations[] | {id,topic,status,progress}'
  curl -s -X POST ${BASE}/api/conversations/45/steer \\
    -H 'content-type: application/json' \\
    -d '{"text":"聚焦开发者","kind":"note"}'
`);
}

try {
  switch (command) {
    case "status": await status(args[0]); break;
    case "watch": await watch(args[0]); break;
    case "create": await create(args.join(" ")); break;
    case "steer": {
      const rest = args.filter((a) => a !== "--addendum");
      const id = rest.shift();
      await steer(id, rest.join(" "), args.includes("--addendum"));
      break;
    }
    case "fork": {
      const id = args.shift();
      await fork(id, args.join(" "));
      break;
    }
    case "style": {
      const id = args.shift();
      await style(id, args[0]);
      break;
    }
    case "report": {
      const id = args[0];
      if (!id) throw new Error("usage: report <id>");
      console.log(`${BASE}/report/${id}`);
      break;
    }
    case "help":
    case "--help":
    case "-h":
      help();
      break;
    default:
      help();
      process.exitCode = 1;
  }
} catch (error) {
  console.error("error:", error.message);
  process.exitCode = 1;
}
