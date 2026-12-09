/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { ChannelImage } from "./plugin-api.ts";
import { modelImagePart, TOOL_CONTENT_LIMITS, toolContentSnapshot } from "./tool-content.ts";
import { ModelImageInputUnsupportedError } from "./model-http.ts";

export const CHANNEL_IMAGE_LIMITS = TOOL_CONTENT_LIMITS;
const privateImages = new AsyncLocalStorage<readonly ChannelImage[]>();
export const withPrivateChannelImages = <T>(run: () => T, images: readonly ChannelImage[] = []): T => privateImages.run(images, run);
export const channelImagesArePrivate = () => privateImages.getStore() !== undefined;

export function snapshotChannelImages(value: unknown): ChannelImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > CHANNEL_IMAGE_LIMITS.images || value.some(part => part?.type !== "image"))
    throw Error("渠道图片必须是图片块数组，最多16张");
  if (!value.length) return [];
  return toolContentSnapshot(value) as ChannelImage[];
}

/** A receipt fingerprints the ordered media without storing a URL or any bytes. */
export function channelImageFingerprint(images: ChannelImage[]): string {
  const digest = createHash("sha256");
  for (const image of images) {
    digest.update(JSON.stringify([image.mimeType, image.detail ?? "auto", image.data.byteLength]));
    digest.update(image.data);
  }
  return digest.digest("hex");
}

export const channelImageParts = (images: ChannelImage[]) => images.map(modelImagePart);
export const isUnsupportedChannelImage = (error: unknown) => error instanceof ModelImageInputUnsupportedError;

export function containsChannelImageData(text: string, images: readonly ChannelImage[]): boolean {
  return /data:image\/[\w.+-]+;base64,/i.test(text) || containsAttachedImageBytes(text, images);
}

const JSON_UNESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0", '"': '"', "'": "'", "\\": "\\", "/": "/" };

/** \u002b、\/ 这类 JSON 转义会把原样的 base64 打散；逐层还原后再比。 */
function unescapeJsonLike(text: string): string {
  return text.replace(/\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\([\s\S])/g,
    (whole: string, braced: string | undefined, hex: string | undefined, single: string | undefined) => {
      const code = braced ?? hex;
      if (code !== undefined) {
        const value = parseInt(code, 16);
        return value <= 0x10ffff ? String.fromCodePoint(value) : whole;
      }
      return JSON_UNESCAPES[single!] ?? whole;
    });
}

/** 还原到不动点：一层一层追到转义彻底消失为止。 */
const MAX_UNESCAPE_ROUNDS = 32;

/**
 * 不设“最多三层”这种猜测——设了就等于给对手留一层。
 * 还到不动为止，只用一个够大的轮数当防炸闸；到上限还没停下来，
 * 说明这段文本本身就是异常的，宁可按夹带处理，不当安全。
 */
function unescapeToFixpoint(text: string): { text: string; settled: boolean } {
  let current = text;
  for (let round = 0; round < MAX_UNESCAPE_ROUNDS; round += 1) {
    if (!current.includes("\\")) return { text: current, settled: true };
    const next = unescapeJsonLike(current);
    if (next === current) return { text: current, settled: true };
    current = next;
  }
  return { text: current, settled: false };
}

/**
 * base64 只算一次：同一次工具调用里几十个短字段都要查一遍，
 * 每个字段都重新编码一遍几 MB 的图，主进程会被拖住。勘 2026-12-10
 */
const imageBase64Cache = new WeakMap<ChannelImage, string>();
function imageBase64(image: ChannelImage): string {
  let cached = imageBase64Cache.get(image);
  if (cached === undefined) {
    const { data } = image;
    cached = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
    imageBase64Cache.set(image, cached);
  }
  return cached;
}

export function containsAttachedImageBytes(text: string, images: readonly ChannelImage[]): boolean {
  if (!text || !images.length) return false;
  // 还原一次、所有图共用：几张图不再各扫一遍同一段长文本。
  const { text: unescaped, settled } = unescapeToFixpoint(text);
  const compact = unescaped.replace(/\s+/g, "");
  for (const image of images) {
    const needle = imageBase64(image);
    if (text.includes(needle) || unescaped.includes(needle)) return true;
    // 折行（\n、制表）会把 base64 切成几段，抹掉空白再比一次。
    if (compact.length >= needle.length && compact.includes(needle)) return true;
  }
  // 还有还原不掉的转义层：判不清就不放行。这不是“证明夹带”，是保守一侧的取舍。
  return !settled;
}

/** Prevent an ordinary tool from persisting a copy of the current channel attachment. */
export function echoesPrivateChannelImage(value: unknown): boolean {
  const images = privateImages.getStore();
  if (!images?.length) return false;
  const seen = new WeakSet<object>();
  const contains = (item: unknown): boolean => {
    if (typeof item === "string") return containsAttachedImageBytes(item, images);
    if (!item || typeof item !== "object" || seen.has(item)) return false;
    seen.add(item);
    if (item instanceof Uint8Array) {
      const bytes = Buffer.from(item.buffer, item.byteOffset, item.byteLength);
      return images.some(({ data }) => data.byteLength === bytes.length && bytes.equals(data));
    }
    return Object.values(item).some(contains);
  };
  return contains(value);
}

export function safeChannelDescription(value: unknown, images: ChannelImage[] = []): string {
  if (typeof value !== "string" || !value.trim() || value.length > 8192 || containsChannelImageData(value, images))
    throw Error("渠道辅助识图返回的描述无效");
  return value.trim();
}
