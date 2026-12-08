import { test } from "node:test";
import assert from "node:assert/strict";
import { temporaryDirectory } from "./temporary-directory.ts";
import { once } from "node:events";
import { WebSocket } from "ws";
import { Logger } from "../core/logger.ts";
import { startWeb } from "../core/web.ts";

// 一轮失败时界面得知道这轮有没有交给会话：交出去了就不能把消息退回输入框，
// 否则用户顺手再发一遍，历史里多一条、工具也可能再跑一次。勘 2026-12-08
type ChatErrorOptions = {
  chat: (input: any) => Promise<any>;
  expectedSession?: string;
  current?: string;
};

async function chatErrorFrame(options: ChatErrorOptions): Promise<any> {
  const { chat, expectedSession, current = "s1" } = options;
  const logger = new Logger(await temporaryDirectory("whale-web-entered-"));
  const config = {
    web: { host: "127.0.0.1", port: 19273, password: "测试密码" },
    providers: [],
    channels: { web: { persona: "test", permission: "off" } },
  };
  const app = await startWeb(
    config,
    {
      logger,
      memory: { status: async () => ({ files: 0 }) },
      sessions: { chat, current: async () => current },
    },
    { list: () => [] },
  );
  try {
    const url = "http://127.0.0.1:19273";
    const login = await fetch(url + "/api/login", {
      method: "POST",
      body: JSON.stringify({ password: "测试密码" }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const ws = new WebSocket("ws://127.0.0.1:19273/ws/chat", { headers: { Cookie: cookie } });
    await once(ws, "open");
    const frame = new Promise<any>((resolve) =>
      ws.on("message", (raw) => {
        const row = JSON.parse(raw.toString());
        if (row.type === "error") resolve(row);
      }),
    );
    ws.send(
      JSON.stringify({
        session: "s1",
        text: "你好",
        ...(expectedSession === undefined ? {} : { expectedSession }),
      }),
    );
    const row = await frame;
    ws.close();
    await once(ws, "close");
    return row;
  } finally {
    await app.close();
  }
}

test("交出去之后失败：error 帧带 entered，界面不该把这条退回输入框", async () => {
  const row = await chatErrorFrame({
    chat: async () => {
      throw Error("模型断了");
    },
  });
  assert.equal(row.entered, true);
  assert.match(row.error, /^回复中断：/);
});

test("还没交给会话就失败：error 帧 entered 为 false，原文可以退回", async () => {
  const row = await chatErrorFrame({
    // 会话在别的窗口切走了：这一轮连 started 都发不出去
    chat: async () => assert.fail("不该走到会话"),
    expectedSession: "s0",
  });
  assert.equal(row.entered, false);
  assert.match(row.error, /^发送失败：/);
});
