import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../core/ui/app.js", import.meta.url), "utf8");
const controller = source.slice(source.indexOf("class ConsoleApp {"), source.indexOf("const app = new ConsoleApp();"));
const { escapeHTML } = await import(new URL("../core/ui/api.js", import.meta.url).href);
const rich = await import(new URL("../core/ui/rich.js", import.meta.url).href);

function browser() {
  const live: Record<string, any> = {};
  const box = {
    innerHTML: "", scrollHeight: 200, clientHeight: 100, scrollTop: 100,
    querySelector: (selector: string) => live[selector] ?? null,
    querySelectorAll: () => [], insertAdjacentHTML(_: string, html: string) { this.innerHTML += html; },
  };
  let history: any[] = [];
  const api = async (path: string) => path === "/api/session/list" ? { items: [] }
    : { items: history, positions: history.map((_, i) => i), start: 0, end: history.length, total: history.length };
  const app = Object.create(runInNewContext(controller + "\nConsoleApp.prototype", {
    ...rich, e: escapeHTML, api, localStorage: {}, location: { origin: "http://localhost" }, WebSocket: class {},
    $: (id: string) => id === "messages" ? box : null,
  }));
  Object.assign(app, { state: { page: "chat", session: "s", messages: [], status: {}, chatBusy: true },
    generation: 1, sessionSync: 0, ensureChatScroll() {}, renderOutline() {}, syncRail() {}, updateConnection() {},
    updateChatControls() {}, syncView() {}, toast() {}, savedView() {}, saveChatView() {},
  });
  app.connect("chat");
  const emit = (frame: any, socket = app.chatWS) => socket.onmessage({ data: JSON.stringify(frame) });
  const reason = (round: number, text: string, extra: Record<string, unknown> = {}) =>
    emit({ type: "reasoning", turn: "t", round, text, ...extra });
  emit({ type: "started", turn: "t" });
  return { app, box, live, emit, reason, setHistory: (rows: any[]) => { history = rows; } };
}

test("网页默认折叠并转义，仅更新思考文字，工具续轮和标准字段替换都不动正文", () => {
  const { app, box, live, emit, reason } = browser();
  reason(1, "<sample>");
  assert.match(box.innerHTML, /<details class="chat-reasoning"><summary>思考过程<\/summary>/);
  assert.match(box.innerHTML, /&lt;sample&gt;/);
  assert.doesNotMatch(box.innerHTML, /<sample>|<details[^>]*\bopen/);
  const original = box.innerHTML;
  const body = { textContent: "<sample>", append(text: string) { this.textContent += text; } };
  const answer = { innerHTML: "" };
  live['.message[data-streaming="1"] .chat-reasoning-text'] = body;
  live['.message[data-streaming="1"] .chat-answer'] = answer;
  reason(1, " &");
  reason(2, " ");
  reason(2, "alias");
  assert.equal(body.textContent, "<sample> &\n\n alias");
  reason(2, "", { replace: true });
  assert.equal(body.textContent, "<sample> &");
  reason(2, "standard");
  assert.equal(body.textContent, "<sample> &\n\nstandard");
  emit({ type: "chunk", text: "**回答**" });
  assert.equal(answer.innerHTML, "<strong>回答</strong>");
  assert.equal(app.reply.text, "**回答**");
  assert.equal(box.innerHTML, original, "streaming keeps the disclosure element and its open state");
  emit({ type: "reset" });
  assert.doesNotMatch(box.innerHTML, /chat-reasoning|sample|回答/);
});

test("结束后仅本页同会话的确切助手消息保留思考，下一轮与其他会话不会继承", async () => {
  const { app, box, emit, reason, setHistory } = browser();
  reason(1, "synthetic trace");
  emit({ type: "chunk", text: "相同正文" });
  emit({ type: "done", messageId: "a2" });
  reason(1, "after done");
  setHistory(["a1", "a2"].map(id => ({ type: "message", id, role: "assistant", text: "相同正文" })));
  await app.syncSession({ id: "s" }, { adopt: true });
  assert.equal(app.state.messages[0].reasoning, undefined);
  assert.equal(app.state.messages[1].reasoning.rounds[0].text, "synthetic trace");
  app.renderMessages();
  assert.equal(box.innerHTML.match(/synthetic trace/g)?.length, 1);
  app.state.chatBusy = true;
  emit({ type: "started", turn: "next" });
  reason(1, "late from previous turn");
  assert.equal(app.reply, null);
  const oldSocket = app.chatWS;
  oldSocket.onclose();
  assert.equal(app.state.chatBusy, false);
  app.connect("chat");
  app.state.chatBusy = true;
  emit({ type: "started", turn: "new" });
  emit({ type: "started", turn: "old" }, oldSocket);
  emit({ type: "reasoning", turn: "old", round: 1, text: "from closed socket" }, oldSocket);
  assert.equal(app.turn, "new");
  assert.equal(app.reply, null);
  app.state.chatBusy = false;
  await app.syncSession({ id: "different" }, { adopt: true });
  assert.ok(app.state.messages.every((message: any) => !message.reasoning));
});

test("渠道开关独立保存，冲突时恢复旧值并保留模型草稿", async t => {
  const { renderBindings, bindBindings } = await import(new URL("../core/ui/views.js", import.meta.url).href);
  const config = { revision: "old", models: [], personas: [], providers: [], bindings: {} };
  const app: any = { state: { config }, toast() {} };
  assert.doesNotMatch(renderBindings(app), /id="channel-reasoning"[^>]*checked/);
  const toggle: any = { checked: false };
  const draft = { value: "unsaved-model" };
  const error = { textContent: "" };
  const form = { querySelector: () => draft };
  const nodes: Record<string, any> = { "#channel-reasoning": toggle, "#channel-reasoning-error": error, "#bindings-form": form };
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: (s: string) => nodes[s] } });
  let conflict = true;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "/api/config/channel-reasoning");
    assert.deepEqual(JSON.parse(String(options.body)), { revision: "old", enabled: true });
    return conflict ? Response.json({ error: "配置已更新，请刷新后重试" }, { status: 409 })
      : Response.json({ ...config, channelReasoningVisible: true, revision: "new" });
  });
  bindBindings(app);
  toggle.checked = true;
  await toggle.onchange();
  assert.equal(toggle.checked, false);
  assert.equal(app.state.config.revision, "old");
  assert.match(error.textContent, /刷新/);
  conflict = false;
  toggle.checked = true;
  await toggle.onchange();
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false);
  assert.equal(app.state.config.revision, "new");
  assert.match(renderBindings(app), /id="channel-reasoning"[^>]*checked/);
  assert.equal(draft.value, "unsaved-model");
});
