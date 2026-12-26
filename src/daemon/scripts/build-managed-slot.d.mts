export function createDeterministicTarGz(stageDir: string): {
  gzBuffer: Buffer;
  fileCount: number;
  uncompressedBytes: number;
  entries: Array<{ path: string; size: number; mode: number }>;
};

export function buildManagedSlot(options?: {
  version?: string;
  outPath?: string;
  stageDir?: string;
  keepStage?: boolean;
}): {
  version: string;
  outPath: string;
  sha256: string;
  sizeBytes: number;
  fileCount: number;
  uncompressedBytes: number;
  hasMacosHelper: boolean;
  entries: Array<{ path: string; size: number; mode: number }>;
};
