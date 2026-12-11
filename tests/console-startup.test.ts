import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { temporaryDirectory } from "./temporary-directory.ts";
import { holdHostLock } from "../core/host-supervisor.ts";

const rootSource = fileURLToPath(new URL("../", import.meta.url));
const worker = new URL("../core/host-child.ts", import.meta.url);
const browser = new URL("../core/console-browser.ts", import.meta.url);
const application = new URL("../core/index.ts", import.meta.url);
const testVersion = "1.2.3";

async function fixture() {
  const root = await temporaryDirectory("whale-console-launch-");
  await mkdir(join(root, "config"));
  const config = JSON.parse(await readFile(new URL("../config.example.json", import.meta.url), "utf8"));
  config.web = {host:"127.0.0.1", port:0};
  const saveConfig = () => writeFile(join(root, "config/config.json"), JSON.stringify(config));
  await saveConfig();
  const area = join(root, ".whalelife-updates");
  await mkdir(area);
  const saveState = (state: object) => writeFile(join(area, "state.json"), JSON.stringify(state));
  // Exercise the real worker, ready gate and HTTP server. Only replace the
  // OS browser invocation, so the test can never open the user's browser.
  const stub = pathToFileURL(join(root, "browser.mjs"));
  await writeFile(stub, `import {appendFileSync} from "node:fs";
    export {consoleBrowserUrl} from ${JSON.stringify(browser.href)};
    export async function openConsoleBrowser(url) {
      appendFileSync(${JSON.stringify(join(root, "browser-calls"))}, url + "\\n");
      process.send({type:"observed-browser", url, status:(await fetch(url)).status});
      return true;
    }`);
  const preload = pathToFileURL(join(root, "preload.mjs"));
  await writeFile(preload, `import {registerHooks} from "node:module";
    registerHooks({resolve(specifier, context, next) {
      if (context.parentURL === ${JSON.stringify(application.href)} && specifier === "./console-browser.ts")
        return {url:${JSON.stringify(stub.href)},shortCircuit:true};
      return next(specifier,context);
    }});`);
  return {root, config, saveConfig, saveState, preload};
}

