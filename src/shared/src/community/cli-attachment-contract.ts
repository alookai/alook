import type { AttachmentDisplayMode } from "./meme";

export interface AgentAttachmentRef {
  id: string;
  filename: string;
  contentType: string | null;
  size: number | null;
  displayMode?: AttachmentDisplayMode;
}

export type FileHandle = {
  data: Blob | Uint8Array;
  filename: string;
  contentType?: string;
};

export type AgentAttachmentUploadResult = {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  hasThumbnail?: boolean;
  displayMode?: AttachmentDisplayMode;
  width?: number;
  height?: number;
};

export type AgentAttachmentDownloadResult = {
  path: string;
  filename: string;
  contentType: string;
  size: number;
};

export interface AttachmentUploadRequest {
  agentId: string;
  target?: string;
  file: FileHandle;
  thumbnail?: FileHandle;
  width?: number;
  height?: number;
  displayMode?: AttachmentDisplayMode;
}
