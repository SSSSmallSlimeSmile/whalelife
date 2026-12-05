/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash } from "node:crypto";
import { basename, extname, resolve, sep } from "node:path";

export type StorageFailureDetails = Readonly<{
  operation: "atomic_write";
  phase: "write_temp" | "rename";
  target: string;
  target_id: string;
  code: string;
  attempts: number;
  retry_wait_ms: number;
  elapsed_ms: number;
  cleanup?: Readonly<{ code: string; temp_retained: true }>;
}>;

// Only metadata captured by the host is recognized. Error messages, paths and
// arbitrary caller-supplied properties never become storage diagnostics.
const failures = new WeakMap<object, StorageFailureDetails>();
const errorCodes = new Set([
  "EACCES", "EBADF", "EBUSY", "EDQUOT", "EEXIST", "EFBIG", "EINTR", "EINVAL",
  "EIO", "EISDIR", "ELOOP", "EMFILE", "ENAMETOOLONG", "ENFILE", "ENOENT",
  "ENOMEM", "ENOSPC", "ENOSYS", "ENOTDIR", "ENOTEMPTY", "ENOTSUP", "ENXIO",
  "EOPNOTSUPP", "EPERM", "EROFS", "ESTALE", "ETXTBSY", "EXDEV",
]);
export function storageErrorCode(error: unknown): string {
  try {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return typeof code === "string" && errorCodes.has(code) ? code : "IO_ERROR";
  } catch { return "IO_ERROR"; }
}

function targetTemplate(file: string): string {
  const path = resolve(file).split(sep).join("/");
  if (/\/sessions\/[^/]+\/knowledge\/state\.json$/.test(path)) return "sessions/<session>/knowledge/state.json";
  if (/\/sessions\/[^/]+\/session\.json$/.test(path)) return "sessions/<session>/session.json";
  if (/\/sessions\/[^/]+\/episodes\/[^/]+\.jsonl$/.test(path)) return "sessions/<session>/episodes/*.jsonl";
  const name = basename(file);
  if (["index.json", "state.json", "session.json", "facts.md"].includes(name)) return name;
  const extension = extname(name);
  return [".json", ".jsonl", ".md"].includes(extension) ? "*" + extension : "file";
}

export function captureAtomicWriteFailure(error: unknown, details: {
  file: string;
  phase: StorageFailureDetails["phase"];
  attempts: number;
  retry_wait_ms: number;
  elapsed_ms: number;
  cleanupError?: unknown;
}): void {
  if ((typeof error !== "object" || error === null) && typeof error !== "function") return;
  const target = resolve(details.file);
  failures.set(error, Object.freeze({
    operation: "atomic_write",
    phase: details.phase,
    target: targetTemplate(details.file),
    target_id: createHash("sha256").update(process.platform === "win32" ? target.toLowerCase() : target).digest("hex").slice(0, 12),
    code: storageErrorCode(error),
    attempts: details.attempts,
    retry_wait_ms: details.retry_wait_ms,
    elapsed_ms: details.elapsed_ms,
    ...(details.cleanupError === undefined ? {} : {
      cleanup: Object.freeze({ code: storageErrorCode(details.cleanupError), temp_retained: true as const }),
    }),
  }));
}

export function storageFailureDetails(error: unknown): StorageFailureDetails | undefined {
  if ((typeof error !== "object" || error === null) && typeof error !== "function") return;
  return failures.get(error);
}
