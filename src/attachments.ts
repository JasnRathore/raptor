import { promises as fsp } from "node:fs";
import path from "node:path";
import type { WebAttachment } from "./claude-web.js";

/**
 * Native claude.ai attachments.
 *
 * The claude.ai web app sends text documents inline in the completion body's
 * `attachments` array (`extracted_content`) and uploads binary files (images,
 * PDFs, office documents) to `POST /api/{org}/upload` first, then lists the
 * returned `file_uuid` values in `files`. This module reads the files the user
 * asked to attach, decides between the two, and produces the pieces the client
 * needs.
 */

/** Text documents up to this size are inlined into the completion request as claude.ai `attachments`. */
export const MAX_INLINE_TEXT_BYTES = 5 * 1024 * 1024;
/** Binary files up to this size are uploaded to claude.ai and referenced by file id. */
export const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Best-effort MIME type from a file's extension. */
export function mimeTypeForPath(fileName: string): string {
  return MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

function textMimeType(fileName: string): string {
  const mime = mimeTypeForPath(fileName);
  return mime.startsWith("text/") || /^application\/(json|xml|yaml)$/.test(mime) ? mime : "text/plain";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  const kb = bytes / 1024;
  if (kb < 1024) return trimZero((kb < 10 ? kb.toFixed(1) : String(Math.round(kb)))) + " KB";
  return trimZero((kb / 1024).toFixed(1)) + " MB";
}

function trimZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

/** Workspace-relative display path when inside `cwd`, else the absolute path. */
export function displayAttachmentPath(cwd: string, abs: string): string {
  const rel = path.relative(cwd, abs);
  if (rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return abs;
}

/** UTF-8 text (BOM stripped, CRLF normalised to LF), or null for binary data. */
function decodeTextFile(bytes: Buffer): string | null {
  if (bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .replace(/^\uFEFF/, "")
      .replace(/\r\n?/g, "\n");
  } catch {
    return null;
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.split("\n").length;
}

export interface UploadRequest {
  fileName: string;
  mimeType: string;
  bytes: Buffer;
}

export interface PreparedAttachment {
  /** Display path: workspace-relative when inside the working directory, absolute otherwise. */
  path: string;
  fileName: string;
  mimeType: string;
  bytes: number;
  /** "text" was inlined as a claude.ai document; "upload" was uploaded and is referenced by uuid. */
  kind: "text" | "upload";
  /** Lines of text in a document attachment. */
  lines?: number;
  /** claude.ai file_uuid for an uploaded binary file. */
  fileUuid?: string;
}

export interface PreparedAttachments {
  /** Inline documents for the completion body's `attachments`. */
  attachments: WebAttachment[];
  /** Uploaded file ids for the completion body's `files`. */
  files: string[];
  included: PreparedAttachment[];
  warnings: string[];
}

export interface PrepareAttachmentsOptions {
  /** Directory relative paths are resolved against (the workspace root). */
  cwd: string;
  /** Uploads one binary file and resolves with its claude.ai `file_uuid`. */
  upload: (file: UploadRequest) => Promise<string>;
  maxTextBytes?: number;
  maxUploadBytes?: number;
  /** Called just before a binary file is uploaded (for a progress line). */
  onUploadStart?: (file: { fileName: string; bytes: number; mimeType: string }) => void;
}

/**
 * Prepare files for native claude.ai attachment. Text files become inline
 * `attachments` documents; everything else (images, PDFs, office files, any
 * binary) is uploaded through `upload` and referenced by uuid. Never throws for
 * a bad file: each problem becomes a warning and the remaining files proceed.
 */
export async function prepareAttachments(
  rawPaths: string[],
  options: PrepareAttachmentsOptions,
): Promise<PreparedAttachments> {
  const cwd = path.resolve(options.cwd);
  const maxText = options.maxTextBytes ?? MAX_INLINE_TEXT_BYTES;
  const maxUpload = options.maxUploadBytes ?? MAX_UPLOAD_BYTES;
  const result: PreparedAttachments = { attachments: [], files: [], included: [], warnings: [] };
  const seen = new Set<string>();

  for (const rawPath of rawPaths) {
    const abs = path.resolve(cwd, rawPath);
    const display = displayAttachmentPath(cwd, abs);
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);

    let stat: import("node:fs").Stats;
    try {
      stat = await fsp.stat(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      result.warnings.push(
        "Not attaching " + display + ": " + (code === "ENOENT" || code === "ENOTDIR" ? "no such file." : errorText(err)),
      );
      continue;
    }
    if (!stat.isFile()) {
      result.warnings.push("Not attaching " + display + ": it is not a regular file.");
      continue;
    }
    if (stat.size > maxUpload) {
      result.warnings.push(
        "Not attaching " + display + ": it is " + formatBytes(stat.size) + " (the attachment limit is " + formatBytes(maxUpload) + ").",
      );
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(abs);
    } catch (err) {
      result.warnings.push("Not attaching " + display + ": " + errorText(err));
      continue;
    }

    const fileName = path.basename(abs);
    const text = decodeTextFile(bytes);
    if (text !== null) {
      if (bytes.length > maxText) {
        result.warnings.push(
          "Not attaching " +
            display +
            ": the text file is " +
            formatBytes(bytes.length) +
            " (inline document limit is " +
            formatBytes(maxText) +
            "); use @file for a truncated excerpt or split the file.",
        );
        continue;
      }
      const mimeType = textMimeType(fileName);
      const lines = countLines(text);
      result.attachments.push({
        file_name: fileName,
        file_type: mimeType,
        file_size: bytes.length,
        extracted_content: text,
      });
      result.included.push({ path: display, fileName, mimeType, bytes: bytes.length, kind: "text", lines });
      continue;
    }

    const mimeType = mimeTypeForPath(fileName);
    try {
      options.onUploadStart?.({ fileName, bytes: bytes.length, mimeType });
      const fileUuid = await options.upload({ fileName, mimeType, bytes });
      if (fileUuid.length === 0) throw new Error("claude.ai returned an empty file id");
      result.files.push(fileUuid);
      result.included.push({ path: display, fileName, mimeType, bytes: bytes.length, kind: "upload", fileUuid });
    } catch (err) {
      result.warnings.push("Could not upload " + display + " to claude.ai: " + errorText(err));
    }
  }
  return result;
}

/** One info line for a prepared attachment. */
export function formatAttachmentLine(item: PreparedAttachment): string {
  const size = formatBytes(item.bytes);
  if (item.kind === "text") {
    const lines = item.lines ?? 0;
    return "Attached " + item.path + " (document, " + (lines === 1 ? "1 line" : lines + " lines") + ", " + size + ")";
  }
  return "Uploaded " + item.path + " (" + item.mimeType + ", " + size + ") to claude.ai";
}
