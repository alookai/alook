import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { detectRasterImageMime } from "@alook/shared";

export type RasterFormat = "png" | "jpeg" | "webp" | "gif";

export type RasterImage = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

export type RasterMetadata = {
  format: RasterFormat;
  width: number;
  height: number;
};

const MAX_RASTER_PIXELS = 100_000_000;
const WASM_SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, 0x03,
  0x02, 0x01, 0x00, 0x0a, 0x0a, 0x01, 0x08, 0x00,
  0x41, 0x00, 0xfd, 0x0f, 0xfd, 0x62, 0x0b,
]);

const requireFromHere = createRequire(import.meta.url);

class NodeImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(dataOrWidth: Uint8ClampedArray | number, widthOrHeight: number, height?: number) {
    if (typeof dataOrWidth === "number") {
      this.width = dataOrWidth;
      this.height = widthOrHeight;
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
      return;
    }
    this.data = dataOrWidth;
    this.width = widthOrHeight;
    this.height = height ?? dataOrWidth.length / (widthOrHeight * 4);
  }
}

function ensureImageDataGlobal(): void {
  const g = globalThis as { ImageData?: unknown };
  if (typeof g.ImageData === "undefined") {
    g.ImageData = NodeImageData;
  }
}

type WasmModule = object;
type WasmGlobal = {
  compile(bytes: Uint8Array): Promise<WasmModule>;
  validate(bytes: Uint8Array): boolean;
};

function getWebAssembly(): WasmGlobal {
  const wasm = (globalThis as { WebAssembly?: WasmGlobal }).WebAssembly;
  if (!wasm) throw new Error("WebAssembly runtime is unavailable");
  return wasm;
}

const STAGED_JSQUASH_WASM_BASENAMES: Readonly<Record<string, string>> = {
  "@jsquash/png/codec/pkg/squoosh_png_bg.wasm": "squoosh_png_bg.wasm",
  "@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm": "mozjpeg_dec.wasm",
  "@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm": "mozjpeg_enc.wasm",
  "@jsquash/webp/codec/dec/webp_dec.wasm": "webp_dec.wasm",
  "@jsquash/webp/codec/enc/webp_enc.wasm": "webp_enc.wasm",
  "@jsquash/webp/codec/enc/webp_enc_simd.wasm": "webp_enc_simd.wasm",
  "@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm": "squoosh_resize_bg.wasm",
};

async function compileWasm(specifier: string): Promise<WasmModule> {
  const stagedBasename = STAGED_JSQUASH_WASM_BASENAMES[specifier];
  if (stagedBasename) {
    const candidates = [
      new URL(`../assets/jsquash/${stagedBasename}`, import.meta.url),
      new URL(`./assets/jsquash/${stagedBasename}`, import.meta.url),
    ];
    for (const candidate of candidates) {
      try {
        const candidatePath = fileURLToPath(candidate);
        if (existsSync(candidatePath)) {
          return getWebAssembly().compile(readFileSync(candidatePath));
        }
      } catch {
        continue;
      }
    }
  }
  const wasmPath = requireFromHere.resolve(specifier);
  return getWebAssembly().compile(readFileSync(wasmPath));
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function normalizeImage(raw: { width: number; height: number; data: Uint8ClampedArray }): RasterImage {
  const { width, height } = raw;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("invalid decoded image dimensions");
  }
  if (width * height > MAX_RASTER_PIXELS) {
    throw new Error("image pixel count exceeds safety limit");
  }
  const expected = width * height * 4;
  if (raw.data.byteLength !== expected) {
    throw new Error("decoded pixel buffer length mismatch");
  }
  if (raw.data.byteOffset === 0 && raw.data.buffer.byteLength === expected) {
    return { width, height, data: raw.data };
  }
  const tight = new Uint8ClampedArray(expected);
  tight.set(raw.data);
  return { width, height, data: tight };
}

export function detectRasterFormat(bytes: Uint8Array): RasterFormat | null {
  const mime = detectRasterImageMime(bytes);
  return mime ? (mime.slice(6) as RasterFormat) : null;
}

