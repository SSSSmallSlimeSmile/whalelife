/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { lstat, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { directoryAt } from "./instance-directory.ts";
import { readHostUpdateState } from "./host-supervisor.ts";
import { atomic } from "./memory.ts";

// Workers of one supervisor take turns under the instance lock. The outgoing
// worker (or a new-version trial under an older launcher) can leave one receipt
// for the next worker. A fresh supervisor must still open the console normally.
const handoverFile = "console-handover";
async function consumeHandover(root: string) {
  const dir = await directoryAt(root, ".whalelife-updates");
  if (!dir) return false;
  const path = join(dir, handoverFile);
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128) throw Error("控制台重启标记无效");
  const receipt = await readFile(path, "utf8");
  await unlink(path);
  const { lastResult } = await readHostUpdateState(root);
  const [manager, version, bridge] = receipt.split("/");
  if (!lastResult || version !== lastResult.version) return false;
  if (manager === String(process.ppid)) return true;
  // The stock v0.1.1 manager keeps its lock while a delegated manager forks
  // the first active worker. Its trial and active worker have different parents.
  if (bridge !== "bridge" || !/^[1-9]\d{0,9}$/.test(manager)) return false;
  try { process.kill(Number(manager), 0); return true; }
  catch { return false; }
}

export function watchConsoleStartup(
  root: string, starting: (() => boolean) | undefined,
  onServing: (coldStart: boolean) => Promise<void>, report: (error: unknown) => void,
) {
  const mode = process.argv[4];
  if (!starting || !process.connected || !process.send || !process.argv[2] ||
      resolve(process.argv[2]) !== root || (mode !== "active" && mode !== "trial")) return;
  let closing = false;
  const served = async (packet: {type?: string} | null) => {
    if (packet?.type !== "host-serving" || starting() || closing) return;
    process.off("message", served);
    let coldStart = false;
    try { coldStart = !await consumeHandover(root); }
    catch (error) { report(error); }
    if (!closing) {
      try { await onServing(coldStart); }
      catch (error) { report(error); }
    }
  };
  if (mode === "active") process.on("message", served);
  return async () => {
    closing = true;
    process.off("message", served);
    try {
      const { pending, backupSlot, phase } = await readHostUpdateState(root);
      if (pending) {
        const dir = await directoryAt(root, ".whalelife-updates");
        const bridge = mode === "trial" && phase === "handover" && !backupSlot &&
          resolve(process.argv[1]) === join(root, "core", "host-child.ts");
        if (dir) await atomic(join(dir, handoverFile), `${process.ppid}/${pending}${bridge ? "/bridge" : ""}`);
      }
    } catch (error) { report(error); }
  };
}
