import * as m from "#paraglide/messages";
import { createStore, useCreateStore, useSelector } from "@tanstack/react-store";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import React, { useCallback, useLayoutEffect, useRef, useMemo } from "react";
import { toast } from "sonner";
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_SIZE_BYTES } from "@alook/shared";
import { prepareCommunityImage } from "../lib/image-thumbnail";
import { isInlineAttachmentContentType } from "../lib/community/media/attachment-content-type";
import { isVideoUploadFile, prepareCommunityVideo } from "../lib/community/media/video-upload-prep";
import type { SendAttachment } from "../lib/community/models/message";
import {
  appendComposerAttachmentSession,
  clearComposerAttachmentSession,
  readComposerAttachmentSession,
  removeComposerAttachmentSessionFiles,
  replaceComposerAttachmentSessionFile,
  transferComposerAttachmentSession,
} from "../lib/community/messages/composer-attachment-session";

export type PendingFile = {
  /** Stable for the lifetime of a same-tab Community attachment draft. */
  draftId?: string;
  file: File;
  thumbnailUrl: string | null;
  thumbnailBlob: Blob | null;
  preparing?: boolean;
  preparationFailed?: boolean;
  width?: number;
  height?: number;
};

type AttachmentDraftFile = {
  draftId: string;
  file: File;
};

type AddPendingFilesOptions = {
  materialize?: boolean | "picker"
};

type PreparationDraft = AttachmentDraftFile & {
  materialized?: Promise<File>;
  materializeSequentially?: boolean;
};

const PICKER_MATERIALIZE_MAX_BYTES = 10 * 1024 * 1024;
const shouldMaterializePickerFile = (file: File): boolean =>
  file.size <= PICKER_MATERIALIZE_MAX_BYTES
  && (isInlineAttachmentContentType(file.type) || file.type.startsWith("image/"));

class UnreadableAttachmentError extends Error {}
class OversizedAttachmentError extends Error {}

function startFileMaterialization(file: File): Promise<File> | undefined {
  if (typeof file.arrayBuffer !== "function") return undefined;
  const expectedSize = file.size;
  let reading: Promise<ArrayBuffer>;
  try {
    reading = file.arrayBuffer();
  } catch (error) {
    const failed = Promise.reject(new UnreadableAttachmentError("Could not read attachment", { cause: error }));
    failed.catch(() => undefined);
    return failed;
  }
  const materialized = reading.then(
    (buffer) => {
      if (expectedSize > 0 && buffer.byteLength === 0) {
        throw new UnreadableAttachmentError("Attachment bytes were empty");
      }
      if (buffer.byteLength > MAX_ATTACHMENT_SIZE_BYTES) {
        throw new OversizedAttachmentError("Attachment exceeds size limit");
      }
      return new File([buffer], file.name, {
        type: file.type,
        lastModified: file.lastModified,
      });
    },
    (error) => {
      throw new UnreadableAttachmentError("Could not read attachment", { cause: error });
    },
  );
  materialized.catch(() => undefined);
  return materialized;
}

function awaitMaterializedFile(materialized: Promise<File>, signal: AbortSignal): Promise<File> {
  return new Promise<File>((resolve, reject) => {
    const abort = () => { cleanup(); reject(new DOMException("Retired attachment preparation", "AbortError")); };
    const timer = setTimeout(() => { cleanup(); reject(new UnreadableAttachmentError("Attachment read timed out")); }, 30_000);
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    void materialized.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

function extractDroppedFiles(dataTransfer: DataTransfer): { files: File[]; directoryNames: string[] } {
  const directoryNames: string[] = [];
  const items = dataTransfer.items;
  if (items && items.length > 0) {
    const files: File[] = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (!item || item.kind !== "file") continue;
      const entry = (
        item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean; name?: string } | null }
      ).webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        directoryNames.push(entry.name || "folder");
        continue;
      }
      const file = item.getAsFile?.();
      if (file) files.push(file);
    }
    if (files.length > 0 || directoryNames.length > 0) {
      return { files, directoryNames };
    }
  }
  return { files: Array.from(dataTransfer.files), directoryNames };
}

