import { CHAT_LIMITS, type ChatFileKind, type FileRef } from "@wa-agent/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiRequestError, NETWORK_ERROR } from "../../api/errors.js";
import { useApi } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import { reduceImage } from "./image-reduce.js";

export type AttachmentStatus = "preparing" | "uploading" | "done" | "failed";

/** One file the owner chose to send with the message, from the moment it is chosen until it is sent. */
export interface AttachmentItem {
  key: string;
  name: string;
  size: number;
  kind: ChatFileKind;
  /** A local address to draw a thumbnail of a picture; revoked when the item leaves. */
  previewUrl: string | null;
  status: AttachmentStatus;
  /** 0 to 1 while uploading. */
  progress: number;
  /** The reference the assistant gave once the upload is done. */
  file: FileRef | null;
  /** A key of `t.chat.attach.errors` when the upload failed. */
  error: string | null;
}

export interface Attachments {
  items: readonly AttachmentItem[];
  /** Whether any file is still being prepared or uploaded: the message cannot go yet. */
  busy: boolean;
  /** The files ready to go with the message. */
  ready: readonly FileRef[];
  full: boolean;
  /** Said to screen readers when files are added or taken out. */
  announcement: string;
  /** Said when the owner chose more files than fit. */
  limitNote: string | null;
  add(files: readonly File[]): void;
  remove(key: string): void;
  retry(key: string): void;
  clear(): void;
}

const KNOWN_ERRORS = new Set(Object.keys(t.chat.attach.errors));

/** The key of the catalog text for a failed upload: the server's code when the screen words it, else a generic one. */
export function uploadErrorKey(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.code === NETWORK_ERROR) return "unreachable";
    if (KNOWN_ERRORS.has(error.code)) return error.code;
  }
  return "failed";
}

function kindOf(type: string): ChatFileKind {
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  return type === "" ? "other" : "document";
}

let counter = 0;
const nextKey = () => {
  counter += 1;
  return `attachment-${counter}`;
};

const previewOf = (file: File): string | null =>
  file.type.startsWith("image/") && typeof URL.createObjectURL === "function"
    ? URL.createObjectURL(file)
    : null;

const revoke = (url: string | null) => {
  if (url !== null && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
};

/**
 * The files being attached to the message in the box: each is reduced if it is a photo, uploaded with progress, and can
 * be cancelled or removed until the message is sent. The upload goes straight to the assistant through the panel; no
 * bytes stay in the panel.
 */
export function useAttachments(): Attachments {
  const api = useApi();
  const [items, setItems] = useState<AttachmentItem[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const [limitNote, setLimitNote] = useState<string | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const controllers = useRef(new Map<string, AbortController>());
  const sources = useRef(new Map<string, File>());
  const mounted = useRef(true);

  const patch = useCallback((key: string, change: Partial<AttachmentItem>) => {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...change } : item)));
  }, []);

  const upload = useCallback(
    async (key: string, source: File) => {
      const controller = new AbortController();
      controllers.current.set(key, controller);
      try {
        patch(key, { status: "preparing", progress: 0, error: null });
        const toSend = await reduceImage(source);
        if (controller.signal.aborted) return;
        patch(key, { status: "uploading", size: toSend.size });
        const file = await api.chatUploadFile(toSend, toSend.name, {
          signal: controller.signal,
          onProgress: (fraction) => patch(key, { progress: fraction }),
        });
        if (mounted.current)
          patch(key, { status: "done", progress: 1, file, name: file.name, size: file.size });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (mounted.current) patch(key, { status: "failed", error: uploadErrorKey(error) });
      } finally {
        controllers.current.delete(key);
      }
    },
    [api, patch],
  );

  const add = useCallback(
    (files: readonly File[]) => {
      const room = CHAT_LIMITS.attachmentsMax - itemsRef.current.length;
      const accepted = files.slice(0, Math.max(0, room));
      setLimitNote(files.length > accepted.length ? t.chat.attach.limit(CHAT_LIMITS.attachmentsMax) : null);
      if (accepted.length === 0) return;
      const created = accepted.map<AttachmentItem>((file) => ({
        key: nextKey(),
        name: file.name,
        size: file.size,
        kind: kindOf(file.type),
        previewUrl: previewOf(file),
        status: "preparing",
        progress: 0,
        file: null,
        error: null,
      }));
      created.forEach((item, index) => {
        const source = accepted[index];
        if (source) sources.current.set(item.key, source);
      });
      setItems((current) => [...current, ...created]);
      setAnnouncement(accepted.map((file) => t.chat.attach.added(file.name)).join(" "));
      created.forEach((item, index) => {
        const source = accepted[index];
        if (source) void upload(item.key, source);
      });
    },
    [upload],
  );

  const remove = useCallback((key: string) => {
    controllers.current.get(key)?.abort();
    controllers.current.delete(key);
    sources.current.delete(key);
    const gone = itemsRef.current.find((item) => item.key === key);
    if (gone) {
      revoke(gone.previewUrl);
      setAnnouncement(t.chat.attach.removed(gone.name));
    }
    setItems((current) => current.filter((item) => item.key !== key));
    setLimitNote(null);
  }, []);

  const retry = useCallback(
    (key: string) => {
      const source = sources.current.get(key);
      if (source) void upload(key, source);
    },
    [upload],
  );

  const clear = useCallback(() => {
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
    sources.current.clear();
    for (const item of itemsRef.current) revoke(item.previewUrl);
    setItems([]);
    setLimitNote(null);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const controller of controllers.current.values()) controller.abort();
      for (const item of itemsRef.current) revoke(item.previewUrl);
    };
  }, []);

  const ready = items.flatMap((item) => (item.status === "done" && item.file !== null ? [item.file] : []));
  return {
    items,
    busy: items.some((item) => item.status === "preparing" || item.status === "uploading"),
    ready,
    full: items.length >= CHAT_LIMITS.attachmentsMax,
    announcement,
    limitNote,
    add,
    remove,
    retry,
    clear,
  };
}