export function readJpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) return 1;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.byteLength) return 1;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) return 1;
    if (marker >= 0xd0 && marker <= 0xd8) continue;
    if (offset + 2 > bytes.byteLength) return 1;
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) return 1;
    if (marker === 0xe1 && segmentLength >= 16) {
      const start = offset + 2;
      if (
        bytes[start] === 0x45 && bytes[start + 1] === 0x78 && bytes[start + 2] === 0x69
        && bytes[start + 3] === 0x66 && bytes[start + 4] === 0x00 && bytes[start + 5] === 0x00
      ) {
        const tiff = start + 6;
        const limit = offset + segmentLength;
        if (tiff + 8 > limit) return 1;
        const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
        const big = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
        if (!little && !big) return 1;
        if (view.getUint16(tiff + 2, little) !== 0x002a) return 1;
        const ifdOffset = view.getUint32(tiff + 4, little);
        const ifd = tiff + ifdOffset;
        if (ifd + 2 > limit) return 1;
        const entries = view.getUint16(ifd, little);
        for (let i = 0; i < entries; i += 1) {
          const entry = ifd + 2 + i * 12;
          if (entry + 12 > limit) break;
          if (view.getUint16(entry, little) === 0x0112) {
            const value = view.getUint16(entry + 8, little);
            return value >= 1 && value <= 8 ? value : 1;
          }
        }
        return 1;
      }
    }
    offset += segmentLength;
  }
  return 1;
}

export function applyExifOrientation(image: RasterImage, orientation: number): RasterImage {
  if (orientation <= 1 || orientation > 8) return image;
  const { width, height, data } = image;
  const swapped = orientation >= 5;
  const outWidth = swapped ? height : width;
  const outHeight = swapped ? width : height;
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let dx = x;
      let dy = y;
      switch (orientation) {
        case 2: dx = width - 1 - x; dy = y; break;
        case 3: dx = width - 1 - x; dy = height - 1 - y; break;
        case 4: dx = x; dy = height - 1 - y; break;
        case 5: dx = y; dy = x; break;
        case 6: dx = height - 1 - y; dy = x; break;
        case 7: dx = height - 1 - y; dy = width - 1 - x; break;
        case 8: dx = y; dy = width - 1 - x; break;
      }
      const srcIdx = (y * width + x) * 4;
      const dstIdx = (dy * outWidth + dx) * 4;
      out[dstIdx] = data[srcIdx]!;
      out[dstIdx + 1] = data[srcIdx + 1]!;
      out[dstIdx + 2] = data[srcIdx + 2]!;
      out[dstIdx + 3] = data[srcIdx + 3]!;
    }
  }
  return { width: outWidth, height: outHeight, data: out };
}

let pngDecodeReady: Promise<(data: ArrayBuffer) => Promise<RasterImage>> | undefined;
let pngEncodeReady: Promise<(image: RasterImage) => Promise<ArrayBuffer>> | undefined;
let jpegDecodeReady: Promise<(data: ArrayBuffer, opts?: { preserveOrientation?: boolean }) => Promise<RasterImage>> | undefined;
let jpegEncodeReady: Promise<(image: RasterImage, opts?: { quality?: number }) => Promise<ArrayBuffer>> | undefined;
let webpDecodeReady: Promise<(data: ArrayBuffer) => Promise<RasterImage>> | undefined;
let webpEncodeReady: Promise<(image: RasterImage, opts?: { quality?: number }) => Promise<ArrayBuffer>> | undefined;
let resizeReady: Promise<(image: RasterImage, opts: { width: number; height: number; method?: string }) => Promise<RasterImage>> | undefined;

function loadPngDecode() {
  pngDecodeReady ??= (async () => {
    ensureImageDataGlobal();
    const mod = await import("@jsquash/png/decode.js") as {
      init: (wasm: WasmModule) => Promise<unknown>;
      default: (data: ArrayBuffer) => Promise<RasterImage>;
    };
    await mod.init(await compileWasm("@jsquash/png/codec/pkg/squoosh_png_bg.wasm"));
    return mod.default;
  })();
  return pngDecodeReady;
}

