/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from "node:test";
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

test("reasoning parameters round-trip through UI save, disk and chat without adding defaults", async t => {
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
