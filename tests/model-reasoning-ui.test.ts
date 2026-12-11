/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { renderModels, bindModels, configWithDraft, configWithModels } = await import(
  new URL("../core/ui/models.js", import.meta.url).href
);

function fixture(parameters: Record<string, unknown> = {}) {
  return {
    revision: "reasoning-one",
    providers: [
      { id: "relay", name: "Relay", protocol: "openai-compatible", base_url: "https://relay.invalid/v1",
        has_key: true, enabled: true, timeout_seconds: 120, proxy_url: "" },
      { id: "plugin", name: "Plugin", protocol: "custom", base_url: "https://plugin.invalid/v1",
        enabled: true, timeout_seconds: 120, proxy_url: "" },
    ],
    models: [
      { id: "first", provider: "relay", type: "chat", model: "deepseek-vendor", name: "First",
        enabled: true, parameters, dimensions: null },
      { id: "second", provider: "relay", type: "chat", model: "second-chat", name: "Second",
        enabled: true, parameters: { reasoning_effort: "vendor-level", thinking: { type: "adaptive", budget_tokens: 3000 } }, dimensions: null },
      { id: "embedding", provider: "relay", type: "embedding", model: "vector", name: "Embedding",
        enabled: true, parameters: { dimensions: 1024 }, dimensions: 1024 },
      { id: "external", provider: "plugin", type: "chat", model: "external", name: "External",
        enabled: true, parameters: { reasoning_effort: "plugin-specific" }, dimensions: null },
    ],
    bindings: { chat: "first", embedding: "embedding" }, personas: [],
  };
}

function appFor(config: any = fixture(), type = "chat", selection = "first") {
  return { state: { config, modelFilter: type, modelSelection: selection, modelDraft: null, page: "models" } } as any;
}

function formData(t: any) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "FormData")!;
  class FixtureFormData {
    form: any;
    constructor(form: any) { this.form = form; }
    has(name: string) { return this.form.values.has(name); }
    get(name: string) { return this.form.values.get(name) ?? null; }
  }
  Object.defineProperty(globalThis, "FormData", { ...original, value: FixtureFormData });
  t.after(() => Object.defineProperty(globalThis, "FormData", original));
  t.mock.method(globalThis, "fetch", async () => assert.fail("editing reasoning settings must not make model requests"));
}

// Form values and node values share storage, as real controls do. Updating a
// select's options also updates its selected value before the next event.
function harness(app: any = appFor()) {
  const html = renderModels(app), draft = app.state.modelDraft, values = new Map<string, string>();
  for (const key of ["name", "providerName", "template", "protocol", "base_url", "api_key", "model", "timeout_seconds",
    "proxy_url", "dimensions", "context_window", "parametersText", "compatibilityAssistant", "reasoningLanguage"])
    values.set(key, draft[key] ?? "");
  for (const key of ["enabled", "clear_key", "use"]) if (draft[key]) values.set(key, "on");
  const effortMarkup = html.match(/<select[^>]*name="reasoningEffort"[^>]*>([\s\S]*?)<\/select>/)?.[1];
  const nodes = new Map<string, any>();
  const node = (selector: string): any => {
    if (selector === "[name=reasoningEffort]" && effortMarkup === undefined) return null;
    if (!nodes.has(selector)) {
      const name = selector.match(/^\[name=([^\]]+)\]$/)?.[1];
      let markup = "", value = "";
      nodes.set(selector, {
        name, disabled: false, hidden: false, textContent: "",
        get value() { return name ? values.get(name) ?? "" : value; },
        set value(next: string) { if (name) values.set(name, next); else value = next; },
        get innerHTML() { return markup; },
        set innerHTML(next: string) {
          markup = next;
          if (name === "reasoningEffort") values.set(name, next.match(/<option value="([^"]*)" selected/)?.[1] ?? "");
        },
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener(event: string, handler: any) { this[`on${event}`] = handler; },
      });
    }
    return nodes.get(selector);
  };
  if (effortMarkup !== undefined) node("[name=reasoningEffort]").innerHTML = effortMarkup;
  const form: any = { values, elements: { template: node("[name=template]") }, reportValidity: () => true,
    querySelector: node, querySelectorAll: () => [] };
  app.content = { querySelectorAll: () => [], querySelector: (selector: string) => selector === "#connection-form" ? form : null };
  app.configDraft = () => structuredClone(app.state.config);
  app.render = () => {};
  bindModels(app);
  return { app, form, draft, values, node, html };
}

