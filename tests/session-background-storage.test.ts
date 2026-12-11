/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Memory } from "../core/memory.ts";
import { MemoryEngine } from "../core/memory-engine.ts";
import { Logger } from "../core/logger.ts";
import { prepareSessionBackground } from "../core/session-background.ts";
import { startWeb } from "../core/web.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

const identity = { persona_id: "a", persona_name: "A", persona_revision: "original" };
const input = (patch: any = {}) => ({ sessionId: "one", persona: "a", key: "one-game", parts: ["first", "second"],
  author: "persona" as const, origin: { platform: "test", action: "reflection" }, occurred_at: "2026-12-09T08:00:00+08:00", ...patch });
async function fixture(t: TestContext) {
  const root = await temporaryDirectory("whale-background-storage-");
  const memory = new Memory(join(root, "memory"), new Logger(join(root, "logs")));
  t.after(async () => { await memory.queue; });
  await memory.init();
  await memory.saveSessionMeta("one", {});
  await memory.saveSessionMeta("two", {});
  const events: any[] = [];
  memory.onChange = (name, value) => { events.push({ name, value }); };
  const save = (value = input(), owner = "probe", actor = identity, guard = () => {}) =>
    memory.appendContext(prepareSessionBackground(owner, value), actor, guard);
  return { root, memory, events, save };
}

test("knowledge HTTP browses existing background parts and searches their source without adding recall or chat records", async t => {
  const f = await fixture(t);
  const parts = ["我在灯塔下留下了一枚铜纽扣。", "潮声渐近。".repeat(400) + "白帆靠岸"];
  const receipt = await f.save(input({ parts, origin: { platform: "合成平台", action: "航海手记" } }));
  const other = await f.save(input({ sessionId: "two", author: "plugin", parts: ["另一位也写了铜纽扣。"] }));

  // Open already-written episodes in a new reader, as after upgrading from the original writer.
  const logger = new Logger(join(f.root, "logs"));
  const memory = new Memory(join(f.root, "memory"), logger);
  const engine = new MemoryEngine(memory);
  const space = await engine.createSpace("两份测试会话共同加入的空间");
  const settings = (await engine.state("one")).settings;
  await engine.settings("one", settings, [space.id]);
  await engine.settings("two", settings, [space.id]);
  const original = await memory.readSession("one");
  const before = await engine.state("one");
  const web = await startWeb({ web: { port: 0 } }, { channels: {}, logger, memory, memoryEngine: engine }, {});
  t.after(() => web.close());
  const address = web.server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const login = await fetch(base + "/api/login", { method: "POST", body: "{}" });
  assert.equal(login.status, 200);
  const headers = { Cookie: login.headers.get("set-cookie")!.split(";")[0] };
  async function inspect(id: string, params: Record<string, string> = {}) {
    const response = await fetch(base + "/api/memory/knowledge?" + new URLSearchParams({ id, ...params }), { headers });
    assert.equal(response.status, 200);
    return response.json();
  }
  for (const [index, id] of receipt.recordIds.entries()) {
    const page = await inspect("one", { limit: "1", offset: String(index) });
    assert.equal(page.total, 2);
    assert.equal(page.items.length, 1);
    const item = page.items[0];
    assert.deepEqual(
      [item.id, item.group_id, item.part_index, item.part_count, item.text],
      [id, receipt.id, index, 2, parts[index]],
    );
    assert.deepEqual([item.kind, item.role, item.session, item.author, item.persona_name, item.persona_revision],
      ["plugin_context", "background", "one", "persona", identity.persona_name, identity.persona_revision]);
    assert.deepEqual(item.origin, original[index].origin);
    assert.equal(item.occurred_at, original[index].occurred_at);
  }
  assert.deepEqual((await inspect("one", { query: "白帆靠岸" })).items.map((item: any) => item.id), [receipt.recordIds[1]]);
  const bySource = await inspect("one", { query: "航海手记" });
  assert.deepEqual(new Set(bySource.items.map((item: any) => item.id)), new Set(receipt.recordIds));
  assert.deepEqual((await engine.inspect("one", "白帆靠岸")).items.map(item => item.id), [receipt.recordIds[1]]);
  const second = await inspect("two", { query: "铜纽扣" });
  assert.deepEqual(second.items.map((item: any) => [item.id, item.author]), [[other.recordIds[0], "plugin"]]);

  const share = await fetch(base + "/api/memory/knowledge", { method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "one", record_id: receipt.recordIds[0], action: "share", space_id: space.id }),
  });
  assert.equal(share.status, 400);
  assert.deepEqual((await engine.search("one", "铜纽扣", { persistTrace: false })).items, []);
  assert.deepEqual((await memory.readConversationPage("one", 20)).items, []);
  assert.deepEqual((await engine.contextRows("one")).map(item => item.id), receipt.recordIds);
  assert.deepEqual(await memory.readSession("one"), original);
  assert.deepEqual(await engine.state("one"), before);

  // Historical event-state overlays still take precedence over the management projection.
  const knowledge = join(memory.sessionDir("one"), "knowledge");
  await writeFile(join(knowledge, "state.json"), JSON.stringify({ ...before, records: [
    { id: receipt.recordIds[0], kind: "event-state", status: "archived", pinned: false },
    { id: receipt.recordIds[1], kind: "event-state", status: "active", pinned: false, context_excluded: true },
  ] }));
  assert.equal((await inspect("one", { query: "航海手记" })).total, 0);
  const archived = await inspect("one", { query: "航海手记", archived: "true" });
  assert.deepEqual(archived.items.map((item: any) => [item.id, item.status]), [[receipt.recordIds[0], "archived"]]);
});

