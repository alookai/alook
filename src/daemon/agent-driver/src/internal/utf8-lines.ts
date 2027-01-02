import { StringDecoder } from "node:string_decoder";

export class Utf8TextDecoder {
  private decoder = new StringDecoder("utf8");
  write(chunk: Uint8Array | string): string {
    return this.decoder.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  end(): string { return this.decoder.end(); }
  clear(): void { this.decoder = new StringDecoder("utf8"); }
}

export class Utf8LineFramer {
  private readonly decoder = new Utf8TextDecoder();
  private fragments: string[] = [];
  private bufferedBytes = 0;
  constructor(private readonly maxBufferedBytes?: number) {}
  get pendingByteLength(): number { return this.bufferedBytes; }
  write(chunk: Uint8Array | string): string[] {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (this.maxBufferedBytes !== undefined) {
      let lineStart = 0;
      let prefixBytes = this.bufferedBytes;
      while (lineStart < bytes.byteLength) {
        const newline = bytes.indexOf(0x0a, lineStart);
        if (newline === -1) {
          if (prefixBytes + (bytes.byteLength - lineStart) > this.maxBufferedBytes) {
            this.clear();
            throw new Error("UTF-8 line buffer exceeded its byte limit");
          }
          break;
        }
        if (prefixBytes + (newline - lineStart) > this.maxBufferedBytes) {
          this.clear();
          throw new Error("UTF-8 line buffer exceeded its byte limit");
        }
        prefixBytes = 0;
        lineStart = newline + 1;
      }
    }
    const text = this.decoder.write(bytes);
    const lastDelimiter = bytes.lastIndexOf(0x0a);
    this.bufferedBytes = lastDelimiter === -1
      ? this.bufferedBytes + bytes.byteLength
      : bytes.byteLength - lastDelimiter - 1;
    const lines: string[] = [];
    let offset = 0;
    for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", offset)) {
      this.fragments.push(text.slice(offset, newline));
      lines.push(this.fragments.join(""));
      this.fragments = [];
      offset = newline + 1;
    }
    if (offset < text.length) {
      const tail = text.slice(offset);
      this.fragments.push(tail);
    }
    return lines;
  }
  end(): string[] {
    const tail = this.decoder.end();
    if (tail) this.fragments.push(tail);
    this.bufferedBytes = 0;
    if (this.fragments.length === 0) return [];
    const line = this.fragments.join("");
    this.fragments = [];
    return line ? [line] : [];
  }
  clear(): void { this.fragments = []; this.bufferedBytes = 0; this.decoder.clear(); }
}
