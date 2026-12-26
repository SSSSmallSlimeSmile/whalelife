/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { isDeepStrictEqual } from "node:util";
import { validPluginId } from "./plugin-state.ts";
import type { PluginProcess } from "./plugin-process.ts";

/** 单个插件的闲置时间档：跟随出厂默认（plugin），或自填分钟（custom）。没登记 = 跟随全局。 */
export type PluginIdleMode = { mode: "plugin" } | { mode: "custom"; idleMinutes: number };
export type HibernationSettings = {
  enabled: boolean;
  idleMinutes: number;
  alwaysOn: string[];
  idleMinutesByPlugin: Record<string, PluginIdleMode>;
};

/** 插件清单里的 hibernation 声明：true（没有出厂分钟），或 { idleMinutes }。 */
export type HibernationDeclaration = { idleMinutes?: number };

export function pluginHibernationDeclaration(value: unknown): HibernationDeclaration | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("hibernation 必须是 true 或 { idleMinutes }");
  if (Object.keys(value).some(key => key !== "idleMinutes"))
    throw Error("hibernation 只支持 idleMinutes 一项");
  const idleMinutes = (value as { idleMinutes?: unknown }).idleMinutes;
  if (idleMinutes !== undefined &&
      (!Number.isSafeInteger(idleMinutes) || (idleMinutes as number) < 1 || (idleMinutes as number) > 1440))
    throw Error("hibernation.idleMinutes 须为 1–1440 的整数");
  return idleMinutes === undefined ? {} : { idleMinutes: idleMinutes as number };
}

function normalizeIdleMode(value: unknown): PluginIdleMode {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("插件休眠设置无效：单插件闲置时间格式不对");
  const { mode, idleMinutes } = value as { mode?: unknown; idleMinutes?: unknown };
  if (mode === "plugin") {
    if (Object.keys(value).some(key => key !== "mode"))
      throw Error("插件休眠设置无效：跟随出厂默认时不能填分钟数");
    return { mode: "plugin" };
  }
  if (mode === "custom" && Number.isSafeInteger(idleMinutes) && (idleMinutes as number) >= 1 &&
      (idleMinutes as number) <= 1440 && Object.keys(value).every(key => key === "mode" || key === "idleMinutes"))
    return { mode: "custom", idleMinutes: idleMinutes as number };
  throw Error("插件休眠设置无效，请检查开关、空闲分钟数（1–1440）、常驻插件列表和单插件闲置时间");
}

export function normalizeHibernation(value: unknown = {}): HibernationSettings {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["enabled", "idleMinutes", "alwaysOn", "idleMinutesByPlugin"].includes(key)))
    throw Error("插件休眠配置无效");
  const { enabled = false, idleMinutes = 5, alwaysOn = [], idleMinutesByPlugin = {} } = value as Partial<HibernationSettings>;
  if (typeof enabled !== "boolean" || !Number.isSafeInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 1440 ||
      !Array.isArray(alwaysOn) || !alwaysOn.every(validPluginId) || new Set(alwaysOn).size !== alwaysOn.length)
    throw Error("插件休眠设置无效，请检查开关、空闲分钟数（1–1440）和常驻插件列表");
  return { enabled, idleMinutes, alwaysOn: [...alwaysOn], idleMinutesByPlugin: normalizeIdleOverrides(idleMinutesByPlugin) };
}

/** 单插件闲置时间表（磁盘上的 plugin_runtime.idleMinutesByPlugin）：缺省为空表。 */
export function normalizeIdleOverrides(value: unknown): Record<string, PluginIdleMode> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("插件休眠设置无效：单插件闲置时间格式不对");
  const overrides: Record<string, PluginIdleMode> = {};
  for (const [id, setting] of Object.entries(value)) {
    if (!validPluginId(id)) throw Error("插件休眠设置无效：单插件闲置时间格式不对");
    overrides[id] = normalizeIdleMode(setting);
  }
  return overrides;
}

/**
 * 磁盘上的 plugin_runtime 读成完整设置。旧版（v0.1.34）严格检查 hibernation 的键，
 * 所以单插件闲置时间与 hibernation 平级存放：hibernation 里只有它认识的三个键。
 */
export function hibernationFromRuntime(runtime: unknown): HibernationSettings {
  const bag = runtime && typeof runtime === "object" && !Array.isArray(runtime) ? runtime as Record<string, unknown> : {};
  return { ...normalizeHibernation(bag.hibernation), idleMinutesByPlugin: normalizeIdleOverrides(bag.idleMinutesByPlugin) };
}

/** 写回磁盘用的形状：hibernation 只放旧版认识的三个键；没有单插件偏好时不写 idleMinutesByPlugin。 */
export function hibernationToRuntime(settings: HibernationSettings) {
  const hibernation = { enabled: settings.enabled, idleMinutes: settings.idleMinutes, alwaysOn: [...settings.alwaysOn] };
  const overrides = settings.idleMinutesByPlugin ?? {};
  return Object.keys(overrides).length
    ? { hibernation, idleMinutesByPlugin: overrides }
    : { hibernation };
}

