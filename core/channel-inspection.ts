/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { ChannelAdapter, DeliveryReference } from "./plugin-api.ts";

/** Stop waiting in either process even if an optional adapter lookup ignores cancellation. */
export async function inspectDeliveryBatch(describe: NonNullable<ChannelAdapter["describeDeliveries"]>, entries: DeliveryReference[], signal: AbortSignal) {
  if (signal.aborted) return [];
  let onAbort!: () => void;
  const cancelled = new Promise<[]>((resolve) => {
    onAbort = () => resolve([]);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([cancelled, describe(entries, { signal })]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
