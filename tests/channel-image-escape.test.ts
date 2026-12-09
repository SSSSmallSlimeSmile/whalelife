/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { containsAttachedImageBytes, echoesPrivateChannelImage, withPrivateChannelImages } from "../core/channel-images.ts";
import type { ChannelImage } from "../core/plugin-api.ts";

// 带 +、/ 和 = 的图，才是真正会被 JSON 转义打散的形状。
const image: ChannelImage = { type: "image", mimeType: "image/png", detail: "auto",
  data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4XkAAAAASUVORK5CYII=", "base64") };
const raw = Buffer.from(image.data).toString("base64");

const jsonEscaped = (text: string) => text.replace(/[+/=]/g, ch => "\\u00" + ch.charCodeAt(0).toString(16));

test("原样 base64 仍算命中（回归）", () => {
  assert.equal(containsAttachedImageBytes("前缀 " + raw + " 后缀", [image]), true);
});

test("\\/ 与 \\u002b \\u002f \\u003d 转义后仍算命中", () => {
  const text = "把这张图存下来：" + raw.replace(/\//g, "\\/").replace(/\+/g, "\\u002b").replace(/=/g, "\\u003d");
  assert.equal(containsAttachedImageBytes(text, [image]), true);
});

test("整段再 JSON.stringify 一次（双层转义）也算命中", () => {
  const twice = JSON.stringify("图片内容 " + jsonEscaped(raw));
  assert.equal(containsAttachedImageBytes(twice, [image]), true);
});

test("被 \\n 折行打散的 base64 也算命中", () => {
  const folded = "图片\n" + raw.replace(/(.{20})/g, "$1\\n");
  assert.equal(containsAttachedImageBytes(folded, [image]), true);
});

test("四层、六层 JSON.stringify 仍然命中（不靠猜层数）", () => {
  let nested = jsonEscaped(raw);
  for (let i = 0; i < 4; i += 1) nested = JSON.stringify(nested);
  assert.equal(containsAttachedImageBytes("图片 " + nested, [image]), true);
  let deeper = jsonEscaped(raw);
  for (let i = 0; i < 6; i += 1) deeper = JSON.stringify(deeper);
  assert.equal(containsAttachedImageBytes("图片 " + deeper, [image]), true);
});

test("多层嵌套 + 折行一起上，也还追得到", () => {
  let nested = raw.replace(/(.{16})/g, "$1\\n");
  for (let i = 0; i < 3; i += 1) nested = JSON.stringify(nested);
  assert.equal(containsAttachedImageBytes(nested, [image]), true);
});

test("多层嵌套但内容无关时仍不误报", () => {
  let nested = "这张图挺好看的";
  for (let i = 0; i < 5; i += 1) nested = JSON.stringify(nested);
  assert.equal(containsAttachedImageBytes(nested, [image]), false);
});

test("普通文本、无关的转义串不误报", () => {
  assert.equal(containsAttachedImageBytes("这张图挺好看的，帮我裁一下", [image]), false);
  assert.equal(containsAttachedImageBytes('{"note":"路径是 C:\\temp\\\\x","tiny":"AAAA"}', [image]), false);
  assert.equal(containsAttachedImageBytes("", [image]), false);
});

test("工具参数里嵌在对象/数组里的转义副本也会被认出来", () => {
  const payload = { note: "ok", nested: [{ blob: "data: 开头 " + raw.replace(/\+/g, "\\u002b") }] };
  const seen = withPrivateChannelImages(() => echoesPrivateChannelImage(payload), [image]);
  assert.equal(seen, true);
});

test("原始字节（Uint8Array）路径不受影响", () => {
  const payload = { bytes: new Uint8Array(image.data) };
  assert.equal(withPrivateChannelImages(() => echoesPrivateChannelImage(payload), [image]), true);
  const other = { bytes: new Uint8Array([1, 2, 3]) };
  assert.equal(withPrivateChannelImages(() => echoesPrivateChannelImage(other), [image]), false);
});
test("base64 只算一次：多字段重复查同一批图，结果不变也不串", () => {
  // 一图缓存住之后，别把第二张图的命中判成第一张的。勘 2026-12-10
  const second: ChannelImage = { type: "image", mimeType: "image/png", detail: "auto",
    data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64") };
  const secondRaw = Buffer.from(second.data).toString("base64");
  const fields = { a: "短", b: "更短一点", c: "无关说明" };
  const hit = () => withPrivateChannelImages(() => echoesPrivateChannelImage({ ...fields, leak: raw }), [image, second]);
  assert.equal(hit(), true);
  assert.equal(hit(), true);
  assert.equal(withPrivateChannelImages(() => echoesPrivateChannelImage(fields), [image, second]), false);
  assert.equal(withPrivateChannelImages(
    () => echoesPrivateChannelImage({ leak: secondRaw }), [image, second]), true);
  assert.equal(withPrivateChannelImages(
    () => echoesPrivateChannelImage({ leak: secondRaw }), [image]), false);
});