/** 该插件实际生效的闲置分钟：自定义 > 出厂默认 > 全局。 */
export function effectiveIdleMinutes(settings: HibernationSettings, id: string, pluginIdleMinutes?: number): number {
  const setting = settings.idleMinutesByPlugin[id];
  if (setting?.mode === "custom") return setting.idleMinutes;
  if (setting?.mode === "plugin" && pluginIdleMinutes !== undefined) return pluginIdleMinutes;
  return settings.idleMinutes;
}

// Forking many workers at once can stall unrelated RPCs on the host event loop.
// One queue per runtime, one slot per shared wake, never per tool or page call.
export const maxConcurrentWakes = 4;
// 等唤醒结束后继续收请求体的上限；到点还没收完就照常交给处理器（它边读边处理）。
const REQUEST_SETTLE_MS = 1000;
// 读完最后一字节（complete）不等于客户端还在：客户端早已断开时，宿主常要下一轮 I/O 读才看到 RST。
// 收完后再留一小段安静期，期间看到取消（signal 中止）就不把请求交给处理器。
const REQUEST_QUIET_MS = 30;
export class PluginWakeQueue {
  private active = 0;
  private waiting = new Set<() => void>();

  async run(signal: AbortSignal, start: () => Promise<void>) {
    signal.throwIfAborted();
    if (this.active < maxConcurrentWakes) {
      ++this.active;
    } else {
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          this.waiting.delete(admit);
          reject(signal.reason);
        };
        this.waiting.add(admit);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      await start();
    } finally {
      // Hand the slot directly to the oldest live waiter before admitting new work.
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else --this.active;
    }
  }
}

const pluginStopped = () => Object.assign(Error("插件已停用"), { status: 503 });
type Handler = (...args: any[]) => any;
type Entry = { signature: unknown; handler?: Handler; dispose: () => void };
type SleepHost = {
  valid(): boolean;
  execution(): PluginProcess | undefined;
  start(): Promise<void>;
  retire(process: PluginProcess): Promise<void>;
  fault(error: Error): void;
};

/** Lives for one enabled installation, across multiple isolated process generations.
 * Keep the original authorized registrations in place, never reinsert them at the tail. */
export class PluginHibernation {
  private host: SleepHost;
  private entries: Entry[] = [];
  private stage: "initial" | "running" | "sleeping-pending" | "sleeping" | "waking" = "initial";
  private pinned?: string;
  private checking = false;
  private transition?: Promise<void>;
  private rebound = 0;
  private calls = 0;
  private activity = 0;
  private lastUsed = Date.now();

  constructor(host: SleepHost) { this.host = host; }
  get state() { return this.stage === "initial" ? "running" : this.stage; }
  get reason() { return this.pinned ?? (!this.entries.length ? "没有可唤醒的静态入口" : undefined); }
  started() {
    this.stage = "running";
    this.lastUsed = Date.now();
  }
  startupAction() {
    if (this.stage !== "running") this.pin("初始化包含写入或外部动作");
  }
  pin(reason: string) {
    if (this.stage === "sleeping-pending" || this.stage === "sleeping") throw Error("插件正在休眠");
    this.pinned ??= reason;
    if (this.stage === "waking") throw Error("唤醒时插件契约发生变化：" + reason);
  }

  tool(mode: string, tool: any, install: (tool: any) => () => void) {
    const { run, ...metadata } = tool;
    return this.register([mode, metadata], run, proxy => install({ ...metadata, run: proxy }));
  }
  page(path: string, handler: Handler, entry: unknown, install: (handler: Handler) => () => void) {
    return this.register(["page", path, entry], handler, install);
  }
  api(path: string, handler: Handler, install: (handler: Handler) => () => void) {
    return this.register(["api", path], handler, install);
  }
  private register(signature: unknown, handler: Handler, install: (proxy: Handler) => () => void) {
    if (this.stage === "waking") {
      const index = this.rebound++;
      const original = this.entries[index];
      if (!original || !isDeepStrictEqual(signature, original.signature)) this.pin("静态入口或权限不一致");
      original.handler = handler;
      return this.remover(index);
    }
    if (this.stage !== "initial") this.pin("运行中动态注册了入口");
    if (this.pinned) return install(handler);
    let snapshot: unknown;
    try { snapshot = structuredClone(signature); }
    catch {
      this.pin("入口含动态属性");
      return install(handler);
    }
    const index = this.entries.length;
    const dispose = install(this.proxy(index));
    this.entries.push({ signature: snapshot, handler, dispose });
    return this.remover(index);
  }
  private remover(index: number) {
    return () => {
      if (this.stage === "sleeping-pending" || this.stage === "sleeping") return;
      this.pin("运行中撤销了入口");
      this.entries[index].dispose();
      this.entries[index].handler = undefined;
    };
  }
  private proxy(index: number) {
    return async (...args: any[]) => {
      ++this.calls;
      ++this.activity;
      try {
        const signal = (args.length === 3 ? args[2] : args[1])?.signal;
        signal?.throwIfAborted();
        if (this.stage !== "initial" && this.stage !== "running") await this.waitForWake(signal, args[0]);
        signal?.throwIfAborted();
        if (!this.host.valid()) throw pluginStopped();
        const handler = this.entries[index].handler;
        if (!handler) throw Error("插件入口已失效");
        return await handler(...args);
      } finally {
        this.lastUsed = Date.now();
        --this.calls;
      }
    };
  }

