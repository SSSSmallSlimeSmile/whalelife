/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { directoryAt } from "./instance-directory.ts";
import { atomic } from "./memory.ts";
import { digestFile, pendingPluginRemovals, validPackagePath } from "./official-package-files.ts";
import { replacementIdentity } from "./plugin-replacement-recovery.ts";

export const pluginRemovalBackups = ".artifacts/plugin-uninstall-backups";
const backupHash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const markerName = (directory: string) => directory.replaceAll("/", ".") + ".json";
const directoryPattern = /^plugins\/[a-z][a-z0-9-]*(?:\/sub\/[a-z][a-z0-9-]*)*$/;
type File = {path:string; size:number; sha256:string};
type Tree = {files:File[]; directories:string[]};
type Pending = {format:1; directory:string; backup:string; liveIdentity:string; backupIdentity:string;
  manifestHash:string; previousReceipt:string|null; ready:boolean};
type Recovery = {directory:string; status:"restored"|"committed"|"pending"; message:string};
const hashPattern = /^[a-f0-9]{64}$/;
const parentOf = (path:string) => path.slice(0, Math.max(0,path.lastIndexOf("/")));

async function receiptHash(root: string, directory: string) {
  const {readPackageInstalls} = await import("./community-install-receipts.ts");
  const {community,official} = await readPackageInstalls(root);
  const id = directory.slice("plugins/".length).replaceAll("/sub/", "/");
  const prior = [community.get(id), official.get(id)];
  return prior.some(Boolean) ? backupHash(JSON.stringify(prior)) : null;
}

export async function beginRemoval(root: string, directory: string, backup: string, manifestText: string) {
  const pending = (await directoryAt(root,pendingPluginRemovals,true))!, marker = join(pending,markerName(directory));
  const record: Pending = {format:1, directory, backup:basename(backup), manifestHash:backupHash(manifestText),
    liveIdentity:await replacementIdentity(join(root,directory)), backupIdentity:await replacementIdentity(backup),
    previousReceipt:await receiptHash(root,directory), ready:false};
  const start = join(backup,"start.json");
  await writeFile(start,JSON.stringify(record),{flag:"wx",mode:0o600});
  await link(start,marker); // Publish a complete journal without overwriting any other pending transaction.
  return {
    async ready() { await atomic(marker,JSON.stringify({...record,ready:true})); },
    async rollingBack() { await atomic(marker,JSON.stringify(record)); },
    async finish() { await unlink(marker); }
  };
}

async function checkedText(path: string, sizeLimit: number) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size>sizeLimit) throw Error("卸载恢复记录不是有效的普通文件。");
  return readFile(path,"utf8");
}

function verifyTree(tree: Tree, directory: string, fingerprint: string) {
  if (!Array.isArray(tree.files) || !Array.isArray(tree.directories) ||
      tree.files.some(f=>!f || !validPackagePath(f.path) || !Number.isSafeInteger(f.size) || f.size<0 || !hashPattern.test(f.sha256)) ||
      tree.directories.some(p=>!validPackagePath(p)) ||
      backupHash(JSON.stringify([directory,{files:tree.files,directories:tree.directories}])) !== fingerprint)
    throw Error("备份文件索引与卸载事务不一致。");
}

