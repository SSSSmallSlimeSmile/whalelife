import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

const { bindConsoleAccess, consoleAccessContent } = await import(new URL("../core/ui/console-access.js", import.meta.url).href);
const { bindOverview } = await import(new URL("../core/ui/views.js", import.meta.url).href);

const initial = () => ({
  revision: "r1", address: "", lanEnabled: false, hasPassword: false,
  interfaces: [{ name: "VPN", address: "10.10.1.4" }, { name: "WLAN", address: "192.168.1.11" }],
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
        setAttribute() {}, focus() {},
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
    return input.onchange();
  };
  const choose = (value: string) => {
    const select = node("#console-lan-address");
    select.value = value;
    return select.onchange();
  };
  const type = (value: string) => {
    const input = node("#console-new-password");
    input.value = value;
    input.oninput();
  };
  const click = (key: string) => node(key).onclick();
  const submitPassword = () => node("[data-access-password-form]").onsubmit({ preventDefault() {} });
  return { app, panel, posts, show, node, toggle, choose, type, click, submitPassword, controls, startupToggle };
}

test("one switch opens the only home interface and closes it; the password draft remains independent", async t => {
  let saved = initial();
  const ui = browser(t, patch => {
    if (patch) saved = patch.lanEnabled ? online() : { ...initial(), address: wifi, revision: "r3" };
    return Response.json(saved);
  });
  await ui.show();
  assert.ok(!ui.node("#console-lan-address"));
  assert.ok(!ui.node("#console-new-password"));
  assert.ok(!ui.node("#console-lan-apply"));
  ui.click("[data-password-edit]");
  ui.type("draft <&>");
  ui.node("[data-access-eye]").onclick();
  assert.equal(ui.node("#console-new-password").type, "text");
  await ui.show();
  assert.equal(ui.node("#console-new-password").value, "draft <&>");
  assert.doesNotMatch(ui.panel.html, /draft/);
  await ui.toggle(true);
  assert.deepEqual(ui.posts[0], { revision: "r1", lanEnabled: true, address: wifi });
  assert.ok(ui.panel.html.includes(online().lanUrls[0]));
  assert.ok(ui.node("#console-lan-enabled").checked);
  assert.equal(ui.node("#console-new-password").value, "draft <&>");
  await ui.toggle(false);
  assert.deepEqual(ui.posts, [{ revision: "r1", lanEnabled: true, address: wifi }, { revision: "r2", lanEnabled: false }]);
  assert.ok(!ui.node("#console-lan-enabled").checked);
});

test("ambiguous or non-home interfaces wait for an explicit address; opening and cancelling never writes", async t => {
  for (const interfaces of [
    [{ name: "WLAN", address: wifi }, { name: "以太网", address: "192.168.2.5" }],
    [{ name: "VPN", address: "10.10.1.4" }, { name: "Wi-Fi <家>", address: "192.168.2.5" }],
    [{ name: "vEthernet (Default Switch)", address: "172.25.0.1" }],
    [{ name: "Wi-Fi", address: "203.0.113.4" }],
    [],
  ]) {
    await t.test(interfaces.map(i => i.name).join(" + ") || "no interfaces", async sub => {
      const saved = { ...initial(), interfaces };
      const ui = browser(sub, patch => Response.json(patch
        ? { ...saved, ...patch, lanUrls: ["http://" + patch.address + ":9270/"] } : saved));
      await ui.show();
      await ui.toggle(true);
      assert.equal(ui.posts.length, 0);
      if (interfaces.length) {
        assert.ok(ui.node("#console-lan-address"));
        if (interfaces.some(i => i.name.includes("<"))) assert.match(ui.panel.html, /Wi-Fi &lt;家&gt;/);
        ui.click("[data-network-cancel]");
        assert.ok(!ui.node("#console-lan-address"));
        assert.ok(!ui.node("#console-lan-enabled").checked);
        await ui.toggle(true);
        const address = interfaces.at(-1)!.address;
        await ui.choose(address);
        assert.deepEqual(ui.posts, [{ revision: "r1", lanEnabled: true, address }]);
      }
    });
  }
});

test("an existing port-forward configuration survives viewing, and upgrades only on explicit connection", async t => {
  const legacy = { ...initial(), lanEnabled: true, warning: "当前只监听本机回环地址。已有端口转发可继续使用。" };
  const ui = browser(t, patch => Response.json(patch ? online() : legacy));
  await ui.show();
  await ui.show();
  assert.ok(ui.node("#console-lan-enabled").checked);
  assert.deepEqual(ui.posts, []);
  await ui.click("[data-lan-connect]");
  assert.deepEqual(ui.posts, [{ revision: "r1", lanEnabled: true, address: wifi }]);
  assert.ok(ui.panel.html.includes(online().lanUrls[0]));
});