function loadPngEncode() {
  pngEncodeReady ??= (async () => {
    ensureImageDataGlobal();
    const mod = await import("@jsquash/png/encode.js") as {
      init: (wasm: WasmModule) => Promise<unknown>;
      default: (image: RasterImage) => Promise<ArrayBuffer>;
    };
    await mod.init(await compileWasm("@jsquash/png/codec/pkg/squoosh_png_bg.wasm"));
    return mod.default;
  })();
  return pngEncodeReady;
}

function loadJpegDecode() {
  jpegDecodeReady ??= (async () => {
    ensureImageDataGlobal();
    const mod = await import("@jsquash/jpeg/decode.js") as {
      init: (wasm: WasmModule) => Promise<unknown>;
      default: (data: ArrayBuffer, opts?: { preserveOrientation?: boolean }) => Promise<RasterImage>;
    };
    await mod.init(await compileWasm("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm"));
    return mod.default;
  })();
  return jpegDecodeReady;
}

function loadJpegEncode() {
  jpegEncodeReady ??= (async () => {
    ensureImageDataGlobal();
    const mod = await import("@jsquash/jpeg/encode.js") as {
      init: (wasm: WasmModule) => Promise<unknown>;
      default: (image: RasterImage, opts?: { quality?: number }) => Promise<ArrayBuffer>;
    };
    await mod.init(await compileWasm("@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm"));
    return mod.default;
  })();
  return jpegEncodeReady;
}

function loadWebpDecode() {
  webpDecodeReady ??= (async () => {
    ensureImageDataGlobal();
    const mod = await import("@jsquash/webp/decode.js") as {
      init: (wasm: WasmModule) => Promise<unknown>;
      default: (data: ArrayBuffer) => Promise<RasterImage>;
    };
    await mod.init(await compileWasm("@jsquash/webp/codec/dec/webp_dec.wasm"));
    return mod.default;
  })();
  return webpDecodeReady;
}

function loadWebpEncode() {
  webpEncodeReady ??= (async () => {
    ensureImageDataGlobal();
    const mod = await import("@jsquash/webp/encode.js") as {
      init: (wasm: WasmModule) => Promise<unknown>;
      default: (image: RasterImage, opts?: { quality?: number }) => Promise<ArrayBuffer>;
    };
    const wasmSpecifier = getWebAssembly().validate(WASM_SIMD_PROBE)
      ? "@jsquash/webp/codec/enc/webp_enc_simd.wasm"
      : "@jsquash/webp/codec/enc/webp_enc.wasm";
    await mod.init(await compileWasm(wasmSpecifier));
    return mod.default;
  })();
  return webpEncodeReady;
}

function loadResize() {
  resizeReady ??= (async () => {
    ensureImageDataGlobal();
    const mod = await import("@jsquash/resize") as unknown as {
      initResize: (wasm: WasmModule) => Promise<unknown>;
      default: (image: RasterImage, opts: { width: number; height: number; method?: string }) => Promise<RasterImage>;
    };
    await mod.initResize(await compileWasm("@jsquash/resize/lib/resize/pkg/squoosh_resize_bg.wasm"));
    return mod.default;
  })();
  return resizeReady;
}

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

function assertBoundedDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("invalid image dimensions");
  }
  if (width * height > MAX_RASTER_PIXELS) {
    throw new Error("image pixel count exceeds safety limit");
  }
}

export async function decodeRasterImage(
  bytes: Uint8Array,
  options?: { autoRotate?: boolean },
): Promise<{ format: RasterFormat; image: RasterImage }> {
  const format = detectRasterFormat(bytes);
  if (!format) {
    throw new Error("unsupported or corrupt raster image");
  }
  if (format === "png") {
    const dims = readPngDimensions(bytes);
    if (!dims) throw new Error("corrupt PNG header");
    assertBoundedDimensions(dims.width, dims.height);
    const decode = await loadPngDecode();
    const decoded = await decode(toExactArrayBuffer(bytes));
    return { format, image: normalizeImage(decoded) };
  }
  if (format === "jpeg") {
    const decode = await loadJpegDecode();
    const decoded = normalizeImage(await decode(toExactArrayBuffer(bytes), { preserveOrientation: false }));
    const image = options?.autoRotate
      ? applyExifOrientation(decoded, readJpegExifOrientation(bytes))
      : decoded;
    return { format, image };
  }
  if (format === "webp") {
    const decode = await loadWebpDecode();
    const decoded = await decode(toExactArrayBuffer(bytes));
    return { format, image: normalizeImage(decoded) };
  }
  const { GifReader } = await import("omggif");
  const reader = new GifReader(bytes);
  assertBoundedDimensions(reader.width, reader.height);
  if (reader.numFrames() < 1) {
    throw new Error("GIF has no frames");
  }
  const rgba = new Uint8ClampedArray(reader.width * reader.height * 4);
  reader.decodeAndBlitFrameRGBA(0, rgba);
  return { format, image: { width: reader.width, height: reader.height, data: rgba } };
}

