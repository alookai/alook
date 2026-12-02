declare module "omggif" {
  export class GifReader {
    readonly width: number;
    readonly height: number;
    constructor(buf: Uint8Array);
    numFrames(): number;
    decodeAndBlitFrameRGBA(frameNum: number, pixels: Uint8Array | Uint8ClampedArray): void;
  }

  export class GifWriter {
    constructor(buf: Uint8Array, width: number, height: number, gopts?: { loop?: number; palette?: number[] });
    addFrame(
      x: number,
      y: number,
      w: number,
      h: number,
      indexedPixels: Uint8Array | number[],
      opts?: { palette?: number[]; delay?: number; disposal?: number; transparent?: number },
    ): number;
    end(): number;
  }
}
