/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boot } from "../core/index.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

const sentinel = "BACKGROUND_ORIGINAL_MARKER_星屿";
const reply = (text = "模拟普通回答", toolCalls: any[] = []) => ({ text, toolCalls,
  usage: { prompt_tokens: 32, completion_tokens: 4 } });
const requestText = (request: any) => JSON.stringify(request.messages);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  const root = await temporaryDirectory("whale-session-background-");
  const requests: any[] = [], events: string[] = [], releases: (() => void)[] = [];
  let app: any, model: (request: any) => any = () => reply();
  t.after(async () => { releases.forEach(release => release()); await app?.close(); });
  await mkdir(join(root, "config"));
  await mkdir(join(root, "plugins/background-probe"), { recursive: true });
  await writeFile(join(root, "plugins/background-probe/plugin.yaml"),
    'id: background-probe\nname: Background probe\nversion: 1.0.0\ndescription: Synthetic isolated fixture\napiVersion: "1"\n');
  await writeFile(join(root, "plugins/background-probe/index.ts"), `export function apply(ctx) {
    let received;
    const channel = ctx.channels.register({ id: 'background-channel', account: 'synthetic', persona: 'a',
      name: '模拟 QQ 渠道', send: async () => {} });
    ctx.tools.register({ name: 'save_background_probe', description: 'Save synthetic background', schema: {}, danger: 'safe',
      async run(args, session) {
        received = await ctx.sessions.appendContext({ sessionId: session.id, persona: session.personaId,
          key: 'inside-tool', parts: ['SAVED_FROM_RUNNING_TOOL'], author: 'plugin' });
        return '已保存';
      } });
    ctx.provide('background-probe', {
      supported: () => typeof ctx.sessions.appendContext === 'function',
      save: input => ctx.sessions.appendContext(input),
      run: input => ctx.sessions.run(input),
      transient: input => ctx.sessions.runTransient(input),
      bind: id => channel.bind('friend', id),
      receive: id => channel.receive({ peer: 'friend', sender: 'synthetic-user', messageId: id, text: '继续说吧' }),
      received: () => received,
    });
  }`);
  await writeFile(join(root, "a.md"), "虚构人格甲，简洁回答。");
  await writeFile(join(root, "b.md"), "虚构人格乙，简洁回答。");
  await writeFile(join(root, "config/config.json"), JSON.stringify({
    log: { level: "error" }, web: { host: "127.0.0.1", port: 0 },
    providers: [{ id: "mock", base_url: "https://unused.invalid/v1", api_key: "synthetic" }],
    models: [{ id: "chat", provider: "mock", model: "synthetic-model", type: "chat", enabled: true, context_window: 128000 }],
    model_bindings: { chat: "chat" },
    personas: { a: { name: "人格甲", file: "a.md", permission: "full" }, b: { name: "人格乙", file: "b.md", permission: "off" } },
    channels: { web: { persona: "a", permission: "off" } },
    memory: { root: "memory", diary_enabled: false, history_scope: "session" },
  }));
  const open = async () => {
    app = await boot(root);
    app.llm.chat = async (request: any) => { requests.push(structuredClone(request.messages ? { messages: request.messages } : request)); return model(request); };
    app.runtime.events.on("channel/message", () => events.push("user"));
    app.runtime.events.on("channel/reply", () => events.push("assistant"));
  };
  await open();
  const id = await app.sessions.current(), other = await app.sessions.create("Other");
  const state = await app.memoryEngine.state(id);
  await app.memoryEngine.settings(id, { ...state.settings, enabled: false }, state.memberships);
  const api = () => app.runtime.services.get("background-probe").value;
  return { root, id, other, requests, events, releases, api,
    get app() { return app; },
    input: (patch: any = {}) => ({ sessionId: id, persona: "a", key: "one-table", parts: [sentinel], author: "persona",
      origin: { platform: "测试平台", action: "保存原文" }, ...patch }),
    web: (text = "继续说吧", session = id) => app.channels.web(session, text, () => {}),
    model: (next: typeof model) => { model = next; },
    restart: async () => { await app.close(); await open(); },
  };
}

