import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import type { TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ResearchExtension, ResearchIndexDoc } from "./research.ts";

const ctx = BACKGROUND_CONTEXT;
const db = new URL("../data/web.sqlite", import.meta.url).pathname;
const registry = createRegistry();
registry.install(ResearchExtension);
const harness = await Harness.open(await openNodeSqliteStorage(db), { models: createModels(), registry }, ctx);
const info = await harness.inspect(ctx);
console.log("INSPECT", JSON.stringify(info, null, 2));
const root = await harness.root(ctx, { agent: { extensions: [ResearchExtension] } });
const idx = await harness.snapshot(ResearchIndexDoc, root.id, ctx);
console.log("INDEX", JSON.stringify(idx, null, 2));
for (const item of idx?.items ?? []) {
  const task = await harness.getTask(Number(item.taskId) as TaskId, ctx);
  console.log("TASK", item.taskId, JSON.stringify(task, null, 2));
}
await harness.close(ctx);