test("the saved interface is reused when available and can be changed without toggling access off", async t => {
  const wired = "192.168.2.5";
  let saved = { ...initial(), address: wifi, interfaces: [...initial().interfaces, { name: "Ethernet", address: wired }] };
  const ui = browser(t, patch => {
    if (patch) saved = { ...saved, ...patch, revision: "next", lanUrls: ["http://" + patch.address + ":9270/"] };
    return Response.json(saved);
  });
  await ui.show();
  await ui.toggle(true);
  assert.deepEqual(ui.posts, [{ revision: "r1", lanEnabled: true, address: wifi }]);
  ui.click("[data-network-edit]");
  await ui.choose(wired);
  assert.deepEqual(ui.posts[1], { revision: "next", lanEnabled: true, address: wired });
  assert.ok(ui.panel.html.includes("http://" + wired + ":9270/"));
  assert.ok(!ui.node("#console-lan-address"));
});

test("an in-flight switch locks simultaneous settings saves and submits only once", async t => {
  let complete!: (reply: Response) => void;
  const wait = new Promise<Response>(resolve => { complete = resolve; });
  const ui = browser(t, patch => patch ? wait : Response.json(initial()));
  await ui.show();
  const saving = ui.toggle(true);
  assert.ok(ui.controls.disabled);
  assert.ok(ui.node("#console-lan-enabled").disabled);
  await ui.toggle(true);
  assert.equal(ui.posts.length, 1);
  complete(Response.json(online()));
  await saving;
  assert.ok(!ui.controls.disabled);
});

test("password can be set locally, blank input cannot remove it, and removal has its own confirmation", async t => {
  let saved = initial();
  const ui = browser(t, patch => {
    if (patch) saved = { ...saved, revision: "new-password-revision", hasPassword: !!patch.password };
    return Response.json({ ...saved, passwordChanged: Boolean(patch) });
  });
  await ui.show();
  ui.click("[data-password-edit]");
  ui.type("discard me");
  ui.click("[data-password-cancel]");
  assert.ok(!ui.node("#console-new-password"));
  ui.click("[data-password-edit]");
  assert.equal(ui.node("#console-new-password").value, "");
  assert.ok(ui.node("[data-password-save]").disabled);
  await ui.submitPassword();
  assert.equal(ui.posts.length, 0);
  ui.type("synthetic new value");
  await ui.submitPassword();
  assert.deepEqual(ui.posts, [{ revision: "r1", password: "synthetic new value" }]);
  assert.match(ui.app.loginMessage, /新密码/);
  await ui.show();
  ui.click("[data-password-edit]");
  assert.equal(ui.node("#console-new-password").value, "");
  assert.match(ui.panel.html, /已设置/);
  const remove = ui.node("[data-password-remove]");
  remove.onclick();
  assert.equal(ui.posts.length, 1);
  await ui.app.confirmRemoval();
  assert.deepEqual(ui.posts[1], { revision: "new-password-revision", password: "" });
  assert.match(ui.app.loginMessage, /密码已移除/);
});

test("a failed network change preserves the password draft and needs an explicit retry against the new revision", async t => {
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
  ui.click("[data-password-edit]");
  ui.type("still editing");
  await ui.toggle(true);
  assert.match(ui.panel.html, /配置已变化/);
  assert.equal(ui.node("#console-new-password").value, "still editing");
  assert.equal(ui.posts.length, 1);
  await ui.toggle(true);
  assert.deepEqual(ui.posts[1], { revision: "other-editor", lanEnabled: true, address: wifi });
  assert.ok(ui.panel.html.includes(online().lanUrls[0]));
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
  assert.match(ui.panel.html, /地址被占用/);
  assert.ok(ui.node("[data-lan-connect]"));
  const reread = ui.show();
  await ui.click("[data-lan-connect]");
  assert.deepEqual(ui.posts, [{ revision: failed.revision, lanEnabled: true }]);
  finishRead(Response.json(failed));
  await reread;
  assert.ok(ui.panel.html.includes(online().lanUrls[0]));
  assert.doesNotMatch(ui.panel.html, /地址被占用/);
  assert.ok(!ui.node("[data-lan-connect]"));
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
  await ui.toggle(true);
  assert.equal(ui.posts[0].revision, "startup-saved");
  assert.equal(ui.app.state.config.revision, online().revision);
  ui.app.state.config.revision = "more-recent-snapshot";
  await ui.toggle(false);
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
  ui.click("[data-password-edit]");
  ui.type("pending edit");
  ui.startupToggle.checked = false;
  await ui.startupToggle.onchange();
  assert.equal(ui.node("#console-new-password").value, "pending edit");
  assert.equal(ui.app.consoleAccess.data.revision, "r1");
});