  /**
   * 等待唤醒时让宿主继续读请求体：套接字一停，客户端中途断开主机要等到有人读才看得到，
   * 唤醒完成后会把已取消的请求照常交给处理器。读下的字节留在请求流里，处理器照常读。
   */
  private async waitForWake(signal: AbortSignal | undefined, input: any) {
    const socket = input?.socket;
    if (typeof input?.on !== "function" || typeof socket?.resume !== "function") return await this.resume();
    const probe = () => {
      try { if (!socket.destroyed && socket.isPaused?.()) socket.resume(); } catch {}
    };
    probe();
    const timer = setInterval(probe, 50);
    const stop = () => clearInterval(timer);
    signal?.addEventListener("abort", stop, { once: true });
    try { await this.resume(); } finally { stop(); signal?.removeEventListener("abort", stop); }
    await this.settleRequest(signal, input, probe);
  }

  /**
   * 唤醒等完了，请求体可能还没收完：这时客户端早就断开的话，宿主也要把余下的字节读进来才看得见。
   * 收完或看见断开为止（有上限，慢传照旧交出去流式读）；断开后由调用方 throwIfAborted 拦下。
   * 读缓冲一满、解析器就暂停套接字，所以每来一个 chunk 就马上再 resume 一次：6/8 MiB 待读数据
   * 十几毫秒就收完（5 ms 一次的探测要 1 秒多，到点就会把请求交出去）。没有新字节时按 5 ms 歇着。
   */
  private async settleRequest(signal: AbortSignal | undefined, input: any, probe: () => void) {
    const deadline = Date.now() + REQUEST_SETTLE_MS;
    let waited = false;
    let buffered = -1;
    while (!signal?.aborted && input.complete === false && Date.now() < deadline) {
      waited = true;
      probe();
      const length = typeof input.readableLength === "number" ? input.readableLength : undefined;
      if (length === undefined || length === buffered) await new Promise(resolve => setTimeout(resolve, 5));
      else { buffered = length; await new Promise(resolve => setImmediate(resolve)); }
    }
    // 刚读完最后一字节时客户端早就断开的话，断开要到下一轮 I/O 才会被看到（实测约 2 ms）：
    // 收完后再留一段安静期，期间见到取消就走上面那条 abort 路，不再交给处理器。
    if (!waited || signal?.aborted) return;
    const quiet = Date.now() + REQUEST_QUIET_MS;
    while (!signal?.aborted && Date.now() < quiet) {
      probe();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }

  async collect(now: number, allowed: () => boolean, idleMs: number) {
    const execution = this.host.execution();
    if (!execution || this.stage !== "running" || this.checking || this.reason || this.calls ||
        now - this.lastUsed < idleMs || !allowed() || !this.host.valid()) return;
    const activity = this.activity;
    this.checking = true;
    try {
      const result = await execution.idleCheck();
      // A request, stop, update or settings change can win the race with the probe.
      if (this.activity !== activity || this.calls || this.reason || !allowed() || !this.host.valid() ||
          this.host.execution() !== execution) return;
      if (result === "resident") return this.pin("持有长期资源或监听器");
      if (result !== "ready") { this.lastUsed = Date.now(); return; }
      this.stage = "sleeping-pending";
      this.transition = this.sleep(execution);
      await this.transition;
    } finally { this.checking = false; }
  }
  private async sleep(execution: PluginProcess) {
    await this.host.retire(execution);
    for (const entry of this.entries) entry.handler = undefined;
    this.stage = "sleeping";
  }
  async resume(): Promise<void> {
    if (this.stage === "sleeping-pending") await this.transition;
    if (!this.host.valid()) throw pluginStopped();
    if (this.stage === "sleeping") {
      this.stage = "waking";
      this.transition = this.wake();
    }
    if (this.stage === "waking") await this.transition;
  }
  private async wake() {
    try {
      this.rebound = 0;
      await this.host.start();
      if (!this.host.valid()) throw pluginStopped();
      if (this.pinned || this.rebound !== this.entries.length) throw Error("唤醒时插件入口不一致，请重新加载插件");
      this.started();
    } catch (error) {
      if (this.host.valid()) this.host.fault(error instanceof Error ? error : Error(String(error)));
      throw error;
    }
  }
}