async function recoverOne(root: string, pending: string, name: string): Promise<Recovery> {
  const directory = name.slice(0,-5).replaceAll(".","/"), marker=join(pending,name);
  try {
    const j: Pending = JSON.parse(await checkedText(marker,8192));
    if (!directoryPattern.test(directory) || j.format!==1 || j.directory!==directory || typeof j.ready!=="boolean" ||
        typeof j.backup!=="string" || !/^[a-z][a-z0-9-]*-[a-zA-Z0-9]{6}$/.test(j.backup) ||
        !j.backup.startsWith(basename(directory)+"-") || !hashPattern.test(j.manifestHash) ||
        (j.previousReceipt!==null && !hashPattern.test(j.previousReceipt))) throw Error("卸载事务身份无效。");
    const base = await directoryAt(root,directory), backup = await directoryAt(root,pluginRemovalBackups+"/"+j.backup);
    if (!backup || !base || await replacementIdentity(backup)!==j.backupIdentity ||
        await replacementIdentity(base)!==j.liveIdentity) throw Error("插件或备份目录的身份已变化。");
    const text=await checkedText(join(backup,"manifest.json"),128*1024*1024);
    if (backupHash(text)!==j.manifestHash) throw Error("备份文件索引的摘要不一致。");
    const tree=JSON.parse(text);
    if (tree.format!==1 || tree.directory!==directory) throw Error("备份索引的插件身份不匹配。");
    verifyTree(tree,directory,tree.fingerprint);
    const current=await receiptHash(root,directory);
    if (j.ready && current===null) {
      // With a receipt its absence is the commit. Without a receipt 'ready' is sufficient; all files were moved.
      for (const file of tree.files as File[]) {
        if (!await directoryAt(base,parentOf(file.path))) continue;
        const live=await lstat(join(base,file.path)).catch(e=>{if(e.code!=="ENOENT")throw e;});
        if (live) throw Error("目标位置重新出现程序文件，已保留现场："+file.path);
      }
      await unlink(marker);
      return {directory,status:"committed",message:"已确认插件卸载，程序备份保存在 "+pluginRemovalBackups+"/"+j.backup};
    }
    if (current!==j.previousReceipt) throw Error("安装记录已变化，已保留卸载备份。");
    const staging=await directoryAt(backup,"originals");
    const program=await directoryAt(backup,"program");
    if (!program) throw Error("找不到本次卸载的程序备份。");
    for (const path of tree.directories as string[]) await directoryAt(base,path,true);
    // Walk the known inventory only. Restore entry points last and never overwrite a user's later edits.
    const files:File[]=tree.files;
    for (const file of [...files.filter(f=>f.path!=="plugin.yaml"),...files.filter(f=>f.path==="plugin.yaml")]) {
      const parent=parentOf(file.path);
      await directoryAt(base,parent,true);
      const dest=join(base,file.path);
      const stageDir=staging && await directoryAt(staging,parent);
      const source=stageDir && join(stageDir,basename(file.path));
      const moved=source && await lstat(source).catch(e=>{if(e.code!=="ENOENT")throw e;});
      const live=await lstat(dest).catch(e=>{if(e.code!=="ENOENT")throw e;});
      if (live && (!live.isFile() || await digestFile(dest,file.size,true)!==file.sha256))
        throw Error("恢复位置已有其他文件，两个版本均已保留："+file.path);
      if (live) continue;
      if (source && moved) {
        if (!moved.isFile() || await digestFile(source,file.size,true)!==file.sha256)
          throw Error("移出后文件已发生变化，已保留两个版本："+file.path);
        await link(source,dest);
      } else {
        if (!await directoryAt(program,parent) || await digestFile(join(program,file.path),file.size,true)!==file.sha256)
          throw Error("程序备份无法通过校验："+file.path);
        await copyFile(join(program,file.path),dest,constants.COPYFILE_EXCL);
        if (await digestFile(dest,file.size,true)!==file.sha256) throw Error("恢复的文件校验失败："+file.path);
      }
    }
    await unlink(marker);
    return {directory,status:"restored",message:"已从中断的卸载中恢复原程序，配置和数据保留在原处。"};
  } catch (error) {
    return {directory,status:"pending",message:error instanceof Error ? error.message : String(error)};
  }
}

/** Boot invokes this before plugin discovery. Finished backups never need to be enumerated. */
export async function recoverPluginRemovals(root: string) {
  const pending=await directoryAt(root,pendingPluginRemovals), results:Recovery[]=[];
  if (pending) for (const name of (await readdir(pending)).sort()) {
    if (name.endsWith(".json")) results.push(await recoverOne(root,pending,name));
  }
  return results;
}
