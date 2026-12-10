import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

const { bindConsoleAccess, consoleAccessContent } = await import(new URL("../core/ui/console-access.js", import.meta.url).href);
const { bindOverview } = await import(new URL("../core/ui/views.js", import.meta.url).href);

const initial = () => ({
  revision: "r1", address: "", lanEnabled: false, hasPassword: false,
  interfaces: [{ name: "VPN", address: "10.10.1.4" }, { name: 'Wi-Fi <家>', address: "192.168.1.11" }],
  localUrl: "http://127.0.0.1:9270/", lanUrls: [] as string[],
});
const wifi = "192.168.1.11";
const online = () => ({ ...initial(), revision: "r2", address: wifi, lanEnabled: true, lanUrls: ["http://" + wifi + ":9270/"] });

// Mirror the controls present after rendering. Each replacement discards old form values as a browser does.
class Panel {
  html = "";
  nodes = new Map<string, any>();
  set innerHTML(html: string) {
    this.html = html;
    this.nodes.clear();
    for (const [tag] of html.matchAll(/<(?:input|button|select|form)\b[^>]*>/g)) {
      const id = /\bid="([^"]+)"/.exec(tag)?.[1];
      const attr = /\b(data-[\w-]+)(?=[\s>])/.exec(tag)?.[1];
      const node = {
        value: "", type: /\btype="([^"]+)"/.exec(tag)?.[1],
        checked: /\schecked\b/.test(tag), disabled: /\sdisabled\b/.test(tag),
        setAttribute() {},
      };
      if (id) this.nodes.set("#" + id, node);
      if (attr) this.nodes.set("[" + attr + "]", node);
    }
  }
  querySelector = (key: string) => this.nodes.get(key);
}

function browser(t: TestContext, respond: (patch?: any) => Response | Promise<Response>, startup?: (input: any) => Response) {
  const panel = new Panel();
  const posts: any[] = [];
  const controls = { disabled: false };
  const startupToggle = { disabled: false, checked: true, onchange: async () => {} };
  const app: any = {
    state: { config: { revision: "r1" } }, hostUpdate: {},
    content: { querySelector: (selector: string) =>
      ({ "[data-console-access]": panel, "[data-host-update]": {}, "[data-startup-controls]": controls,
        "#open-browser-on-start": startupToggle })[selector] }, toast() {},
    requireLogin(message: string) { this.loginMessage = message; delete this.consoleAccess; },
    dialog(_title: string, _body: string, submit: () => Promise<void>) { this.confirmRemoval = submit; },
  };
  t.mock.method(globalThis, "fetch", (path: string, init: RequestInit) => {
    const patch = init.method === "POST" ? JSON.parse(String(init.body)) : undefined;
    if (startup && path === "/api/console/startup") return startup(patch);
    assert.equal(path, "/api/console/access");
    if (patch) posts.push(patch);
    return respond(patch);
  });
  const show = () => {
    panel.innerHTML = consoleAccessContent(app);
    return bindConsoleAccess(app);
  };
  const node = panel.querySelector;
  const toggle = (value: boolean) => {
    const input = node("#console-lan-enabled");
    input.checked = value;
    input.onchange();
  };
  const choose = (value: string) => {
    const select = node("#console-lan-address");
    select.value = value;
    select.onchange();
  };
  const type = (value: string) => {
    const input = node("#console-new-password");
    input.value = value;
    input.oninput();
  };
  const apply = () => node("#console-lan-apply").onclick();
  const submitPassword = () => node("[data-access-password-form]").onsubmit({ preventDefault() {} });
  return { app, panel, posts, show, node, toggle, choose, type, apply, submitPassword, controls, startupToggle };
}

