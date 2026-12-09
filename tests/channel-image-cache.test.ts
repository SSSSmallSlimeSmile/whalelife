/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { containsAttachedImageBytes } from "../core/channel-images.ts";
import type { ChannelImage } from "../core/plugin-api.ts";

test("同一附件多次检查只做一次 base64 编码", (t) => {
  const data = Uint8Array.of(0xfb, 0xff, 0x01, 0x02);
  const image: ChannelImage = { type: "image", mimeType: "image/png", data };
  const encoded = Buffer.from(data).toString("base64");
  const toString = Buffer.prototype.toString;
  let encodings = 0;
  t.mock.method(Buffer.prototype, "toString", function (this: Buffer, ...args: Parameters<Buffer["toString"]>) {
    if (args[0] === "base64" && this.buffer === data.buffer && this.byteOffset === data.byteOffset &&
        this.byteLength === data.byteLength) {
      encodings += 1;
    }
    return toString.apply(this, args);
  });

  assert.equal(containsAttachedImageBytes("无关说明", [image]), false);
  assert.equal(containsAttachedImageBytes(encoded, [image]), true);
  assert.equal(containsAttachedImageBytes("图片 " + encoded, [image]), true);
  assert.equal(encodings, 1);
});
