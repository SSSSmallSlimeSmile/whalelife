/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { ChatMessage } from "./plugin-api.ts";

const preferChinese = "如有思考过程，请优先使用中文思考。最终回复的语言、风格和内容仍遵循当前人格和用户要求。";

/** Apply the model preference to the wire copy only, including on tool continuations. */
export function reasoningLanguageMessages(messages: ChatMessage[], language?: "zh"): ChatMessage[] {
  if (language !== "zh") return messages;
  const [first, ...rest] = messages;
  if (first?.role !== "system") return [{ role: "system", content: preferChinese }, ...messages];
  const content = Array.isArray(first.content)
    ? [...first.content, { type: "text" as const, text: preferChinese }]
    : first.content ? first.content + "\n\n" + preferChinese : preferChinese;
  return [{ ...first, content }, ...rest];
}
