import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server, type ServerResponse } from "node:http";
import { EventEmitter, once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { startWeb } from "../core/web.ts";
import { ConsoleAccess } from "../core/console-access.ts";

function configStore() {
  let revision = 0;
  return {
    fail: false,
    snapshot: () => ({ revision: String(revision) }),
    async setConsoleAccess(expected: string) {
      assert.equal(expected, String(revision));
      if (this.fail) throw Error("模拟写盘失败");
      return { revision: String(++revision) };
    },
  };
}

function statusWithHost(url: string, host: string, origin?: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(url, { headers: { Host: host, ...(origin && { Origin: origin }) } }, res => {
      res.resume(); resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
}

test("local access password changes revoke HTTP and WebSocket sessions, including the editor", async t => {
  const modelConfig = configStore();
  const logger = Object.assign(new EventEmitter(), { info() {}, error() {}, lines: [] });
  const web = await startWeb({ web: { port: 0 } }, { channels: {}, modelConfig, logger }, {});
  t.after(() => web.close());
  const origin = "http://127.0.0.1:" + (web.server.address() as AddressInfo).port;
  const login = (password: string) => fetch(origin + "/api/login", { method: "POST", body: JSON.stringify({ password }) });
  const path = origin + "/api/console/access";
  const cookie = (r: Response) => r.headers.get("set-cookie")!.split(";")[0];
  const client = cookie(await login(""));
  const save = (cookie: string, data: unknown) => fetch(path, { method: "POST", headers: {
    Cookie: cookie, "Content-Type": "application/json", Origin: origin,
  }, body: JSON.stringify(data) });
  assert.equal((await fetch(path)).status, 401);
  assert.equal(await statusWithHost(origin + "/", "untrusted.example", "http://untrusted.example"), 403);
  assert.equal(await statusWithHost(origin + "/", "untrusted.example"), 403);
  const ws = new WebSocket(origin.replace("http:", "ws:") + "/ws/logs", { headers: { Cookie: client, Origin: origin } });
  t.after(() => ws.terminate());
  await once(ws, "open");
  const closed = once(ws, "close");
  const add = await save(client, { revision: "0", password: "local-test-password" });
  assert.equal(add.status, 200);
  const added = await add.json();
  assert.ok(!JSON.stringify(added).includes("local-test-password"));
  assert.deepEqual([added.passwordChanged, added.hasPassword, added.lanEnabled, added.lanUrls], [true, true, false, []]);
  await closed;
  assert.equal((await fetch(path, { headers: { Cookie: client } })).status, 401);
  assert.equal((await login("")).status, 401);
  const fresh = cookie(await login("local-test-password"));
  assert.equal((await save(fresh, { revision: "0", password: "" })).status, 409);
  modelConfig.fail = true;
  assert.equal((await save(fresh, { revision: added.revision, password: "" })).ok, false);
  assert.equal((await fetch(path, { headers: { Cookie: fresh } })).status, 200);
  assert.equal((await login("")).status, 401);
  modelConfig.fail = false;
  const removed = await (await save(fresh, { revision: added.revision, password: "" })).json();
  assert.deepEqual([removed.passwordChanged, removed.hasPassword], [true, false]);
  assert.equal((await fetch(path, { headers: { Cookie: fresh } })).status, 401);
  assert.equal((await login("")).status, 200);
});

test("selected LAN listener follows interface availability and closes old sockets after a mobile save", async t => {
  // Both adapter addresses are test loopbacks. No external interface serves the fixture.
  let adapters: { name: string; address: string; cidr: string | null }[] = [
    { name: "Wi-Fi", address: "127.0.0.2", cidr: "127.0.0.2/8" },
    { name: "Ethernet", address: "127.0.0.3", cidr: "127.0.0.3/8" },
  ];
  const store = configStore();
  let edit: Record<string, unknown> | undefined;
  const access: ConsoleAccess = new ConsoleAccess({ port: 0, host: "127.0.0.1", lan_enabled: true }, store,
    (): Server => createServer(async (req, res: ServerResponse) => {
      if (!access.allows(req)) { res.writeHead(403).end(); return; }
      if (req.method === "GET") { res.end(JSON.stringify(access.view())); return; }
      try { res.end(JSON.stringify(await access.update(edit, res, () => true))); }
      catch (error: any) { res.writeHead(error.status || 500).end(); }
    }), () => {}, () => adapters);
  t.after(() => access.close(true));
  await access.start();
  const local = access.localUrl;
  const port = (access.server.address() as AddressInfo).port;
  const wifi = "http://127.0.0.2:" + port + "/";
  const ethernet = "http://127.0.0.3:" + port + "/";
  const save = (fields: Record<string, unknown>, url = local) => {
    edit = { ...store.snapshot(), ...fields };
    return fetch(url, { method: "POST" });
  };
  const forwarded = access.view();
  assert.deepEqual(forwarded.lanUrls, []);
  assert.match(forwarded.warning || "", /转发/);
  assert.equal(await statusWithHost(local, "127.0.0.2:9270", "http://127.0.0.2:9270"), 200);
  assert.equal(await statusWithHost(local, "forwarded.example", "http://forwarded.example"), 403);
  await assert.rejects(fetch(wifi));

  const busy = createServer();
  t.after(() => { if (busy.listening) busy.close(); });
  await new Promise<void>((resolve, reject) => busy.once("error", reject).listen(port, "127.0.0.2", resolve));
  const waiting = await (await save({ address: "127.0.0.2" })).json();
  assert.deepEqual([waiting.lanEnabled, waiting.lanUrls, waiting.hasPassword], [true, [], false]);
  assert.match(waiting.warning, /EADDRINUSE/);
  assert.equal((await fetch(local)).status, 200);
  await new Promise<void>(resolve => busy.close(() => resolve()));
  const enabled = await (await save({ address: "127.0.0.2" })).json();
  assert.deepEqual(enabled.lanUrls, [wifi]);
  assert.equal((await fetch(wifi)).status, 200);
  assert.equal(await statusWithHost(wifi, "rebind.example", "http://rebind.example"), 403);
  assert.equal((await fetch(wifi, { headers: { Origin: "http://untrusted.example" } })).status, 403);
  await assert.rejects(fetch(ethernet));
  adapters[0].cidr = null;
  assert.equal((await fetch(wifi)).status, 403);
  adapters[0].cidr = "127.0.0.2/8";
  const socket = connect(port, "127.0.0.2");
  t.after(() => socket.destroy());
  await once(socket, "connect");
  const retired = once(socket, "close");
  store.fail = true;
  assert.equal((await save({ address: "127.0.0.3" })).ok, false);
  assert.deepEqual(access.view().lanUrls, [wifi]);
  store.fail = false;
  const switched = await (await save({ address: "127.0.0.3" }, wifi)).json();
  assert.deepEqual(switched.lanUrls, [ethernet]);
  await retired;
  await assert.rejects(fetch(wifi));
  adapters = adapters.slice(0, 1);
  assert.deepEqual(access.view().lanUrls, []);
  assert.match(access.view().warning || "", /网卡/);
  assert.equal((await save({ address: "127.0.0.3" })).status, 400);
  const disabled = await (await save({ lanEnabled: false })).json();
  assert.deepEqual([disabled.lanEnabled, disabled.lanUrls], [false, []]);
  assert.equal((await fetch(local)).status, 200);
  await assert.rejects(fetch(ethernet));
});

test("a legacy explicit host keeps its original port when the extra IPv4 loopback port is occupied", async t => {
  const busy = createServer();
  t.after(() => { if (busy.listening) busy.close(); });
  await new Promise<void>((resolve, reject) => busy.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (busy.address() as AddressInfo).port;
  // The expanded IPv6 host exercises the old concrete-host path entirely on loopback.
  const access: ConsoleAccess = new ConsoleAccess({ host: "0:0:0:0:0:0:0:1", port, lan_enabled: true, password: "test" },
    configStore(), () => createServer((req, res) => { res.writeHead(access.allows(req) ? 200 : 403).end(); }),
    () => {}, () => [{ name: "Test adapter", address: "::1", cidr: "::1/128" }]);
  t.after(() => access.close(true));
  await access.start();
  assert.deepEqual(access.view().lanUrls, ["http://[::1]:" + port + "/"]);
  assert.match(access.view().warning || "", /本机端口.*已被占用/);
  assert.notEqual(new URL(access.localUrl).port, String(port));
  for (const url of [access.localUrl, ...access.view().lanUrls]) assert.equal((await fetch(url)).status, 200);
});

test("a legacy wildcard switches to one adapter on the same port while answering its own save", async t => {
  const adapters = ["127.0.0.2", "127.0.0.3"].map(address => ({ name: "Test adapter", address, cidr: address + "/8" }));
  const store = configStore();
  const access: ConsoleAccess = new ConsoleAccess({ host: "0.0.0.0", port: 0, lan_enabled: true, password: "test" }, store,
    () => createServer(async (req, res) => {
      if (!req.socket.remoteAddress?.startsWith("127.")) { req.socket.destroy(); return; }
      if (req.method === "POST")
        res.end(JSON.stringify(await access.update({ ...store.snapshot(), address: adapters[0].address }, res, () => true)));
      else res.end(JSON.stringify(access.view()));
    }), () => {}, () => adapters);
  t.after(() => access.close(true));
  await access.start();
  const local = access.localUrl, original = access.view().lanUrls;
  assert.equal((access.server.address() as AddressInfo).address, "0.0.0.0");
  assert.equal(original.length, 2);
  const saved = await (await fetch(local, { method: "POST" })).json();
  assert.deepEqual(saved.lanUrls, [original[0]]);
  assert.equal(access.localUrl, local);
  assert.equal((await fetch(original[0])).status, 200);
  await assert.rejects(fetch(original[1]));
});
