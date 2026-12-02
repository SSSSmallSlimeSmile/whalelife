/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { TransientContext } from "./plugin-api.ts";

/** Copy before routing/queue awaits; never let a caller widen a pending task. */
export function transientContext(value: unknown, transient: boolean): TransientContext | undefined {
  if (value === undefined) return;
  if (!transient) throw Error("隔离上下文仅支持 runTransient/enqueueTransient");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("隔离上下文参数无效");
  const input = value as TransientContext;
  if (input.mode !== "isolated") throw Error("不支持的临时上下文模式");
  const names = input.tools === undefined ? [] : input.tools;
  if (!Array.isArray(names) || names.length > 128 || names.some(name => typeof name !== "string" ||
      !name.trim() || name.length > 128)) throw Error("隔离上下文工具名单无效");
  return Object.freeze({ mode: "isolated", tools: Object.freeze([...new Set<string>(names)]) });
}

/** Built-in memory and archive tools never belong to an isolated task. */
export function isolatedToolAllowed(entry: any, names: readonly string[]) {
  return !!entry && !entry.hostBuiltin && typeof entry.owner === "string" && entry.owner !== "core" && names.includes(entry.name);
}