function choose(h: ReturnType<typeof harness>, level: string) {
  const effort = h.node("[name=reasoningEffort]");
  effort.value = level;
  h.form.oninput({ target: effort });
  effort.onchange();
}

test("ordinary saves preserve default, disabled, nested and unknown reasoning parameters", async t => {
  formData(t);
  const cases = [
    {},
    { reasoning_effort: "high", temperature: 0.4 },
    { reasoning_effort: "low", thinking: { type: "disabled", budget_tokens: 2048 }, custom: { nested: [1, 2] } },
    { reasoning_effort: "vendor-special", thinking: { type: "adaptive", budget_tokens: 4096 } },
    { reasoning_effort: { vendor: "custom" }, thinking: ["vendor-format"] },
  ];
  for (const parameters of cases) {
    const config = fixture(parameters), before = structuredClone(config), h = harness(appFor(config));
    assert.equal(h.draft.dirty, false);
    assert.deepEqual(configWithDraft(h.app.configDraft(), h.draft).models[0].parameters, parameters);
    h.values.set("name", "Renamed");
    h.form.oninput({ target: { name: "name" } });
    let saved: any;
    h.app.saveConfig = async (next: any) => { saved = next; };
    await h.form.onsubmit({ preventDefault() {} });
    assert.deepEqual(saved.models[0].parameters, parameters);
    assert.deepEqual(saved.models.slice(1), before.models.slice(1));
    assert.deepEqual(config, before, "editing must leave the live snapshot unchanged");
  }
});

test("select input then change updates only effort and choosing default deletes only that field", t => {
  formData(t);
  const original = { reasoning_effort: "low", temperature: 0.3, thinking: { type: "disabled", budget_tokens: 2048 }, custom: { nested: true } };
  const h = harness(appFor(fixture(original))), effort = h.node("[name=reasoningEffort]"), text = h.draft.parametersText;
  assert.match(h.html, /高级参数已关闭思考/);
  effort.value = "high";
  h.form.oninput({ target: effort });
  assert.equal(effort.value, "high", "input must not restore the old selected level before change");
  assert.equal(h.draft.parametersText, text);
  assert.equal(h.draft.dirty, false);
  effort.onchange();
  assert.deepEqual(JSON.parse(h.draft.parametersText), { ...original, reasoning_effort: "high" });
  assert.equal(h.draft.dirty, true);
  assert.equal(h.draft.version, 1);
  assert.equal(h.node("#connection-save").disabled, false);
  assert.match(h.node("#reasoning-effort-note").textContent, /不会自动开启思考/);
  choose(h, "");
  const { reasoning_effort: _effort, ...rest } = original;
  assert.deepEqual(configWithDraft(h.app.configDraft(), h.draft).models[0].parameters, rest);
  assert.deepEqual(h.app.state.config.models[0].parameters, original);
});

test("manual JSON edits refresh the selector and remain authoritative when saving", async t => {
  formData(t);
  const h = harness();
  choose(h, "high");
  const manual = { reasoning_effort: "max", thinking: { type: "enabled", budget_tokens: 512 }, temperature: 0.7 };
  h.node("[name=parametersText]").value = JSON.stringify(manual);
  h.form.oninput({ target: h.node("[name=parametersText]") });
  assert.equal(h.node("[name=reasoningEffort]").value, "max");
  const custom = { ...manual, reasoning_effort: { provider: "bespoke" } };
  h.node("[name=parametersText]").value = JSON.stringify(custom);
  h.form.oninput({ target: h.node("[name=parametersText]") });
  assert.equal(h.node("[name=reasoningEffort]").value, "custom");
  choose(h, "custom");
  let saved: any;
  h.app.saveConfig = async (next: any) => { saved = next; };
  await h.form.onsubmit({ preventDefault() {} });
  assert.deepEqual(saved.models[0].parameters, custom);
});

test("invalid and non-object advanced JSON survives attempted selection and cannot be saved", async t => {
  formData(t);
  for (const text of ['{"reasoning_effort":', "[]", "null", "false"]) {
    const h = harness();
    h.node("[name=parametersText]").value = text;
    h.form.oninput({ target: h.node("[name=parametersText]") });
    assert.equal(h.node("[name=reasoningEffort]").value, "custom");
    choose(h, "low");
    assert.equal(h.draft.parametersText, text);
    assert.equal(h.node("[name=parametersText]").value, text);
    assert.match(h.node("#connection-error").textContent, /原文未修改/);
    h.app.saveConfig = async () => assert.fail("invalid JSON must not be saved");
    await h.form.onsubmit({ preventDefault() {} });
    assert.match(h.node("#connection-error").textContent, /JSON 对象/);
    assert.equal(h.draft.parametersText, text);
  }
});