test("LAN requires an explicit interface choice, permits password-free access and keeps the independent password draft on refresh", async t => {
  let saved = initial();
  const ui = browser(t, patch => {
    if (patch) saved = patch.lanEnabled ? online() : { ...initial(), address: wifi, revision: "r3" };
    return Response.json(saved);
  });
  await ui.show();
  assert.match(ui.panel.html, /仅本机/);
  assert.match(ui.panel.html, /127\.0\.0\.1:9270/);
  ui.toggle(true);
  assert.match(ui.panel.html, /Wi-Fi &lt;家&gt;/);
  assert.doesNotMatch(ui.panel.html, /<option[^>]*selected/);
  assert.ok(ui.node("#console-lan-apply").disabled);
  await ui.apply();
  assert.equal(ui.posts.length, 0);
  ui.choose(wifi);
  ui.type("draft <&>");
  ui.node("[data-access-eye]").onclick();
  assert.equal(ui.node("#console-new-password").type, "text");
  await ui.show();
  assert.equal(ui.node("#console-new-password").value, "draft <&>");
  assert.doesNotMatch(ui.panel.html, /draft/);
  assert.match(ui.panel.html, /value="192\.168\.1\.11" selected/);
  await ui.apply();
  assert.deepEqual(ui.posts[0], { revision: "r1", lanEnabled: true, address: wifi });
  assert.match(ui.panel.html, /局域网地址<\/dt><dd><code>http:\/\/192\.168\.1\.11:9270\//);
  assert.equal(ui.node("#console-new-password").value, "draft <&>");
  ui.toggle(false);
  await ui.apply();
  assert.deepEqual(ui.posts[1], { revision: "r2", lanEnabled: false });
  assert.match(ui.panel.html, /仅本机/);
});

test("password can be set locally, blank input cannot remove it, and removal has its own confirmation", async t => {
  let saved = initial();
  const ui = browser(t, patch => {
    if (patch) saved = { ...saved, revision: "new-password-revision", hasPassword: !!patch.password };
    return Response.json({ ...saved, passwordChanged: Boolean(patch) });
  });
  await ui.show();
  assert.ok(ui.node("[data-password-save]").disabled);
  await ui.submitPassword();
  assert.equal(ui.posts.length, 0);
  ui.type("synthetic new value");
  await ui.submitPassword();
  assert.deepEqual(ui.posts, [{ revision: "r1", password: "synthetic new value" }]);
  assert.match(ui.app.loginMessage, /新密码/);
  await ui.show();
  assert.equal(ui.node("#console-new-password").value, "");
  assert.match(ui.panel.html, /已设置/);
  const remove = ui.node("[data-password-remove]");
  remove.onclick();
  assert.equal(ui.posts.length, 1);
  await ui.app.confirmRemoval();
  assert.deepEqual(ui.posts[1], { revision: "new-password-revision", password: "" });
  assert.match(ui.app.loginMessage, /密码已移除/);
});

test("a revision conflict preserves both drafts and requires another submit against the refreshed revision", async t => {
  let saved = initial(), changed = false;
  const ui = browser(t, patch => {
    if (patch && !changed) {
      changed = true;
      saved = { ...saved, revision: "other-editor", hasPassword: true };
      return Response.json({ error: "配置已变化" }, { status: 409 });
    }
    if (patch) saved = { ...online(), hasPassword: true };
    return Response.json(saved);
  });
  await ui.show();
  ui.toggle(true);
  ui.choose(wifi);
  ui.type("still editing");
  await ui.apply();
  assert.match(ui.panel.html, /配置已变化/);
  assert.match(ui.panel.html, /value="192\.168\.1\.11" selected/);
  assert.equal(ui.node("#console-new-password").value, "still editing");
  assert.equal(ui.posts.length, 1);
  await ui.apply();
  assert.deepEqual(ui.posts[1], { revision: "other-editor", lanEnabled: true, address: wifi });
  assert.match(ui.panel.html, /已开放/);
});

test("a saved address can retry a failed listener and a stale GET cannot replace the successful response", async t => {
  const failed = { ...online(), lanUrls: [], warning: "地址被占用" };
  let finishRead!: (response: Response) => void;
  const stale = new Promise<Response>(resolve => { finishRead = resolve; });
  let reads = 0;
  const ui = browser(t, patch => {
    if (patch) return Response.json(online());
    return ++reads === 1 ? Response.json(failed) : stale;
  });
  await ui.show();
  assert.match(ui.panel.html, /尚未监听/);
  assert.match(ui.panel.html, /地址被占用/);
  assert.match(ui.panel.html, /重试监听/);
  assert.ok(!ui.node("#console-lan-apply").disabled);
  const reread = ui.show();
  await ui.apply();
  assert.deepEqual(ui.posts, [{ revision: failed.revision, lanEnabled: true }]);
  finishRead(Response.json(failed));
  await reread;
  assert.match(ui.panel.html, /已开放/);
  assert.doesNotMatch(ui.panel.html, /重试监听|地址被占用/);
});

test("saving the startup switch refreshes a clean access form, and an access save advances only a matching config revision", async t => {
  let saved = initial();
  const ui = browser(t, patch => {
    if (patch) {
      assert.equal(patch.revision, saved.revision);
      saved = patch.lanEnabled ? online() : { ...initial(), revision: "disabled" };
    }
    return Response.json(saved);
  }, input => {
    saved = { ...saved, revision: "startup-saved" };
    return Response.json({ ...input, revision: saved.revision });
  });
  await ui.show();
  bindOverview(ui.app);
  ui.startupToggle.checked = false;
  const saving = ui.startupToggle.onchange();
  assert.ok(ui.controls.disabled);
  await saving;
  assert.ok(!ui.controls.disabled);
  ui.toggle(true);
  ui.choose(wifi);
  await ui.apply();
  assert.equal(ui.posts[0].revision, "startup-saved");
  assert.equal(ui.app.state.config.revision, online().revision);
  ui.app.state.config.revision = "more-recent-snapshot";
  ui.toggle(false);
  await ui.apply();
  assert.equal(ui.app.state.config.revision, "more-recent-snapshot");
});

test("refresh after a startup change keeps the base revision and password of an already open edit", async t => {
  let saved = initial();
  const ui = browser(t, () => Response.json(saved), input => {
    saved = { ...saved, revision: "startup-after-edit" };
    return Response.json({ ...input, revision: saved.revision });
  });
  await ui.show();
  bindOverview(ui.app);
  ui.type("pending edit");
  ui.startupToggle.checked = false;
  await ui.startupToggle.onchange();
  assert.equal(ui.node("#console-new-password").value, "pending edit");
  assert.equal(ui.app.consoleAccess.data.revision, "r1");
});
