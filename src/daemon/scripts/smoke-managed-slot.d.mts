export function runManagedSlotSmoke(options: {
  tarball: string;
  expectedVersion?: string;
  requireMacosHelper?: boolean;
}): {
  ok: true;
  version: string;
  fileCount: number;
  uncompressedBytes: number;
  hasMacosHelper: boolean;
  probe: {
    ok: boolean;
    pngBytes: number;
    jpegBytes: number;
    webpBytes: number;
  };
};
