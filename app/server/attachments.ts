import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Chat attachments live beside the SQLite ledger. The ledger stores a short
 * markdown reference (`![name](/v1/attachments/att_…)`), so a room history stays
 * small while the bytes are read only when a model turn needs them.
 */
export const ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
const MIME_BY_EXT: Record<string, string> = Object.fromEntries(
  Object.entries(EXT_BY_MIME).map(([mime, ext]) => [ext, mime]),
);
const ID_PATTERN = /^att_[a-f0-9]{32}$/;
const DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/;

export interface StoredAttachment {
  id: string;
  url: string;
  mime: string;
  bytes: number;
}

export function attachmentDir(dbPath: string): string {
  return join(dirname(dbPath), "attachments");
}

export function saveAttachment(dir: string, input: { dataUrl?: unknown; name?: unknown }): StoredAttachment {
  if (typeof input.dataUrl !== "string") throw new Error("dataUrl must be a string");
  const match = DATA_URL.exec(input.dataUrl.trim());
  if (!match) throw new Error("dataUrl must be a base64 png, jpeg, gif or webp image");
  const mime = match[1]!;
  const bytes = Buffer.from(match[2]!, "base64");
  if (!bytes.length) throw new Error("attachment is empty");
  if (bytes.length > ATTACHMENT_MAX_BYTES) throw new Error("attachment exceeds 8 MB");
  mkdirSync(dir, { recursive: true });
  const id = `att_${randomUUID().replaceAll("-", "")}`;
  writeFileSync(join(dir, `${id}.${EXT_BY_MIME[mime]}`), bytes);
  return { id, url: `/v1/attachments/${id}`, mime, bytes: bytes.length };
}

export function readAttachment(dir: string, id: string): { bytes: Buffer; mime: string } | undefined {
  if (!ID_PATTERN.test(id)) return undefined;
  for (const [ext, mime] of Object.entries(MIME_BY_EXT)) {
    const path = join(dir, `${id}.${ext}`);
    if (existsSync(path)) return { bytes: readFileSync(path), mime };
  }
  return undefined;
}

/** Turn a stored attachment URL into a data URL the model can consume. */
export function attachmentDataUrl(dir: string, url: string): string | undefined {
  const match = /^\/v1\/attachments\/(att_[a-f0-9]{32})$/.exec(url);
  if (!match) return undefined;
  const stored = readAttachment(dir, match[1]!);
  if (!stored) return undefined;
  return `data:${stored.mime};base64,${stored.bytes.toString("base64")}`;
}

/** Resolve every local attachment reference in a message for model input. */
export function resolveAttachmentUrls(dir: string, urls: string[]): string[] {
  return urls.flatMap((url) => {
    const resolved = attachmentDataUrl(dir, url);
    return resolved ? [resolved] : url.startsWith("data:") || /^https?:/.test(url) ? [url] : [];
  });
}