test("silent background crosses real plugin RPC without model calls or chat events, then Web and channel see original parts", async t => {
  const f = await fixture(t);
  assert.equal(await f.api().supported(), true);
  const parts = [sentinel + " 开始", "完整中段🐳".repeat(220), "BACKGROUND_LAST_PART"];
  const receipt = await f.api().save(f.input({ parts }));
  assert.equal(receipt.duplicate, false);
  assert.equal(receipt.recordIds.length, 3);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.events, []);
  const rows = await f.app.memory.readSession(f.id);
  assert.deepEqual(rows.map((row: any) => row.type), Array(3).fill("plugin_context"));
  assert.deepEqual(rows.map((row: any) => row.text), parts);
  assert.deepEqual(rows.map((row: any) => row.id), receipt.recordIds);
  assert.ok(rows.every((row: any) => row.persona_id === "a" && row.owner === "background-probe"));
  assert.equal((await f.app.memory.readConversationPage(f.id, 20)).items.length, 0);
  const usageBefore = structuredClone((await f.app.memoryEngine.state(f.id)).usage);
  assert.equal(usageBefore.chat.requests, 0);
  assert.equal(usageBefore.memory.requests, 0);
  await f.web();
  const text = requestText(f.requests.at(-1));
  for (const part of parts) assert.ok(text.includes(part));
  assert.ok(text.indexOf(parts[0]) < text.indexOf(parts[1]) && text.indexOf(parts[1]) < text.indexOf(parts[2]));
  assert.match(text, /background-probe|测试平台/);
  await f.api().bind(f.id);
  await f.api().receive("channel-next");
  assert.ok(requestText(f.requests.at(-1)).includes(sentinel));
  assert.equal(f.requests.length, 2, "only the two explicit conversations use the model");
});

test("background follows session/persona history policy but never enters history-disabled or isolated input", async t => {
  const f = await fixture(t);
  await f.api().save(f.input());
  await f.web("你好", f.other);
  assert.ok(!requestText(f.requests.at(-1)).includes(sentinel));
  f.app.config.channels.web.persona = "b";
  await f.web();
  assert.ok(requestText(f.requests.at(-1)).includes(sentinel), "session scope shares permitted history across personas");
  await f.app.memory.saveSessionMeta(f.id, { context: { history_scope: "persona" } });
  await f.api().save(f.input({ key: "late-a", parts: ["LATE_A_ONLY"] }));
  await f.web("B_NEXT_TURN");
  const scoped = requestText(f.requests.at(-1));
  assert.ok(!scoped.includes(sentinel) && !scoped.includes("LATE_A_ONLY"));
  assert.ok(scoped.includes("模拟普通回答"), "old-persona receipt does not cut the current persona's ordinary history");
  await f.app.memory.saveSessionMeta(f.id, { context: { history_scope: "session", history_enabled: false } });
  await f.web();
  assert.ok(!requestText(f.requests.at(-1)).includes(sentinel));
  await f.app.memory.saveSessionMeta(f.id, { context: { history_scope: "session", history_enabled: true } });
  await f.api().transient({ sessionId: f.id, persona: "a", text: "只处理当前任务", context: { mode: "isolated", tools: [] } });
  assert.ok(!requestText(f.requests.at(-1)).includes(sentinel));
  await f.web();
  assert.ok(requestText(f.requests.at(-1)).includes(sentinel));
});

test("persistent receipt survives reload and backup restore, keeps idempotency, and rejects deleted session writes", async t => {
  const f = await fixture(t);
  const input = f.input(), original = await f.api().save(input);
  const old = f.api();
  await f.app.runtime.action("background-probe", "stop");
  await assert.rejects(async () => old.save(input), /停用|停止|关闭|失效/);
  await f.app.runtime.action("background-probe", "start");
  assert.deepEqual(await f.api().save(input), { ...original, duplicate: true });
  await f.restart();
  assert.deepEqual(await f.api().save(input), { ...original, duplicate: true });
  await assert.rejects(f.api().save(f.input({ parts: ["conflicting"] })), (error: any) => error.code === "CONTEXT_KEY_CONFLICT");
  const backup = await f.app.memoryAdmin.backup();
  await f.api().save(f.input({ key: "after-backup", parts: ["AFTER_BACKUP_ONLY"] }));
  await f.app.memoryAdmin.restore({ id: backup.id });
  assert.deepEqual((await f.app.memory.readSession(f.id)).map((row: any) => row.text), [sentinel]);
  assert.deepEqual(await f.api().save(input), { ...original, duplicate: true });
  await f.app.memoryAdmin.deleteSession({ id: f.id });
  await assert.rejects(f.api().save(f.input({ key: "must-not-recreate" })), /删除|不存在|有效会话/);
  assert.equal(f.requests.length, 0);
});

