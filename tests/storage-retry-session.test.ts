/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { Channels } from "../core/channels.ts";
import { ExecutionArchive } from "../core/execution-archive.ts";
import { Memory } from "../core/memory.ts";
import { MemoryEngine } from "../core/memory-engine.ts";
import { diarySourceRevision } from "../core/memory-diary-state.ts";
import { Sessions } from "../core/session.ts";
import { collectTimes } from "../core/time.ts";
import type { ChannelImage, IncomingMessageData } from "../core/plugin-api.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

const require = createRequire(import.meta.url);
const fs = require("node:fs/promises"), timers = require("node:timers/promises");
const answer = () => ({ text: "已完成本轮处理", toolCalls: [], usage: { prompt_tokens: 20, completion_tokens: 4 } });
const toolReply = () => ({ ...answer(), text: "", toolCalls: [{ name: "perform_action", arguments: "{}", id: "action-once" }] });
const picture: ChannelImage = {
  type: "image", mimeType: "image/png", data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 71]),
};
const imageBase64 = Buffer.from(picture.data).toString("base64");
const privatePath = "C:\\PRIVATE_STORAGE_FIXTURE\\private-account\\state.json";
const rawFailure = "SYNTHETIC_PRIVATE_RENAME_ERROR";
const incoming = (messageId: string, text = "检查这张图片"): IncomingMessageData => ({
  sender: "human", peer: "friend", messageId, text, images: [picture],
});

