/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash } from "node:crypto";
import type { SessionBackgroundInput } from "./plugin-api.ts";
import { pluginOrigin, type Origin } from "./provenance.ts";
import { occurrence } from "./time.ts";

export type BackgroundIdentity = { persona_id: string; persona_name: string; persona_revision: string };
export type PreparedSessionBackground = Readonly<{
  sessionId: string; persona: string; owner: string; key: string; parts: readonly string[];
  author: "persona" | "plugin"; origin: Readonly<Origin>; occurred_at?: string;
  id: string; recordIds: readonly string[]; fingerprint: string;
}>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const isContextHistoryRow = (row: any): boolean => row?.type === "message" || row?.type === "plugin_context";

/** Snapshot before any asynchronous routing, identity reads or queue wait. */
export function prepareSessionBackground(owner: string, input: SessionBackgroundInput): PreparedSessionBackground {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("会话背景参数无效");
  const { sessionId, persona, key, author = "plugin" } = input;
  for (const id of [sessionId, persona])
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw Error("请明确指定有效的会话和人格 ID");
  if (typeof key !== "string" || !key.trim() || Array.from(key).length > 128 || /[\u0000-\u001f\u007f]/.test(key))
    throw Error("背景稳定键须为 1–128 字符且不含控制字符");
  if (author !== "persona" && author !== "plugin") throw Error("背景作者须为 persona 或 plugin");
  if (!Array.isArray(input.parts) || input.parts.length < 1 || input.parts.length > 128)
    throw Error("会话背景须包含 1–128 个有序片段");
  let total = 0;
  const parts = Array.from(input.parts, text => {
    if (typeof text !== "string" || !text.trim() || text.length > 64000) throw Error("背景片段不能为空或超过 32000 字符");
    const count = Array.from(text).length;
    if (count > 32000) throw Error("背景片段最多 32000 字符");
    total += count;
    if (total > 1000000) throw Error("一批会话背景最多 1000000 字符");
    return text;
  });
  const origin = Object.freeze(pluginOrigin(owner, input.origin));
  const occurred_at = occurrence(input.occurred_at);
  const id = "background_" + hash([sessionId, persona, owner, key]);
  const fingerprint = hash([sessionId, persona, owner, key, parts, author, origin, occurred_at ?? null]);
  return Object.freeze({ sessionId, persona, owner, key, parts: Object.freeze(parts), author, origin,
    ...(occurred_at ? { occurred_at } : {}), id,
    recordIds: Object.freeze(parts.map((_, i) => "background_" + hash([id, i]))), fingerprint });
}

export function backgroundRows(input: PreparedSessionBackground, identity: BackgroundIdentity, ts: string) {
  if (identity.persona_id !== input.persona) throw Error("背景人格归属不匹配");
  return input.parts.map((text, i) => ({
    type: "plugin_context", role: "background", id: input.recordIds[i], group_id: input.id,
    part_index: i, part_count: input.parts.length, text, ts, session: input.sessionId,
    ...identity, owner: input.owner, key: input.key, author: input.author, origin: { ...input.origin },
    ...(input.occurred_at ? { occurred_at: input.occurred_at } : {}), fingerprint: input.fingerprint,
  }));
}

export function existingBackground(input: PreparedSessionBackground, rows: any[]) {
  const ids = new Set(input.recordIds);
  const saved = rows.filter(row => row.group_id === input.id || ids.has(row.id));
  if (!saved.length) return null;
  if (saved.length !== input.parts.length || saved.some((row, i) =>
    row.type !== "plugin_context" || row.role !== "background" || row.group_id !== input.id ||
    row.id !== input.recordIds[i] || row.part_index !== i || row.part_count !== input.parts.length ||
    row.session !== input.sessionId || row.persona_id !== input.persona || row.owner !== input.owner ||
    row.key !== input.key || row.author !== input.author || row.fingerprint !== input.fingerprint ||
    row.text !== input.parts[i] || JSON.stringify(row.origin) !== JSON.stringify(input.origin) ||
    row.occurred_at !== input.occurred_at)) {
    throw Object.assign(Error("同一背景稳定键已保存不同或不完整的内容；原记录未修改"), { code: "CONTEXT_KEY_CONFLICT" });
  }
  return { id: input.id, recordIds: saved.map(row => row.id as string), duplicate: true };
}