test("official DeepSeek levels follow the address without rewriting unknown or existing values", t => {
  formData(t);
  const parameters = { reasoning_effort: "medium", thinking: { type: "adaptive", budget_tokens: 1000 } };
  const h = harness(appFor(fixture(parameters)));
  assert.equal(h.node("[name=reasoningEffort]").value, "medium", "a DeepSeek-like model name does not identify the official API");
  assert.match(h.node("[name=reasoningEffort]").innerHTML, /value="minimal"/);
  assert.match(h.node("[name=reasoningEffort]").innerHTML, /value="xhigh"/);
  h.values.set("base_url", "https://api.deepseek.com/v1");
  h.form.oninput({ target: { name: "base_url" } });
  const effort = h.node("[name=reasoningEffort]");
  assert.equal(effort.value, "custom");
  assert.doesNotMatch(effort.innerHTML, /value="(?:minimal|medium|xhigh)"/);
  for (const level of ["low", "high", "max"]) assert.ok(effort.innerHTML.includes(`value="${level}"`));
  assert.deepEqual(configWithDraft(h.app.configDraft(), h.draft).models[0].parameters, parameters);
});

test("adding models saves the current effort without copying it to sibling or imported models", t => {
  formData(t);
  const config = fixture({ temperature: 0.6 }), before = structuredClone(config), h = harness(appFor(config));
  choose(h, "high");
  const next = configWithModels(h.app.configDraft(), h.draft, [{ model: "third" }, { model: "fourth" }]);
  assert.deepEqual(next.models[0].parameters, { temperature: 0.6, reasoning_effort: "high" });
  assert.deepEqual(next.models.slice(1, before.models.length), before.models.slice(1));
  assert.deepEqual(next.models.slice(before.models.length).map((m: any) => m.parameters), [{}, {}]);
  assert.deepEqual(next.bindings, before.bindings);
  assert.deepEqual(config, before);
});

test("reasoning language follows the model by default and only edits the selected model", async t => {
  formData(t);
  const h = harness(), language = h.node("[name=reasoningLanguage]");
  assert.match(h.html, /<option value="" selected>跟随模型<\/option>/);
  language.value = "zh";
  h.form.oninput({ target: language });
  assert.equal(h.draft.dirty, true);
  let saved: any;
  h.app.saveConfig = async (next: any) => { saved = next; };
  await h.form.onsubmit({ preventDefault() {} });
  assert.equal(saved.models[0].reasoning_language, "zh");
  assert.deepEqual(saved.models.slice(1), h.app.state.config.models.slice(1));
  assert.deepEqual(saved.models[0].parameters, h.app.state.config.models[0].parameters);
  assert.equal(h.app.state.config.models[0].reasoning_language, undefined);
  const reopened = harness(appFor(saved));
  assert.match(reopened.html, /<option value="zh" selected>优先中文<\/option>/);
  const batch = configWithModels(reopened.app.configDraft(), reopened.draft, [{ model: "new-chat" }]);
  assert.equal(batch.models.at(-1).reasoning_language, undefined);
  reopened.values.set("reasoningLanguage", "");
  reopened.form.oninput({ target: reopened.node("[name=reasoningLanguage]") });
  assert.equal(configWithDraft(reopened.app.configDraft(), reopened.draft).models[0].reasoning_language, null);
});

test("embedding and plugin-protocol models have no reasoning selector and retain their parameters", () => {
  const config = fixture();
  for (const [type, selection] of [["embedding", "embedding"], ["chat", "external"]]) {
    const app = appFor(config, type, selection), html = renderModels(app);
    assert.doesNotMatch(html, /name="reasoningEffort"|id="reasoning-effort-note"|name="reasoningLanguage"/);
    const before = config.models.find(m => m.id === selection)!;
    const next = configWithDraft(structuredClone(config), app.state.modelDraft);
    assert.deepEqual(next.models.find((m: any) => m.id === selection).parameters, before.parameters);
  }
});
