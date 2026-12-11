import assert from "node:assert/strict";
import test from "node:test";
import { consoleBrowserUrl, openConsoleBrowser } from "../core/console-browser.ts";

const url = "http://127.0.0.1:21987/";

test("控制台使用实际端口，通配地址指向本机，具体网卡保持可访问", () => {
  for (const [address, expected] of [
    ["0.0.0.0", url], ["127.0.0.1", url], ["::", "http://[::1]:21987/"],
    ["192.168.1.2", "http://192.168.1.2:21987/"], ["2001:db8::1", "http://[2001:db8::1]:21987/"],
  ]) assert.equal(consoleBrowserUrl({ address, port: 21987 }), expected);
  for (const port of [0, -1, 65536, 1.5, NaN])
    assert.equal(consoleBrowserUrl({ address: "127.0.0.1", port }), undefined);
  for (const address of ["localhost", "127.0.0.1/path", "1.2.3.4&calc", "fe80::1%eth0"])
    assert.equal(consoleBrowserUrl({ address, port: 21987 }), undefined);
  assert.equal(consoleBrowserUrl(null), undefined);
  assert.equal(consoleBrowserUrl("named-pipe"), undefined);
});

test("Windows 桌面隐藏终端仍可打开；网址独立传入，系统服务跳过", async () => {
  let calls = 0;
  const launch = async (command: string, args: string[], env: NodeJS.ProcessEnv) => {
    calls++;
    assert.equal(command, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    assert.ok(!args.some(arg => arg.includes(url)));
    assert.match(args.at(-1)!, /SessionId -eq 0/);
    assert.match(args.at(-1)!, /UserInteractive/);
    assert.equal(env.WHALELIFE_CONSOLE_URL, url);
    return true;
  };
  assert.equal(await openConsoleBrowser(url, {platform: "win32", env: {}, launch}), true);
  assert.equal(await openConsoleBrowser(url, {platform: "win32", env: {SESSIONNAME:"Services"}, launch}), false);
  assert.equal(calls, 1);
});

test("本机图形桌面通过系统 URL 打开器接收实际地址", async () => {
  const commands: string[][] = [];
  const launch = async (command: string, args: string[]) => { commands.push([command, ...args]); return true; };
  for (const env of [{DISPLAY:":0"}, {WAYLAND_DISPLAY:"wayland-0"}])
    assert.equal(await openConsoleBrowser(url, {platform:"linux", env, launch}), true);
  assert.equal(await openConsoleBrowser(url, {platform:"darwin", env:{}, hasMacDesktop:()=>true, launch}), true);
  assert.deepEqual(commands, [["xdg-open", url], ["xdg-open", url], ["/usr/bin/open", url]]);
});

test("无桌面、远程终端、CI 和测试子进程都跳过打开操作", async () => {
  let calls = 0;
  const launch = async () => { calls++; return true; };
  for (const env of [
    {}, {DISPLAY:":0", SSH_CONNECTION:"remote"}, {DISPLAY:":0", SSH_TTY:"/dev/tty1"},
    {DISPLAY:":0", CI:"true"}, {WAYLAND_DISPLAY:"wayland-0", NODE_TEST_CONTEXT:"child-v8"},
  ]) assert.equal(await openConsoleBrowser(url, {platform:"linux", env, launch}), false);
  assert.equal(await openConsoleBrowser(url, {platform:"darwin", env:{}, hasMacDesktop:()=>false, launch}), false);
  assert.equal(calls, 0);
});

test("无法调起浏览器或传入非监听地址时，主干调用安全返回", async () => {
  const options = {platform:"linux", env:{DISPLAY:":0"}} as const;
  let calls = 0;
  const launch = async () => { calls++; throw new Error("xdg-open unavailable"); };
  for (const address of ["file:///tmp/test", "https://example.com/", "http://example.com/",
    "http://127.0.0.1:8080/login", "http://user@127.0.0.1:8080/", "http://127.0.0.1:80/?secret"])
    assert.equal(await openConsoleBrowser(address, {...options, launch}), false);
  assert.equal(calls, 0);
  assert.equal(await openConsoleBrowser(url, {...options, launch}), false);
  assert.equal(calls, 1);
});
