/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const raw = readFileSync(new URL("../core/ui/app.js", import.meta.url), "utf8");
const source = raw.slice(raw.indexOf("const $ ="), raw.indexOf("const app = new ConsoleApp();"));
const image = { mimeType: "image/png", dataUrl: "data:image/png;base64,AA==" };
type HistoryRow = { type: string; role: string; text: string };

function openPage(storage = new Map<string, string>()) {
  const sent: Record<string, unknown>[] = [];
  const nodes = new Map<string, FakeElement>();
  class FakeElement {
    id = "";
    value = "";
    disabled = false;
    textContent = "";
    actions = new Map<string, { onclick?: () => void }>();
    addEventListener() {}
    querySelectorAll() { return []; }
    querySelector(selector: string) {
      if (!this.actions.has(selector)) this.actions.set(selector, {});
      return this.actions.get(selector);
    }
    before(element: FakeElement) { nodes.set(element.id, element); }
    remove() { nodes.delete(this.id); }
  }
  for (const id of ["content", "extension-nav", "store-drawer", "dialog", "login-form",
    "refresh", "menu-toggle", "sidebar-scrim", "chat-input", "send", "composer-images", "connection-state"]) {
    nodes.set(id, new FakeElement());
  }
  class FakeWebSocket {
    static OPEN = 1;
    readyState = FakeWebSocket.OPEN;
    send(payload: string) { sent.push(JSON.parse(payload)); }
  }
  const history: HistoryRow[] = [];
  const App = vm.runInNewContext(source + "\nConsoleApp", {
    pages: {},
    document: {
      getElementById: (id: string) => nodes.get(id) ?? null,
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => new FakeElement(),
    },
    window: { addEventListener() {} },
    location: { origin: "http://localhost", hash: "" },
    localStorage: { getItem: () => null },
    sessionStorage: {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    TextEncoder,
    WebSocket: FakeWebSocket,
    api: async (url: string) => url === "/api/session/list"
      ? { items: [{ id: "A", name: "A" }] }
      : { items: history, positions: [], start: 0 },
    e: String,
    icon: () => "",
  });
  const app = new App();
  app.state.session = "A";
  app.state.config = { personas: [], models: [{ id: "m", enabled: true }], bindings: { chat: "m" } };
  app.state.status = { persona: "p" };
  app.renderMessages = () => {};
  app.connect("chat");
  const input = nodes.get("chat-input")!;
  return { app, input, sent, nodes, history };
}

function disconnectWithImage(page: ReturnType<typeof openPage>, text = "") {
  const { app, input } = page;
  input.value = text;
  app.state.pendingImages.push(image);
  app.sendMessage();
  app.chatWS.onclose();
}

test("a disconnected image stays out of later text sends until explicitly restored", () => {
  const page = openPage();
  disconnectWithImage(page);
  const { app, input, sent, nodes } = page;
  assert.equal(app.state.pendingAttachmentsBySession.A.images[0], image);
  assert.equal(app.composerImages().length, 0);

  app.connect("chat");
  input.value = "纯文字";
  app.sendMessage();
  assert.equal(sent[1].text, "纯文字");
  assert.equal(Object.hasOwn(sent[1], "images"), false);
  app.chatWS.onmessage({ data: JSON.stringify({ type: "done" }) });
  assert.equal(app.state.pendingAttachmentsBySession.A.images[0], image);

  nodes.get("pending-attachments")!.querySelector("[data-restore-attachments]")!.onclick!();
  assert.equal(app.composerImages()[0], image);
  assert.equal(app.state.pendingAttachmentsBySession.A, undefined);
  assert.equal(nodes.has("pending-attachments"), false);
});

test("a full refresh recovers an unsaved image and confirms it only after matching history loads", async () => {
  const storage = new Map<string, string>();
  disconnectWithImage(openPage(storage));
  const { app, nodes, history } = openPage(storage);
  history.push({ type: "message", role: "user", text: "" });
  history.push(...Array.from({ length: 8 }, () => ({ type: "message", role: "assistant", text: "回复" })));

  await app.syncSession({ id: "A" }, { adopt: true });
  assert.equal(app.state.pendingAttachmentsBySession.A.images[0].dataUrl, image.dataUrl);
  assert.equal(app.state.pendingAttachmentsBySession.A.images[0].mimeType, image.mimeType);
  assert.equal(app.composerImages().length, 0);
  assert.equal(nodes.has("pending-attachments"), true);

  history.push({ type: "message", role: "user", text: "" });
  await app.syncSession({ id: "A" }, { adopt: true });
  assert.equal(app.state.pendingAttachmentsBySession.A, undefined);
  assert.equal(nodes.has("pending-attachments"), false);
  assert.equal(openPage(storage).app.state.pendingAttachmentsBySession.A, undefined);
});

test("an error keeps attachments explicit and a storage overflow keeps the notice after refresh", () => {
  const storage = new Map<string, string>();
  const { app } = openPage(storage);
  const largeImage = { ...image, dataUrl: image.dataUrl + "A".repeat(4 * 1024 * 1024) };
  app.state.pendingImages.push(largeImage);
  app.sendMessage();
  app.toast = () => {};
  app.chatWS.onmessage({ data: JSON.stringify({ type: "error", entered: false, error: "失败" }) });
  assert.equal(app.state.pendingAttachmentsBySession.A.images[0], largeImage);
  assert.equal(app.composerImages().length, 0);

  const refreshed = openPage(storage);
  refreshed.app.renderPendingImages();
  assert.equal(refreshed.app.state.pendingAttachmentsBySession.A.images.length, 0);
  assert.equal(refreshed.nodes.get("pending-attachments")?.textContent, "上次有一轮附件没确认，去历史里看看");
});