async function fixture(t: TestContext) {
  const root = await temporaryDirectory("whale-storage-retry-session-");
  await writeFile(join(root, "p.md"), "合成存储回归人格");
  const warnings: any[][] = [];
  const logger: any = { secrets: [], info() {}, warn(...args: any[]) { warnings.push(args); }, error() {} };
  const memory = new Memory(join(root, "memory"), logger);
  await memory.init();
  const engine = new MemoryEngine(memory);
  const archive = new ExecutionArchive(join(root, "executions"), logger);
  const requests: any[][] = [], sends: string[] = [];
  let effects = 0;
  const behavior = { model: (_number: number): any => answer() };
  const config: any = {
    providers: [{ id: "model", model: "chat", base_url: "https://unused.invalid", context_window: 32000 }],
    personas: { p: { name: "P", file: "p.md", provider: "model", permission: "full" } },
    channels: { web: { persona: "p", permission: "full" } },
    memory: { include_summary: false, diary_enabled: false },
  };
  const sessions = new Sessions(root, config, { memory, memoryEngine: engine, executionArchive: archive, logger,
    llm: { chat: async ({ messages }: any) => {
      requests.push(structuredClone(messages));
      return behavior.model(requests.length);
    } },
    tools: {
      list: () => [{ type: "function", function: { name: "perform_action", parameters: { type: "object" } } }],
      call: async () => { effects++; return { ok: true, result: "动作已确认执行" }; },
    },
  });
  engine.maintenance = id => sessions.memoryMaintenance || !!(id && sessions.blockedSessions.has(id));
  const channels = new Channels(memory, sessions, config);
  t.after(async () => { await channels.close(); await sessions.close(); });
  const handle = channels.register({ id: "mock", account: "bot", persona: "p", permission: "full",
    async send(message) { sends.push(message.text); },
  });
  const id = "shared";
  await memory.saveSessionMeta(id, {});
  await handle.bind("friend", id);
  const folder = join(memory.root, "sessions", id);
  return { root, id, memory, engine, archive, handle, requests, sends, warnings, behavior,
    effects: () => effects, sessionFile: join(folder, "session.json"),
    indexFile: join(memory.root, "index.json"), stateFile: join(folder, "knowledge", "state.json") };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Only the selected atomic replacement fails; receipt writes and other targets remain available. */
async function failRename<T>(target: string, select: (source: string) => Promise<boolean>, failures: number, run: () => Promise<T>) {
  const originalRename = fs.rename, originalDelay = timers.setTimeout;
  let selected = "", before = "", attempts = 0;
  fs.rename = async (source: string, destination: string) => {
    if (resolve(String(destination)) === resolve(target) &&
        (selected === String(source) || (!selected && await select(String(source))))) {
      if (!selected) { selected = String(source); before = await readFile(target, "utf8"); }
      attempts++;
      if (attempts <= failures) {
        assert.equal(await readFile(target, "utf8"), before, "a blocked replacement must preserve the readable old target");
        throw Object.assign(Error(`${rawFailure}: ${privatePath}; data:image/png;base64,${imageBase64}`),
          { code: "EPERM", syscall: "rename", path: String(source), dest: String(destination) });
      }
    }
    return originalRename(source, destination);
  };
  // Keep the complete retry loop and its awaits, without spending seconds on synthetic locks.
  timers.setTimeout = async () => undefined;
  syncBuiltinESMExports();
  try {
    const result = await run();
    assert.ok(selected, "the intended persistence point must have been reached");
    return { result, attempts, before, temporary: selected };
  } finally {
    fs.rename = originalRename;
    timers.setTimeout = originalDelay;
    syncBuiltinESMExports();
  }
}

async function lastRowIs(f: Fixture, type: string, role?: string) {
  const row = (await f.memory.readSession(f.id)).at(-1);
  return row?.type === type && (role === undefined || row.role === role);
}
async function run(f: Fixture, input: IncomingMessageData) {
  const turn = await f.handle.openTurn!(input);
  return turn.result();
}
async function assertNoReplay(f: Fixture, input: IncomingMessageData, requests: number, effects: number) {
  const duplicate = await f.handle.openTurn!(input);
  assert.equal(duplicate.duplicate, true);
  assert.equal((await duplicate.result()).status, "generation_failed");
  const received = await f.handle.receive(input);
  assert.equal(received.status, "generation_failed");
  assert.equal(received.duplicate, true);
  await assert.rejects(f.handle.retry(input.peer, input.messageId), /不能重放模型或工具/);
  assert.equal(f.requests.length, requests);
  assert.equal(f.effects(), effects);
  assert.deepEqual(f.sends, []);
}
async function assertTemporaryRemoved(temporary: string) {
  assert.ok(!(await readdir(dirname(temporary))).includes(basename(temporary)));
}
async function archiveRows(f: Fixture) {
  const files = await readdir(join(f.archive.root, f.id));
  assert.equal(files.length, 1, "storage retries must not create another execution");
  return (await readFile(join(f.archive.root, f.id, files[0]), "utf8")).trim().split("\n").map(line => JSON.parse(line));
}

test("an image turn retries only the user's index replacement and generates and delivers once", async t => {
  const f = await fixture(t), input = incoming("user-index");
  const fault = await failRename(f.indexFile, () => lastRowIs(f, "message", "user"), 3, () => run(f, input));
  assert.equal(fault.attempts, 4);
  assert.equal(fault.result.status, "sent", fault.result.error);
  assert.equal(f.requests.length, 1);
  assert.equal(f.effects(), 0);
  assert.deepEqual(f.sends, [answer().text]);
  const rows = await f.memory.readSession(f.id);
  assert.equal(rows.filter(row => row.role === "user" && row.text === input.text).length, 1);
  assert.equal(rows.filter(row => row.role === "assistant").length, 1);
  assert.ok(Array.isArray(f.requests[0].at(-1).content));
  assert.equal((await f.handle.receive(input)).duplicate, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.sends.length, 1);
  await assertTemporaryRemoved(fault.temporary);
});

test("an assistant metadata replacement recovers after a tool without rerunning the tool or sending twice", async t => {
  const f = await fixture(t), input = incoming("assistant-metadata", "执行一次并说明结果");
  f.behavior.model = number => number === 1 ? toolReply() : answer();
  const fault = await failRename(f.sessionFile, () => lastRowIs(f, "message", "assistant"), 2, () => run(f, input));
  assert.equal(fault.attempts, 3);
  assert.equal(fault.result.status, "sent", fault.result.error);
  assert.equal(f.requests.length, 2);
  assert.equal(f.effects(), 1);
  assert.deepEqual(f.sends, [answer().text]);
  const rows = await f.memory.readSession(f.id);
  assert.equal(rows.filter(row => row.role === "user").length, 1);
  assert.equal(rows.filter(row => row.type === "tool").length, 1);
  assert.equal(rows.filter(row => row.role === "assistant").length, 1);
  assert.equal((await f.handle.receive(input)).duplicate, true);
  assert.equal(f.effects(), 1);
  assert.equal(f.requests.length, 2);
  assert.equal(f.sends.length, 1);
  await assertTemporaryRemoved(fault.temporary);
});

test("exhausted user metadata retries retain one raw input and the old target without allowing a replay", async t => {
  const f = await fixture(t), input = incoming("user-permanent", "保留这条已接纳的原文");
  const fault = await failRename(f.sessionFile, () => lastRowIs(f, "message", "user"), Infinity, () => run(f, input));
  assert.equal(fault.attempts, 8);
  assert.equal(fault.result.status, "generation_failed");
  // The failed replacement kept its old target at every attempt. The subsequent
  // failure receipt may legitimately refresh this metadata copy's timestamp.
  const after = JSON.parse(await readFile(f.sessionFile, "utf8")), before = JSON.parse(fault.before);
  assert.deepEqual({ ...after, updatedAt: undefined }, { ...before, updatedAt: undefined });
  const rows = await f.memory.readSession(f.id);
  assert.equal(rows.filter(row => row.role === "user" && row.text === input.text).length, 1);
  assert.equal(rows.filter(row => row.role === "assistant").length, 0);
  await assertNoReplay(f, input, 0, 0);
  assert.equal((await f.memory.readSession(f.id)).filter(row => row.role === "user").length, 1);
  await assertTemporaryRemoved(fault.temporary);
});

test("exhausted usage-state retries after a completed tool do not rerun the action or deliver an unrecorded reply", async t => {
  const f = await fixture(t), input = incoming("tool-permanent", "执行一次外部动作");
  f.behavior.model = number => number === 1 ? toolReply() : answer();
  const fault = await failRename(f.stateFile, async source => f.effects() === 1 &&
    JSON.parse(await readFile(source, "utf8")).usage.chat.requests === 2, Infinity, () => run(f, input));
  assert.equal(fault.attempts, 8);
  assert.equal(fault.result.status, "generation_failed");
  assert.equal(await readFile(f.stateFile, "utf8"), fault.before);
  assert.equal((await f.engine.state(f.id)).usage.chat.requests, 1, "the failed replacement did not claim its usage was saved");
  const rows = await f.memory.readSession(f.id);
  assert.equal(rows.filter(row => row.type === "tool" && row.result === "动作已确认执行").length, 1);
  assert.equal(rows.filter(row => row.role === "assistant").length, 0);
  await assertNoReplay(f, input, 2, 1);
  await assertTemporaryRemoved(fault.temporary);
});

test("image-turn trace failure keeps facts, diary and history while reporting only safe storage details", async t => {
  const f = await fixture(t), input = incoming("trace-permanent", "查看图片并联系已有记录");
  await f.memory.appendEvent({ id: "old-input", type: "message", role: "user", text: "以前的完整原文", session: f.id,
    ts: "2026-10-01T02:00:00.000Z" });
  const oldRows = await f.memory.readSession(f.id);
  await f.engine.saveLocalFacts(f.id, "合成事实：喜欢蓝色");
  await f.engine.commitDiary(f.id, { version: 1, id: "old-diary", session: f.id, scope: "session", text: "已有日记保持原样",
    source_ids: oldRows.map(row => row.id), source_revision: diarySourceRevision(oldRows),
    created_at: "2026-10-02T02:00:00.000Z", time_range: collectTimes(undefined, oldRows).time_range });
  const originalState = await f.engine.state(f.id);
  const fault = await failRename(f.stateFile, async source =>
    JSON.parse(await readFile(source, "utf8")).trace.query === input.text, Infinity, () => run(f, input));
  assert.equal(fault.attempts, 8);
  assert.equal(fault.result.status, "generation_failed");
  assert.equal(f.requests.length, 0);
  assert.equal(await readFile(f.stateFile, "utf8"), fault.before);
  const state = await f.engine.state(f.id);
  assert.deepEqual(state.facts, originalState.facts);
  assert.deepEqual(state.diaries, originalState.diaries);
  assert.deepEqual(state.trace, originalState.trace);
  assert.deepEqual((await f.memory.readSession(f.id)).filter(row => row.id === "old-input"), oldRows);
  const rows = await archiveRows(f), errors = rows.filter(row => row.kind === "error");
  assert.equal(errors.length, 1);
  const storage = errors[0].data.storage;
  assert.ok(storage, "the image-safe execution error must retain structured storage diagnostics");
  assert.equal(storage.phase, "rename");
  assert.equal(storage.code, "EPERM");
  assert.equal(storage.attempts, fault.attempts);
  assert.match(storage.target, /state\.json$/);
  assert.ok(!storage.target.includes(f.id));
  assert.equal(rows.at(-1).data.status, "failed");
  assert.ok(f.warnings.some(args => args.some(value => value?.storage?.code === "EPERM")),
    "the warning must carry the same safe storage details");
  const reported = JSON.stringify({ result: fault.result.error, errors, warnings: f.warnings });
  for (const privateValue of [imageBase64, rawFailure, privatePath, f.root, fault.temporary, input.text])
    assert.ok(!reported.includes(privateValue) && !reported.includes(JSON.stringify(privateValue).slice(1, -1)),
      "failure diagnostics must not echo private material: " + privateValue);
  assert.doesNotMatch(reported, /data:image|PRIVATE_STORAGE_FIXTURE/);
  await assertTemporaryRemoved(fault.temporary);
});
