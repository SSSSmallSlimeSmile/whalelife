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
import { Logger } from "../core/logger.ts";
import { prepareSessionBackground } from "../core/session-background.ts";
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