test("ordered background batches persist once, keep their original identity and survive restart", async t => {
  const f = await fixture(t), attempts = await Promise.all([f.save(), f.save(), f.save()]), first = attempts[0];
  assert.equal(first.duplicate, false);
  assert.ok(attempts.slice(1).every(receipt => receipt.duplicate && receipt.id === first.id));
  const rows = await f.memory.readSession("one");
  assert.deepEqual(rows.map(row => row.text), ["first", "second"]);
  assert.deepEqual(rows.map(row => row.id), first.recordIds);
  assert.deepEqual(rows.map(row => row.part_index), [0, 1]);
  assert.ok(rows.every(row => row.type === "plugin_context" && row.role === "background" && row.group_id === first.id && row.part_count === 2));
  assert.ok(rows.every(row => row.occurred_at === "2026-12-09T00:00:00.000Z" && row.origin.plugin === "probe" && row.persona_revision === "original"));
  assert.deepEqual(f.events.map(e => e.name), ["memory/recorded", "memory/recorded"]);
  const duplicate = await f.save(input(), "probe", { ...identity, persona_revision: "edited", persona_name: "Renamed" });
  assert.deepEqual(duplicate, { ...first, duplicate: true });
  assert.deepEqual(await f.memory.readSession("one"), rows);
  assert.equal(f.events.length, 2);
  const restarted = new Memory(f.memory.root, f.memory.logger);
  await restarted.init();
  assert.deepEqual(await restarted.appendContext(prepareSessionBackground("probe", input()), identity, () => {}), duplicate);
  assert.deepEqual(await restarted.readSession("one"), rows);
});

test("same key conflicts on changed content or attribution, while owner/session/persona remain isolated", async t => {
  const f = await fixture(t), saved = await f.save(), before = await f.memory.readSession("one");
  for (const patch of [{ parts: ["changed", "second"] }, { parts: ["first"] }, { author: "plugin" },
    { origin: { platform: "other" } }, { occurred_at: "2026-12-10T00:00:00Z" }]) {
    await assert.rejects(f.save(input(patch)), (e: any) => e.code === "CONTEXT_KEY_CONFLICT");
  }
  assert.deepEqual(await f.memory.readSession("one"), before);
  const otherOwner = await f.save(input(), "other");
  const otherSession = await f.save(input({ sessionId: "two" }));
  const otherPersona = await f.save(input({ persona: "b" }), "probe", { ...identity, persona_id: "b" });
  assert.equal(new Set([saved.id, otherOwner.id, otherSession.id, otherPersona.id]).size, 4);
});

