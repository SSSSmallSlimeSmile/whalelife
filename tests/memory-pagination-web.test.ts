/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boot } from "../core/index.ts";
import type { DeliveryReference } from "../core/plugin-api.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

async function knowledgeHost(t: TestContext) {
  const root = await temporaryDirectory("whale-knowledge-http-");
  let app: Awaited<ReturnType<typeof boot>> | undefined;
  t.after(async () => { await app?.close(); });
  await mkdir(join(root, "config"));
  await writeFile(join(root, "config/config.json"), JSON.stringify({
    web: { host: "127.0.0.1", port: 0, open_browser_on_start: false }, providers: [],
    personas: { none: { name: "隔离测试", file: "persona.md" } },
    channels: { web: { persona: "none" } }, memory: { root: "memory" }, log: { level: "error" },
  }));
  app = await boot(root);
  return app;
}

test("knowledge HTTP returns only requested pages, filters on the server and rejects invalid bounds", async t => {
  const app = await knowledgeHost(t);
  app.llm.chat = async () => { throw Error("Pagination must never call a model"); };
  for (let i = 0; i < 63; i++) await app.memory.appendEvent({
    session: "one", type: "message", role: "user", id: `page_${i}`,
    text: `SYNTHETIC_PAGE_ONLY_${i} 海盐冰淇淋`, ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  });
  await app.memory.appendEvent({ session: "two", type: "message", role: "user", text: "PRIVATE_OTHER_SESSION 海盐冰淇淋" });
  const original = await app.memory.readSession("one"), trace = (await app.memoryEngine.state("one")).trace;
  const base = "http://127.0.0.1:" + (app.web.server.address() as any).port;
  assert.equal((await fetch(base + "/api/memory/knowledge?id=one&offset=25&limit=25")).status, 401);
  const login = await fetch(base + "/api/login", { method: "POST", body: "{}" });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const get = (params = "") => fetch(base + "/api/memory/knowledge?id=one" + params, { headers: { Cookie: cookie } });
  const first = await (await get()).json();
  assert.deepEqual([first.total, first.offset, first.limit, first.items.length], [63, 0, 25, 25]);
  assert.deepEqual(first.items.map((x: any) => x.id), Array.from({ length: 25 }, (_, i) => `page_${62 - i}`));
  const secondResponse = await get("&offset=25&limit=25");
  assert.equal(secondResponse.status, 200);
  const serialized = await secondResponse.text(), second = JSON.parse(serialized);
  assert.deepEqual([second.total, second.offset, second.limit, second.items.length], [63, 25, 25, 25]);
  assert.equal(second.items[0].id, "page_37");
  assert.doesNotMatch(serialized, /SYNTHETIC_PAGE_ONLY_62|PRIVATE_OTHER_SESSION/);
  const last = await (await get("&offset=999&limit=25")).json();
  assert.deepEqual([last.offset, last.items.length], [50, 13]);
  const matches = await (await get("&query=" + encodeURIComponent("海盐冰淇淋") + "&offset=25&limit=25")).json();
  assert.deepEqual([matches.total, matches.offset, matches.items.length], [63, 25, 25]);
  const absent = await (await get("&query=unmatched_unique_word&offset=25&limit=25")).json();
  assert.deepEqual([absent.total, absent.offset, absent.items.length], [0, 0, 0]);
  for (const params of ["&offset=-1", "&offset=1.5", "&offset=NaN", "&offset=9007199254740992", "&limit=0", "&limit=101", "&limit=Infinity"]) {
    const bad = await get(params);
    assert.equal(bad.status, 400, params);
  }
  assert.deepEqual((await app.memoryEngine.state("one")).trace, trace);
  assert.deepEqual(await app.memory.readSession("one"), original);
});

test("knowledge HTTP resolves only this page's confirmed local receipts, keeping original history and shared routes private", async t => {
  const app = await knowledgeHost(t);
  const lookup: DeliveryReference[][] = [];
  const send = t.mock.fn(async () => { throw Error("Inspection must not send messages"); });
  const model = t.mock.method(app.llm, "chat", async () => { throw Error("Inspection must not use a model"); });
  app.channels.register({ id: "example", account: "PRIVATE_ACCOUNT", persona: "none", send,
    async describeDeliveries(entries: DeliveryReference[], options: { signal: AbortSignal }) {
      assert.ok(options.signal instanceof AbortSignal);
      lookup.push(entries);
      return entries.map(({ deliveryId }) => ({ deliveryId, action: "接话", sentParts: 2 }));
    },
  }, "transport");
  const marker = "[示例 临时私聊；正文不留存；指纹 " + "ab".repeat(32) + "]";
  const receipt = {
    type: "channel_receipt", session: "one", channel: "example", account: "PRIVATE_ACCOUNT", peer: "PRIVATE_PEER",
    origin: { plugin: "transport", channel: "example", platform: "示例私聊" }, direction: "out",
    status: "sent", external_message_id: "PRIVATE_MESSAGE", delivery_id: "delivery-one", text: marker,
    ts: "2026-01-01T01:00:00Z",
  };
  await app.memory.appendEvent(receipt);
  await app.memory.appendEvent({ ...receipt, delivery_id: "ordinary", text: "ordinaryword", ts: "2026-01-01T02:00:00Z" });
  await app.memory.appendEvent({ ...receipt, delivery_id: "quoted", text: "示例\n" + marker, ts: "2026-01-01T03:00:00Z" });
  await app.memory.appendEvent({ session: "one", type: "message", role: "user", text: marker, ts: "2026-01-01T04:00:00Z" });
  await app.memory.appendEvent({ ...receipt, session: "two", peer: "PRIVATE_SHARED_PEER", delivery_id: "shared" });
  const shared = await app.memoryEngine.createSpace("测试共享");
  for (const session of ["one", "two"]) {
    const state = await app.memoryEngine.state(session);
    await app.memoryEngine.settings(session, state.settings, [shared.id]);
  }
  const sharedRecord = (await app.memoryEngine.inspect("two")).items[0];
  await app.memoryEngine.change("two", sharedRecord.id, "share", shared.id);
  const originals = await Promise.all(["one", "two"].map(id => app.memory.readSession(id)));
  const base = "http://127.0.0.1:" + app.web.server.address().port;
  const login = await fetch(base + "/api/login", { method: "POST", body: "{}" });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const get = async (params: string) => {
    const response = await fetch(base + "/api/memory/knowledge?id=one&" + params, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.doesNotMatch(raw, /PRIVATE_(?:ACCOUNT|PEER|MESSAGE|SHARED_PEER)/);
    return JSON.parse(raw);
  };
  const first = await get("limit=3");
  assert.equal(first.total, 5);
  assert.deepEqual(first.items.map((item: any) => item.text), [marker, "示例\n" + marker, "ordinaryword"]);
  assert.ok(first.items.every((item: any) => !("delivery_display" in item)));
  assert.equal((await get("query=ordinaryword")).total, 1);
  assert.deepEqual(lookup, []);
  const last = await get("offset=3&limit=3");
  assert.equal(last.items.length, 2);
  assert.deepEqual(last.items.find((item: any) => item.delivery_id === "delivery-one").delivery_display,
    { action: "接话", sentParts: 2 });
  assert.deepEqual(last.items.find((item: any) => item.shared_space)?.delivery_display, {});
  assert.deepEqual(lookup, [[{ sessionId: "one", peer: "PRIVATE_PEER", messageId: "PRIVATE_MESSAGE", deliveryId: "delivery-one" }]]);
  assert.deepEqual(await Promise.all(["one", "two"].map(id => app.memory.readSession(id))), originals);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(model.mock.callCount(), 0);
});
