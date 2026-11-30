import { test } from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { applyPluginRemoval, inspectPluginRemoval, pluginRemovalBackups, recoverPluginRemovals } from "../core/plugin-removal-files.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

async function fixture() {
  const root = await temporaryDirectory("whale-removal-backup-");
  const spec = {directory:"plugins/paint", preserve:["assets/originals"]};
  const parent = join(root,spec.directory);
  const programs = {
    "plugin.yaml":"id: paint\nversion: 1.0.0\nrepository: https://github.com/demo/paint\n",
    "lib/index.ts":"custom code", "lib/portrait.ts":"new code",
    "sub/brush/plugin.yaml":"id: brush\nversion: 1.0.0", "sub/brush/local.py":"custom brush",
    "sub/extra/plugin.yaml":"id: extra\nversion: 0.3.0\nname: 表情包工坊", "sub/extra/index.ts":"extra child",
  };
  const data = {"assets/originals/a.png":"original", "config.json":"user choices",
    "sub/brush/data/tags":"tags", "sub/extra/data/mine.png":"image"};
  async function put(path: string, value: string) {
    await mkdir(dirname(join(parent,path)), {recursive:true});
    await writeFile(join(parent,path),value);
  }
  for (const [path,value] of Object.entries({...programs,...data})) await put(path,value);
  return {root,spec,parent,programs,data,put};
}

test("removal backs up exact custom source and extra children and preserves each owner's data in place", async () => {
  const {root,spec,parent,programs,data} = await fixture();
  const before = await inspectPluginRemoval(root,spec);
  assert.deepEqual(before.childIds,["paint/brush","paint/extra"]);
  assert.equal(before.childNames["paint/extra"],"表情包工坊");
  assert.equal(before.manifest.version,"1.0.0");
  assert.equal(before.fileCount,7);
  const original = await lstat(join(parent,"sub/extra/data/mine.png"),{bigint:true});
  let called = false;
  const backup = await applyPluginRemoval(root,spec,before.fingerprint,async () => {
    called = true;
    await assert.rejects(lstat(join(parent,"plugin.yaml")),{code:"ENOENT"});
    assert.equal(await readFile(join(parent,"sub/extra/data/mine.png"),"utf8"),"image");
  });
  assert(called);
  assert.ok(backup.startsWith(pluginRemovalBackups+"/paint-"));
  for (const [path,value] of Object.entries(programs)) {
    assert.equal(await readFile(join(root,backup,"program",path),"utf8"),value);
    await assert.rejects(lstat(join(parent,path)),{code:"ENOENT"});
  }
  for (const [path,value] of Object.entries(data)) {
    assert.equal(await readFile(join(parent,path),"utf8"),value);
    await assert.rejects(lstat(join(root,backup,"program",path)),{code:"ENOENT"});
  }
  assert.equal((await lstat(join(parent,"sub/extra/data/mine.png"),{bigint:true})).ino, original.ino);
  assert.deepEqual(await recoverPluginRemovals(root),[]);
  assert.deepEqual(JSON.parse(await readFile(join(root,backup,"manifest.json"),"utf8")).files.length,7);
});

test("a changed plan leaves programs intact and creates no backup", async () => {
  const {root,spec,put,parent} = await fixture();
  const preview = await inspectPluginRemoval(root,spec);
  await put("sub/extra/index.ts","a later local edit");
  await assert.rejects(applyPluginRemoval(root,spec,preview.fingerprint,async () => assert.fail()),/重新确认卸载/);
  assert.equal(await readFile(join(parent,"sub/extra/index.ts"),"utf8"),"a later local edit");
  await assert.rejects(lstat(join(root,pluginRemovalBackups)),{code:"ENOENT"});
});

test("receipt failure restores original program files without touching the session's data", async () => {
  const {root,spec,parent,programs,data} = await fixture();
  const preview = await inspectPluginRemoval(root,spec);
  await assert.rejects(applyPluginRemoval(root,spec,preview.fingerprint,async () => {throw Error("receipt unavailable");}),
    /receipt unavailable.*已恢复/);
  assert.equal((await inspectPluginRemoval(root,spec)).fingerprint,preview.fingerprint);
  for (const [path,value] of Object.entries({...programs,...data}))
    assert.equal(await readFile(join(parent,path),"utf8"),value);
  assert.deepEqual(await recoverPluginRemovals(root),[]);
});

test("links in an unowned program directory block the entire removal", async () => {
  const {root,spec,parent} = await fixture();
  const outside=join(root,"outside");
  await mkdir(outside);
  await symlink(outside,join(parent,"foreign"),"junction");
  await assert.rejects(inspectPluginRemoval(root,spec),/链接|特殊文件/);
  assert.deepEqual(await readdir(outside),[]);
});

test("only children with actual programs are candidates for independent ownership protection", async () => {
  const {root,spec,put} = await fixture();
  await put("sub/legacy/main.js","local child missing a manifest");
  await put("sub/removed/data/only-data","data of a previously removed child");
  const preview = await inspectPluginRemoval(root,spec);
  assert.deepEqual(preview.childIds,["paint/brush","paint/extra"]);
  assert.deepEqual(preview.programChildIds,["paint/brush","paint/extra","paint/legacy"]);
});

test("interrupted rollback retains later edits and can recover a missing original from the verified backup", async () => {
  const {root,spec,put,parent} = await fixture();
  const preview = await inspectPluginRemoval(root,spec);
  await assert.rejects(applyPluginRemoval(root,spec,preview.fingerprint,async () => {
    await put("lib/index.ts","concurrent user edit");
    throw Error("receipt failed");
  }), /部分文件需从备份恢复/);
  const pendingPath=join(root,".artifacts/plugin-uninstall-pending/plugins.paint.json");
  const journal=JSON.parse(await readFile(pendingPath,"utf8"));
  assert.equal(journal.ready,false);
  assert.equal((await recoverPluginRemovals(root))[0].status,"pending");
  assert.equal(await readFile(join(parent,"lib/index.ts"),"utf8"),"concurrent user edit");
  await writeFile(pendingPath,JSON.stringify({...journal,ready:true}));
  assert.equal((await recoverPluginRemovals(root))[0].status,"pending");
  await writeFile(pendingPath,JSON.stringify(journal));
  // Simulate operator saving the conflicting file separately, and only the backup copy surviving.
  await unlink(join(parent,"lib/index.ts"));
  await unlink(join(root,pluginRemovalBackups,journal.backup,"originals/lib/index.ts"));
  assert.equal((await recoverPluginRemovals(root))[0].status,"restored");
  assert.equal((await inspectPluginRemoval(root,spec)).fingerprint,preview.fingerprint);
  assert.deepEqual(await recoverPluginRemovals(root),[]);
});