test("validation snapshots semantic input, enforces Unicode limits, and rejects malformed or forged input", () => {
  const data = input(), snapshot = prepareSessionBackground("probe", data);
  data.parts[0] = "mutated"; data.origin.platform = "changed";
  assert.deepEqual(snapshot.parts, ["first", "second"]);
  assert.equal(snapshot.origin.platform, "test");
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.parts) && Object.isFrozen(snapshot.origin));
  assert.equal(prepareSessionBackground("probe", input({ parts: ["鲸".repeat(32000)] })).parts[0].length, 32000);
  assert.equal(prepareSessionBackground("probe", input({ parts: ["🐳".repeat(32000)] })).parts[0].length, 64000);
  for (const patch of [{ sessionId: "../one" }, { persona: "../a" }, { key: " " }, { key: "x".repeat(129) },
    { parts: [] }, { parts: [" "] }, { parts: new Array(1) }, { parts: Array(129).fill("x") },
    { parts: ["🐳".repeat(32001)] }, { parts: Array(32).fill("x".repeat(32000)) }, { author: "user" },
    { origin: { plugin: "forged" } }, { occurred_at: "2026-12-09 12:00:00" }]) {
    assert.throws(() => prepareSessionBackground("probe", input(patch)));
  }
});

test("queued background saves recheck guards and never resurrect absent or deleted sessions", async t => {
  const f = await fixture(t);
  let release!: () => void, stopped = false;
  const gate = f.memory.serial(() => new Promise<void>(resolve => { release = resolve; }));
  await new Promise<void>(resolve => setImmediate(resolve));
  const waiting = assert.rejects(f.save(input(), "probe", identity, () => { if (stopped) throw Error("stopped"); }), /stopped/);
  stopped = true; release();
  await Promise.all([gate, waiting]);
  assert.deepEqual(await f.memory.readSession("one"), []);
  await assert.rejects(f.save(input({ sessionId: "missing" })), /不存在/);
  await f.memory.saveSessionMeta("one", { deleted: true });
  await assert.rejects(f.save(), /删除/);
  assert.deepEqual(await f.memory.readSession("one"), []);
});

test("failed atomic batch replacement preserves prior history; retry writes every part exactly once", async t => {
  const f = await fixture(t);
  await f.memory.appendEvent({ session: "one", type: "message", role: "user", text: "keep" });
  const file = (await f.memory.episodePaths("one"))[0], before = await readFile(file, "utf8");
  const fs = createRequire(import.meta.url)("node:fs/promises"), rename = fs.rename;
  fs.rename = async (from: string, to: string) => {
    if (to === file) throw Object.assign(Error("synthetic disk failure"), { code: "EIO" });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.save(), /synthetic disk failure/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal((await readdir(dirname(file))).filter(name => name.endsWith(".tmp")).length, 0);
  const saved = await f.save();
  assert.deepEqual(await f.save(), { ...saved, duplicate: true });
  assert.deepEqual((await f.memory.readSession("one")).map(row => row.text), ["keep", "first", "second"]);
});

test("post-commit metadata and notification failures still return a durable successful receipt", async t => {
  const f = await fixture(t), fs = createRequire(import.meta.url)("node:fs/promises"), rename = fs.rename;
  fs.rename = async (from: string, to: string) => {
    if (to === join(f.memory.root, "index.json") || to === join(f.memory.sessionDir("one"), "session.json"))
      throw Object.assign(Error("metadata failure"), { code: "EIO" });
    return rename(from, to);
  };
  f.memory.onChange = () => { throw Error("notification failure"); };
  t.mock.method(f.memory.logger, "warn", () => { throw Error("logger failure"); });
  syncBuiltinESMExports();
  let saved;
  try { saved = await f.save(); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.equal(saved.duplicate, false);
  assert.deepEqual(await f.save(), { ...saved, duplicate: true });
  assert.deepEqual((await f.memory.readSession("one")).map(row => row.text), ["first", "second"]);
});

test("corrupt or incomplete background groups and unrelated JSONL tails are never overwritten", async t => {
  const f = await fixture(t);
  await f.save();
  const file = (await f.memory.episodePaths("one"))[0], complete = await readFile(file, "utf8");
  const partial = complete.split("\n")[0] + "\n";
  await writeFile(file, partial);
  await assert.rejects(f.save(), (e: any) => e.code === "CONTEXT_KEY_CONFLICT");
  assert.equal(await readFile(file, "utf8"), partial);
  const broken = complete + '{"unfinished":';
  await writeFile(file, broken);
  await assert.rejects(f.save(input({ key: "new-key" })));
  assert.equal(await readFile(file, "utf8"), broken);
});