const draftIdentity = createStore(0);
function createDraftId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  draftIdentity.setState((value) => value + 1);
  return `attachment-draft-${draftIdentity.get()}`;
}
function revokeThumbnailUrls(files: readonly PendingFile[]) { for (const file of files) if (file.thumbnailUrl) URL.revokeObjectURL(file.thumbnailUrl); }
type PreparationLease = { generation: number; controller: AbortController };
function cancelPreparations(queued: ReadonlyMap<string, PreparationLease>) { for (const lease of queued.values()) lease.controller.abort(); }
const hasInlinePreviewDims = (file: Pick<File, "type">, width?: number, height?: number) =>
  isInlineAttachmentContentType(file.type) && width !== undefined && height !== undefined

function pendingDraft(draft: AttachmentDraftFile): PendingFile { return { ...draft, thumbnailUrl: null, thumbnailBlob: null, preparing: true }; }

export function useFileAttachments(draftSessionScope?: string) {
  const client = useQueryClient();
  const id = useMemo(() => createDraftId(), []);
  const key = useMemo(() => ["application", "attachment-preparation", id], [id]);
  const protocol = useCreateStore({ files: [] as PendingFile[], queued: new Map<string, PreparationLease>() as ReadonlyMap<string, PreparationLease>, generation: 0, active: true, controller: new AbortController(), dragging: false, dragDepth: 0, scope: draftSessionScope });
  const pendingFiles = useSelector(protocol, (state) => state.files);
  const dragging = useSelector(protocol, (state) => state.dragging);
  const fileInputRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    protocol.setState((state) => ({ ...state, active: true, controller: state.controller.signal.aborted ? new AbortController() : state.controller, files: state.files.map((file) => {
      const preview = file.thumbnailBlob ?? (hasInlinePreviewDims(file.file, file.width, file.height) ? file.file : null);
      return preview && !file.thumbnailUrl ? { ...file, thumbnailUrl: URL.createObjectURL(preview) } : file;
    }) }));
    return () => {
      protocol.get().controller.abort();
      cancelPreparations(protocol.get().queued);
      revokeThumbnailUrls(protocol.get().files);
      protocol.setState((state) => ({ ...state, active: false, generation: state.generation + 1, queued: new Map(), files: state.files.filter((file) => !file.preparing).map((file) => ({ ...file, thumbnailUrl: null })), dragging: false, dragDepth: 0 }));
    };
  }, [protocol]);
  type Preparation = { drafts: readonly PreparationDraft[]; generation: number; signal: AbortSignal };
  const preparation = useMutation({ mutationKey: key, scope: { id }, gcTime: 0,
    mutationFn: async ({ drafts, generation, signal }: Preparation) => {
      const eligible = () => protocol.get().active && protocol.get().generation === generation && !signal.aborted;
      if (!eligible()) return;
      for (const { draftId, file, materialized, materializeSequentially } of drafts) {
        const lease = protocol.get().queued.get(draftId);
        const owns = () => eligible() && protocol.get().queued.get(draftId) === lease && !lease?.controller.signal.aborted;
        if (!lease || lease.generation !== generation || !owns()) continue;
        const fileSignal = lease.controller.signal;
        let effectiveFile = file;
        let prepared: PendingFile | null = null;
        let removeUnreadable = false;
        try {
          const pendingMaterialized = materialized
            ?? (materializeSequentially ? startFileMaterialization(file) : undefined);
          if (pendingMaterialized) {
            effectiveFile = await awaitMaterializedFile(pendingMaterialized, fileSignal);
            if (!owns()) continue;
            const activeScope = protocol.get().scope;
            if (activeScope) replaceComposerAttachmentSessionFile(activeScope, draftId, effectiveFile);
          }
          const thumbnail = await new Promise<Awaited<ReturnType<typeof prepareCommunityImage>>>((resolve, reject) => {
            const decoding = new AbortController();
            const abort = () => { decoding.abort(); cleanup(); reject(new DOMException("Retired attachment preparation", "AbortError")); };
            const timer = setTimeout(() => { decoding.abort(); cleanup(); reject(new Error("Image preparation timed out")); }, 30_000);
            const cleanup = () => { clearTimeout(timer); fileSignal.removeEventListener("abort", abort); };
            fileSignal.addEventListener("abort", abort, { once: true });
            if (fileSignal.aborted) { abort(); return; }
            void prepareCommunityImage(effectiveFile, decoding.signal).then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
          });
          if (!owns()) continue;
          const videoPrep = !thumbnail && isVideoUploadFile(effectiveFile)
            ? await prepareCommunityVideo(effectiveFile, fileSignal)
            : null;
          if (!owns()) continue;
          if (videoPrep) effectiveFile = videoPrep.file;
          const blob = thumbnail?.blob ?? videoPrep?.blob ?? null;
          const preview = blob ?? (thumbnail ? effectiveFile : null);
          prepared = {
            draftId, file: effectiveFile, thumbnailUrl: preview ? URL.createObjectURL(preview) : null,
            thumbnailBlob: blob, width: thumbnail?.width ?? videoPrep?.width, height: thumbnail?.height ?? videoPrep?.height,
          };
        } catch (error) {
          if (owns()) {
            if (error instanceof UnreadableAttachmentError || error instanceof OversizedAttachmentError) {
              removeUnreadable = true;
              const activeScope = protocol.get().scope;
              if (activeScope) removeComposerAttachmentSessionFiles(activeScope, [draftId]);
              toast.error(
                error instanceof OversizedAttachmentError
                  ? m.community_messages_composer_attach_exceeds_mb({
                      name: file.name,
                      max: String(Math.floor(MAX_ATTACHMENT_SIZE_BYTES / 1024 / 1024)),
                    })
                  : m.community_messages_composer_attach_read_error({ name: file.name }),
              );
            } else {
              toast.error(m.community_messages_composer_attach_prepare_error({ name: effectiveFile.name }));
              prepared = { draftId, file: effectiveFile, thumbnailUrl: null, thumbnailBlob: null, preparationFailed: true };
            }
          }
        }
        if (!owns()) { if (prepared) revokeThumbnailUrls([prepared]); continue; }
        protocol.setState((state) => {
          const queued = new Map(state.queued);
          queued.delete(draftId);
          return {
            ...state,
            queued,
            files: state.files.flatMap((pending) => {
              if (pending.draftId !== draftId) return [pending];
              if (removeUnreadable) return [];
              return prepared ? [prepared] : [];
            }),
          };
        });
      }
    },
  });
  const mutatePreparation = preparation.mutateAsync;
  const queuePreparation = useCallback((drafts: readonly PreparationDraft[], generation: number) => mutatePreparation({ drafts, generation, signal: protocol.get().controller.signal }), [mutatePreparation, protocol]);
  const clearPendingFiles = useCallback(() => {
    const state = protocol.get();
    state.controller.abort();
    cancelPreparations(state.queued);
    if (state.scope) clearComposerAttachmentSession(state.scope);
    revokeThumbnailUrls(state.files);
    protocol.setState((current) => ({ ...current, files: [], queued: new Map(), generation: current.generation + 1, controller: new AbortController() }));
  }, [protocol]);
  const transferPendingFiles = useCallback(() => {
    const state = protocol.get();
    state.controller.abort();
    cancelPreparations(state.queued);
    if (state.scope) transferComposerAttachmentSession(state.scope);
    protocol.setState((current) => ({ ...current, files: [], generation: current.generation + 1, queued: new Map(), controller: new AbortController() }));
    return state.files;
  }, [protocol]);
  const restorePendingFiles = useCallback((restored: readonly SendAttachment[]) => {
    const state = protocol.get();
    if (!state.active || restored.length === 0) return;
    const remainingSlots = MAX_ATTACHMENTS_PER_MESSAGE - state.files.length;
    if (remainingSlots <= 0) return;
    const slice = restored.slice(0, remainingSlots);
    const drafts = slice.map((att) => ({ draftId: createDraftId(), file: att.file }));
    if (state.scope) {
      const result = appendComposerAttachmentSession(state.scope, drafts);
      if (!result.accepted) return;
    }
    const nextFiles: PendingFile[] = slice.map((att, idx) => {
      const preview = att.thumbnailBlob ?? (hasInlinePreviewDims(att.file, att.width, att.height) ? att.file : null);
      return {
        draftId: drafts[idx]!.draftId,
        file: att.file,
        thumbnailUrl: preview ? URL.createObjectURL(preview) : null,
        thumbnailBlob: att.thumbnailBlob ?? null,
        width: att.width,
        height: att.height,
      };
    });
    protocol.setState((current) => ({ ...current, files: [...current.files, ...nextFiles] }));
  }, [protocol]);
  const addPendingFiles = useCallback(async (files: File[], options?: AddPendingFilesOptions) => {
    const state = protocol.get();
    if (!state.active) return;
    const { scope } = state;
    const valid = files.filter((file) => {
      if (file.size <= MAX_ATTACHMENT_SIZE_BYTES) return true;
      toast.error(
        m.community_messages_composer_attach_exceeds_mb({
          name: file.name,
          max: String(Math.floor(MAX_ATTACHMENT_SIZE_BYTES / 1024 / 1024)),
        }),
      );
      return false;
    });
    if (!valid.length) return;
    if (state.files.length + valid.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      toast.error(m.community_messages_composer_attach_max_files({ max: String(MAX_ATTACHMENTS_PER_MESSAGE) }));
      return;
    }
    const drafts = valid.map((file) => ({ draftId: createDraftId(), file }));
    if (scope) {
      const result = appendComposerAttachmentSession(scope, drafts);
      if (result.evictedScopes > 0) toast.info(m.community_messages_composer_attach_drafts_cleared());
      if (!result.accepted) {
        toast.error(m.community_messages_composer_attach_draft_memory_limit());
        return;
      }
    }
    const preparedDrafts: PreparationDraft[] = drafts.map((draft) => ({
      ...draft,
      ...(options?.materialize === true
        ? { materialized: startFileMaterialization(draft.file) }
        : options?.materialize === "picker" && shouldMaterializePickerFile(draft.file)
          ? { materializeSequentially: true }
          : {}),
    }));
    protocol.setState((current) => ({ ...current, files: [...current.files, ...drafts.map(pendingDraft)], queued: new Map([...current.queued, ...drafts.map((draft) => [draft.draftId, { generation: state.generation, controller: new AbortController() }] as const)]) }));
    await queuePreparation(preparedDrafts, state.generation);
  }, [protocol, queuePreparation]);
  useLayoutEffect(() => {
    if (protocol.get().scope !== draftSessionScope) {
      const previous = protocol.get();
      previous.controller.abort();
      cancelPreparations(previous.queued);
      revokeThumbnailUrls(previous.files);
      protocol.setState((state) => ({ ...state, scope: draftSessionScope, files: [], generation: state.generation + 1, queued: new Map(), controller: new AbortController() }));
    }
    const state = protocol.get();
    const drafts = draftSessionScope ? readComposerAttachmentSession(draftSessionScope) : [];
    const unique = [...new Map(drafts.map((draft) => [draft.draftId, draft])).values()];
    const retained = new Set(state.files.map((file) => file.draftId));
    const missing = unique.filter((draft) => !retained.has(draft.draftId)).slice(0, MAX_ATTACHMENTS_PER_MESSAGE - state.files.length);
    if (!missing.length) return;
    protocol.setState((current) => ({ ...current, files: [...current.files, ...missing.map(pendingDraft)], queued: new Map([...current.queued, ...missing.map((draft) => [draft.draftId, { generation: state.generation, controller: new AbortController() }] as const)]) }));
    void queuePreparation(missing, state.generation).catch(() => undefined);
  }, [draftSessionScope, protocol, queuePreparation]);
  const awaitPendingFiles = useCallback(async (): Promise<readonly PendingFile[]> => {
    const original = protocol.get(), assert = () => {
      if (!protocol.get().active || protocol.get().generation !== original.generation) throw new DOMException("Retired attachment preparation", "AbortError");
    };
    assert();
    await new Promise<void>((resolve, reject) => {
      let release: () => void = () => undefined;
      const finish = () => {
        try { assert(); } catch (error) { cleanup(); reject(error); return; }
        if (!client.getMutationCache().findAll({ mutationKey: key, status: "pending" }).length) { cleanup(); resolve(); }
      };
      const cleanup = () => { release(); original.controller.signal.removeEventListener("abort", finish); };
      release = client.getMutationCache().subscribe(finish);
      original.controller.signal.addEventListener("abort", finish, { once: true });
      finish();
    });
    assert();
    const files = protocol.get().files;
    if (files.some((file) => file.preparationFailed)) throw new Error("Attachment preparation failed");
    return files;
  }, [client, key, protocol]);
  const handleFileSelect = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) {
      void addPendingFiles(Array.from(event.target.files), { materialize: "picker" }).catch(() => undefined);
    }
    event.target.value = "";
  }, [addPendingFiles]);
  const removePendingFile = useCallback((index: number) => {
    const state = protocol.get(), removed = state.files[index];
    const queued = new Map(state.queued);
    if (removed?.draftId) { queued.get(removed.draftId)?.controller.abort(); queued.delete(removed.draftId); }
    if (removed?.draftId && state.scope) removeComposerAttachmentSessionFiles(state.scope, [removed.draftId]);
    if (removed?.thumbnailUrl) URL.revokeObjectURL(removed.thumbnailUrl);
    protocol.setState((current) => ({ ...current, queued, files: current.files.filter((_, item) => item !== index) }));
  }, [protocol]);
  const handleDragEnter = useCallback((event: React.DragEvent) => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); event.stopPropagation(); protocol.setState((state) => ({ ...state, dragDepth: state.dragDepth + 1, dragging: true })); }, [protocol]);
  const handleDragLeave = useCallback((event: React.DragEvent) => { if (!protocol.get().dragging) return; event.preventDefault(); event.stopPropagation(); protocol.setState((state) => ({ ...state, dragDepth: Math.max(0, state.dragDepth - 1), dragging: state.dragDepth > 1 })); }, [protocol]);
  const handleDragOver = useCallback((event: React.DragEvent) => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "copy"; }, []);
  const handleDrop = useCallback((event: React.DragEvent) => {
    if (!event.dataTransfer.files.length && !event.dataTransfer.types?.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    protocol.setState((state) => ({ ...state, dragging: false, dragDepth: 0 }));
    const { files, directoryNames } = extractDroppedFiles(event.dataTransfer);
    for (const name of directoryNames) {
      toast.error(m.community_messages_composer_attach_folder_error({ name }));
    }
    if (files.length) void addPendingFiles(files, { materialize: true }).catch(() => undefined);
  }, [addPendingFiles, protocol]);
  return { pendingFiles, readPendingFiles: () => protocol.get().files, clearPendingFiles, transferPendingFiles, restorePendingFiles, awaitPendingFiles, fileInputRef, addPendingFiles, handleFileSelect, removePendingFile, dragging, handleDragEnter, handleDragLeave, handleDragOver, handleDrop };
}