function start(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, mode: "active" | "trial",
  entry = worker, program = rootSource) {
  const child = fork(entry, [f.root, program, mode], {
    cwd: f.root, execArgv:[], stdio:["ignore","pipe","pipe","ipc"], windowsHide:true,
    env:{ ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import=${f.preload.href}`.trim() },
  });
  const exited = once(child, "exit");
  let output = "";
  child.stdout!.on("data", data => { output += data; });
  child.stderr!.on("data", data => { output += data; });
  const packets: any[] = [];
  child.on("message", packet => packets.push(packet));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const until = async (what: string, predicate: () => boolean) => {
    const end = Date.now() + 10_000;
    while (!predicate()) {
      if (child.exitCode !== null || Date.now() >= end) assert.fail(what + "\n" + output);
      await delay(10);
    }
  };
  return {
    async ready() {
      await until("worker readiness", () => packets.some(p => p.type === "host-ready"));
      return output.match(/"url":"(http:\/\/127\.0\.0\.1:\d+)"/)?.[1];
    },
    async serve(id: string) {
      child.send({type:"host-serving",id});
      await until("serving handshake", () => packets.some(p => p.type === "host-confirmed" && p.id === id));
      await until("usable console address", () => output.includes("本机控制台已就绪"));
    },
    browserCalls: () => packets.filter(p => p.type === "observed-browser"),
    async expectBrowser() {
      await until("system browser handoff", () => packets.some(p => p.type === "observed-browser"));
    },
    async stop() {
      child.send({type:"host-stop"});
      assert.equal((await exited)[0], 0, output);
    },
  };
}

test("a background desktop launch opens the actual reachable port once, honors opt-out and skips a failed update restart", async t => {
  const f = await fixture();
  const cold = start(t, f, "active");
  const url = await cold.ready();
  assert.ok(url);
  assert.equal((await fetch(url)).status, 503);
  assert.equal(cold.browserCalls().length, 0);
  await cold.serve("first");
  await cold.expectBrowser();
  await cold.serve("again");
  await f.saveState({active:null,pending:testVersion,phase:"preparing",lastResult:null});
  await cold.stop();
  assert.deepEqual(cold.browserCalls(), [{type:"observed-browser",url:url + "/",status:200}]);

  await f.saveState({active:null,pending:null,lastResult:{status:"failed",version:testVersion,message:"test",at:new Date().toISOString()}});
  const restored = start(t, f, "active");
  await restored.ready();
  await restored.serve("restored");
  await restored.stop();
  assert.deepEqual(restored.browserCalls(), []);

  f.config.web.open_browser_on_start = false;
  await f.saveConfig();
  const disabled = start(t, f, "active");
  await disabled.ready();
  await disabled.serve("disabled");
  await disabled.stop();
  assert.deepEqual(disabled.browserCalls(), []);
});

test("a newer release suppresses the post-trial open under an existing launcher, then opens on the next cold start", async t => {
  const f = await fixture();
  await f.saveState({active:null,pending:testVersion,phase:"handover",lastResult:null});
  const trial = start(t, f, "trial");
  await trial.ready();
  await trial.stop();
  assert.deepEqual(trial.browserCalls(), []);
  await f.saveState({active:testVersion,pending:null,lastResult:{status:"updated",version:testVersion,message:"test",at:new Date().toISOString()}});
  const handover = start(t, f, "active");
  await handover.ready();
  await handover.serve("handover");
  await handover.stop();
  assert.deepEqual(handover.browserCalls(), []);

  const cold = start(t, f, "active");
  await cold.ready();
  await cold.serve("cold");
  await cold.expectBrowser();
  await cold.stop();
  assert.equal(cold.browserCalls().length, 1);
});

test("the v0.1.1 bridge hands a trial to a different manager without opening a second tab", async t => {
  const f = await fixture();
  await mkdir(join(f.root, "core"));
  const entry = pathToFileURL(join(f.root, "core/host-child.ts"));
  await writeFile(entry, `import ${JSON.stringify(worker.href)};`);
  await f.saveState({active:null,pending:testVersion,phase:"handover",lastResult:null});
  const trial = start(t, f, "trial", entry);
  await trial.ready();
  await trial.stop();
  const receipt = join(f.root, ".whalelife-updates/console-handover");
  assert.equal(await readFile(receipt,"utf8"), `${process.pid}/${testVersion}/bridge`);

  const selected = join(f.root, ".whalelife-updates/releases", testVersion);
  await mkdir(join(selected,"core"), {recursive:true});
  await writeFile(join(selected,"package.json"), JSON.stringify({version:testVersion,type:"module"}));
  await writeFile(join(selected,"core/index.ts"), `export {boot,prepareHostTrial} from ${JSON.stringify(application.href)};`);
  const updates = new URL("../core/host-updates.ts", import.meta.url);
  await writeFile(join(selected,"core/host-updates.ts"), `export {HostUpdates} from ${JSON.stringify(updates.href)};`);
  const bridge = new URL("../core/host-launcher-bridge.ts",import.meta.url);
  await writeFile(entry, `import {runHostLauncherBridge} from ${JSON.stringify(bridge.href)}; await runHostLauncherBridge();`);
  await f.saveState({active:testVersion,pending:null,lastResult:{status:"updated",version:testVersion,message:"test",at:new Date().toISOString()}});
  const unlock = await holdHostLock(f.root, "manager");
  t.after(unlock);
  const bridged = start(t, f, "active", entry, selected);
  await bridged.ready();
  await bridged.serve("original-manager");
  await bridged.stop();
  await assert.rejects(stat(receipt), {code:"ENOENT"});
  await assert.rejects(stat(join(f.root,"browser-calls")), {code:"ENOENT"});
});

test("a damaged handover marker still reports a reachable address and leaves the host available", async t => {
  const f = await fixture();
  await mkdir(join(f.root, ".whalelife-updates/console-handover"));
  const live = start(t, f, "active");
  const url = await live.ready();
  assert.ok(url);
  await live.serve("fault");
  assert.equal((await fetch(url)).status, 200);
  await live.stop();
  assert.deepEqual(live.browserCalls(), []);
});