test("saving needs persona identity but no usable model, and increases the subsequent context estimate", async t => {
  const f = await fixture(t);
  await f.web();
  const before = await f.app.sessions.contextStatus(f.id);
  const original = f.app.config.model_bindings.chat;
  f.app.config.model_bindings.chat = null;
  await f.api().save(f.input({ parts: [sentinel + "详细内容".repeat(500)] }));
  assert.equal(f.requests.length, 1, "saving never resolves or invokes an unavailable model");
  f.app.config.model_bindings.chat = original;
  const after = await f.app.sessions.contextStatus(f.id);
  assert.ok(after.context_estimate.input_tokens > before.context_estimate.input_tokens);
  assert.equal(after.usage.settings_changed, true);
  assert.equal(after.stored_messages, before.stored_messages);
  assert.equal(after.available_messages, before.available_messages);
  const entered = deferred(), release = deferred();
  f.releases.push(release.resolve);
  f.model(async () => { entered.resolve(); await release.promise; return reply(); });
  const pending = f.web();
  await entered.promise;
  await f.api().save(f.input({ key: "during-generation", parts: ["DURING_GENERATION_ONLY".repeat(200)] }));
  assert.ok(!requestText(f.requests.at(-1)).includes("DURING_GENERATION_ONLY"),
    "a late receipt cannot be claimed as input to an already-started request");
  release.resolve();
  await pending;
  assert.equal((await f.app.sessions.contextStatus(f.id)).usage.settings_changed, true,
    "finishing an older request does not mark the late background as already measured");
});

test("queued background writes respect maintenance and plugin cancellation without committing data", async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  f.releases.push(release.resolve);
  const original = f.app.memory.appendContext.bind(f.app.memory);
  t.mock.method(f.app.memory, "appendContext", (...args: any[]) => { entered.resolve(); return original(...args); });
  const gate = f.app.memory.serial(() => release.promise);
  const pending = assert.rejects(f.api().save(f.input()), /维护/);
  await entered.promise;
  f.app.sessions.memoryMaintenance = true;
  release.resolve();
  await Promise.all([gate, pending]);
  f.app.sessions.memoryMaintenance = false;
  assert.deepEqual(await f.app.memory.readSession(f.id), []);
  const entered2 = deferred(), release2 = deferred();
  f.releases.push(release2.resolve);
  t.mock.method(f.app.memory, "appendContext", (...args: any[]) => { entered2.resolve(); return original(...args); });
  const gate2 = f.app.memory.serial(() => release2.promise);
  const stopped = assert.rejects(f.api().save(f.input()), /停用|停止|关闭|失效|取消/);
  await entered2.promise;
  const lifetime = f.app.runtime.records.get("background-probe").controller.signal;
  const cancelled = new Promise<void>(resolve => lifetime.addEventListener("abort", () => resolve(), { once: true }));
  const stopping = f.app.runtime.action("background-probe", "stop");
  // Management persists the disabled choice before cancelling the instance.
  // Wait for that actual cancellation instead of racing disk I/O with setImmediate.
  await cancelled;
  release2.resolve();
  await Promise.all([gate2, stopped, stopping]);
  assert.deepEqual(await f.app.memory.readSession(f.id), []);
});

test("an executing tool can save background without waiting on its own conversation", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.model(request => request.messages.some((row: any) => row.role === "tool") ? reply()
    : reply("", [{ id: "save-once", name: "save_background_probe", arguments: "{}" }]));
  await f.api().run({ sessionId: f.id, persona: "a", text: "保存测试资料", permission: "full" });
  assert.equal(f.requests.length, 2);
  assert.ok(await f.api().received());
  assert.deepEqual((await f.app.memory.readSession(f.id)).filter((row: any) => row.type === "plugin_context")
    .map((row: any) => row.text), ["SAVED_FROM_RUNNING_TOOL"]);
  f.model(() => reply());
  await f.web();
  assert.ok(requestText(f.requests.at(-1)).includes("SAVED_FROM_RUNNING_TOOL"));
});

test("oversized current context fails before generation without discarding persisted background", async t => {
  const f = await fixture(t);
  const content = sentinel + "完整原文".repeat(3000);
  const saved = await f.api().save(f.input({ parts: [content] }));
  f.app.config.models[0].context_window = 3000;
  await assert.rejects(f.web(), /上下文.*容量|模型容量/);
  assert.equal(f.requests.length, 0);
  const rows = (await f.app.memory.readSession(f.id)).filter((row: any) => row.type === "plugin_context");
  assert.deepEqual(rows.map((row: any) => row.id), saved.recordIds);
  assert.equal(rows[0].text, content);
});
