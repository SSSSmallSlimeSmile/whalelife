/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { temporaryDirectory } from "./temporary-directory.ts";
import { ModelConfig, resolveChatModel } from "../core/model-config.ts";
import { Logger } from "../core/logger.ts";
import { LLM } from "../core/llm.ts";

const { renderModels, configWithDraft } = await import(new URL("../core/ui/models.js", import.meta.url).href);

async function requestFixture(t: TestContext) {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.setHeader("Content-Type", "text/event-stream");
    res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const root = await temporaryDirectory("whale-reasoning-request-");
  await mkdir(join(root, "config"));
  const file = join(root, "config/config.json");
  const config: any = {
    providers: [{ id: "mock", base_url: `http://127.0.0.1:${(server.address() as any).port}/v1`, model: "mock-chat", api_key: "" }],
    personas: { test: { name: "test", provider: "mock", file: "memory/personas/test.md", permission: "off" } },
    channels: { web: { persona: "test", permission: "off" } },
    memory: { root: "memory" },
  };
  await writeFile(file, JSON.stringify(config));
  const logger = new Logger(join(root, "logs"));
  const manager = new ModelConfig(root, config, logger);
  const llm = new LLM(logger);
  return { requests, file, root, config, logger, manager, llm };
}

test("reasoning parameters round-trip through UI save, disk and chat without adding defaults", async t => {
  const { requests, file, config, manager, llm } = await requestFixture(t);
  const cases = [
    {},
    { reasoning_effort: "low", temperature: 0.3, thinking: { type: "disabled", budget_tokens: 1024 } },
    { reasoning_effort: "max", temperature: 0.3, thinking: { type: "enabled", budget_tokens: 1024 } },
    { reasoning_effort: "vendor-custom", thinking: { custom: true } },
    { temperature: 0.3, thinking: { type: "disabled", budget_tokens: 1024 } },
  ];
  for (const parameters of cases) {
    const snapshot = manager.snapshot();
    const app: any = { state: { config: snapshot, modelFilter: "chat" } };
    renderModels(app);
    const draft = app.state.modelDraft;
    draft.parametersText = JSON.stringify(parameters);
    const next = configWithDraft({
      ...structuredClone(snapshot),
      personaModels: Object.fromEntries(snapshot.personas.map(p => [p.id, p.model])),
    }, draft);
    await manager.save(next);
    const saved = manager.snapshot().models.find((m: any) => m.id === draft.id)!;
    assert.deepEqual(saved.parameters, parameters);
    const disk = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(disk.models.find((m: any) => m.id === draft.id).parameters, parameters);
    assert.equal((await llm.chat({ provider: resolveChatModel(config, "test"), messages: [{ role: "user", content: "test" }] })).text, "ok");
    const body = requests.at(-1);
    const { model, messages, stream, stream_options, ...sentParameters } = body;
    assert.deepEqual(sentParameters, parameters);
    assert.equal(model, "mock-chat");
    assert.deepEqual(messages, [{ role: "user", content: "test" }]);
    assert.equal(stream, true);
    assert.deepEqual(stream_options, { include_usage: true });
  }
  assert.equal(requests.length, cases.length, "saving and rendering must not request a model or retry");
});

test("reasoning language is opt-in per saved model and only changes the outgoing system instruction", async t => {
  const { requests, file, root, config, manager, logger, llm } = await requestFixture(t);
  const snapshot = manager.snapshot();
  const app: any = { state: { config: snapshot, modelFilter: "chat" } };
  renderModels(app);
  const draft = app.state.modelDraft;
  const edit = (manager: ModelConfig) => ({
    ...manager.snapshot(), personaModels: { test: null },
  });
  draft.reasoningLanguage = "zh";
  const next = configWithDraft(edit(manager), draft);
  next.models.push({ ...next.models[0], id: "sibling", reasoning_language: null });
  await manager.save(next);
  const reloaded = new ModelConfig(root, config, logger);
  assert.equal(reloaded.snapshot().models[0].reasoning_language, "zh");
  assert.equal(Object.hasOwn(reloaded.snapshot().models[1], "reasoning_language"), false);
  // Older clients omit the setting even when saving changes to this model.
  const oldClient = edit(reloaded);
  delete oldClient.models[0].reasoning_language;
  await reloaded.save(oldClient);
  assert.equal(JSON.parse(await readFile(file, "utf8")).models[0].reasoning_language, "zh");
  for (const unsupported of ["en", "arbitrary instructions", true]) {
    const invalid = edit(reloaded) as any;
    invalid.models[0].reasoning_language = unsupported;
    await assert.rejects(reloaded.save(invalid), /思考语言/);
  }
  const persona = { role: "system", content: "You are Mira. Answer in French." };
  const question = { role: "user", content: "Describe the weather in French." };
  const messages = [persona, question], original = structuredClone(messages);
  const provider = resolveChatModel(config, "test");
  await llm.chat({ provider, messages });
  const first = requests.at(-1);
  assert.deepEqual(messages, original);
  assert.equal(first.messages.length, 2);
  assert.ok(first.messages[0].content.startsWith(persona.content + "\n\n"));
  assert.match(first.messages[0].content, /优先使用中文思考/);
  assert.match(first.messages[0].content, /最终回复.*人格和用户要求/);
  assert.deepEqual(first.messages[1], question);
  assert.equal(Object.hasOwn(first, "reasoning_language"), false);
  const call = { role: "assistant", content: null, reasoning_content: "fixture",
    tool_calls: [{ id: "wx", type: "function", function: { name: "weather", arguments: "{}" } }] };
  const result = { role: "tool", tool_call_id: "wx", content: "rain" };
  await llm.chat({ provider, messages: [...messages, call, result] });
  assert.deepEqual(requests.at(-1).messages, [...first.messages, call, result]);
  await llm.chat({ provider, messages: [question] });
  assert.deepEqual(requests.at(-1).messages, [
    { role: "system", content: first.messages[0].content.slice(persona.content.length + 2) }, question,
  ]);
  // Returning to the default restores the exact original messages.
  const resetApp: any = { state: { config: reloaded.snapshot(), modelFilter: "chat" } };
  renderModels(resetApp);
  resetApp.state.modelDraft.reasoningLanguage = "";
  await reloaded.save(configWithDraft(edit(reloaded), resetApp.state.modelDraft));
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, "utf8")).models[0], "reasoning_language"), false);
  await llm.chat({ provider: resolveChatModel(config, "test"), messages });
  assert.deepEqual(requests.at(-1).messages, original);
  assert.equal(requests.length, 4);
});