export async function readRasterMetadata(bytes: Uint8Array): Promise<RasterMetadata> {
  const { format, image } = await decodeRasterImage(bytes);
  return { format, width: image.width, height: image.height };
}

function cropCenter(image: RasterImage, targetWidth: number, targetHeight: number): RasterImage {
  const targetRatio = targetWidth / targetHeight;
  const sourceRatio = image.width / image.height;
  let cropW = image.width;
  let cropH = image.height;
  if (sourceRatio > targetRatio) {
    cropW = Math.max(1, Math.round(image.height * targetRatio));
  } else if (sourceRatio < targetRatio) {
    cropH = Math.max(1, Math.round(image.width / targetRatio));
  }
  if (cropW === image.width && cropH === image.height) return image;
  const sx = Math.floor((image.width - cropW) / 2);
  const sy = Math.floor((image.height - cropH) / 2);
  const out = new Uint8ClampedArray(cropW * cropH * 4);
  for (let y = 0; y < cropH; y += 1) {
    const srcStart = ((sy + y) * image.width + sx) * 4;
    out.set(image.data.subarray(srcStart, srcStart + cropW * 4), y * cropW * 4);
  }
  return { width: cropW, height: cropH, data: out };
}

export async function resizeRasterImage(
  image: RasterImage,
  options: { width: number; height: number; fit: "inside" | "cover"; withoutEnlargement?: boolean },
): Promise<RasterImage> {
  const { width, height, fit, withoutEnlargement = false } = options;
  let working = image;
  let targetWidth: number;
  let targetHeight: number;
  if (fit === "inside") {
    const rawScale = Math.min(width / image.width, height / image.height);
    const scale = withoutEnlargement ? Math.min(1, rawScale) : rawScale;
    targetWidth = Math.max(1, Math.round(image.width * scale));
    targetHeight = Math.max(1, Math.round(image.height * scale));
  } else {
    targetWidth = withoutEnlargement ? Math.min(width, image.width) : width;
    targetHeight = withoutEnlargement ? Math.min(height, image.height) : height;
    working = cropCenter(image, targetWidth, targetHeight);
  }
  if (working.width === targetWidth && working.height === targetHeight) {
    return working;
  }
  const resize = await loadResize();
  return normalizeImage(await resize(working, { width: targetWidth, height: targetHeight, method: "lanczos3" }));
}

function flattenAlphaOnBlack(image: RasterImage): RasterImage {
  const { width, height, data } = image;
  let hasTransparency = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      hasTransparency = true;
      break;
    }
  }
  if (!hasTransparency) return image;
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]! / 255;
    out[i] = Math.round(data[i]! * alpha);
    out[i + 1] = Math.round(data[i + 1]! * alpha);
    out[i + 2] = Math.round(data[i + 2]! * alpha);
    out[i + 3] = 255;
  }
  return { width, height, data: out };
}

export async function encodeRasterWebp(image: RasterImage, quality: number): Promise<Uint8Array> {
  const encode = await loadWebpEncode();
  const buffer = await encode(image, { quality });
  return new Uint8Array(buffer);
}

export async function encodeRasterJpeg(image: RasterImage, quality: number): Promise<Uint8Array> {
  const encode = await loadJpegEncode();
  const buffer = await encode(flattenAlphaOnBlack(image), { quality });
  return new Uint8Array(buffer);
}

export async function encodeRasterPng(image: RasterImage): Promise<Uint8Array> {
  const encode = await loadPngEncode();
  const buffer = await encode(image);
  return new Uint8Array(buffer);
}
