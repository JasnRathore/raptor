import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  MAX_INLINE_TEXT_BYTES,
  MAX_UPLOAD_BYTES,
  displayAttachmentPath,
  formatAttachmentLine,
  formatBytes,
  mimeTypeForPath,
  prepareAttachments,
  type PreparedAttachments,
  type UploadRequest,
} from "../src/attachments.js";

describe("attachment helpers", () => {
  it("maps common extensions to MIME types and falls back to octet-stream", () => {
    assert.equal(mimeTypeForPath("notes.md"), "text/markdown");
    assert.equal(mimeTypeForPath("PIC.PNG"), "image/png");
    assert.equal(mimeTypeForPath("photo.jpeg"), "image/jpeg");
    assert.equal(mimeTypeForPath("doc.pdf"), "application/pdf");
    assert.equal(mimeTypeForPath("sheet.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal(mimeTypeForPath("archive.bin"), "application/octet-stream");
    assert.equal(mimeTypeForPath("LICENSE"), "application/octet-stream");
  });

  it("formats byte sizes for logs and warnings", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1023), "1023 B");
    assert.equal(formatBytes(1024), "1 KB");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes(10240), "10 KB");
    assert.equal(formatBytes(10 * 1024 * 1024), "10 MB");
    assert.equal(formatBytes(1572864), "1.5 MB");
  });

  it("shows workspace-relative paths with forward slashes and leaves outside paths absolute", () => {
    const cwd = path.resolve("C:/work/project");
    assert.equal(displayAttachmentPath(cwd, path.join(cwd, "notes", "a.md")), "notes/a.md");
    assert.equal(displayAttachmentPath(cwd, path.join(cwd, "top.txt")), "top.txt");
    const sibling = path.resolve(cwd, "..", "other", "secret.txt");
    assert.equal(displayAttachmentPath(cwd, sibling), sibling);
    assert.equal(displayAttachmentPath(cwd, cwd), cwd);
  });

  it("formats info lines for documents and uploads", () => {
    assert.equal(
      formatAttachmentLine({
        path: "notes.md",
        fileName: "notes.md",
        mimeType: "text/markdown",
        bytes: 1536,
        kind: "text",
        lines: 1,
      }),
      "Attached notes.md (document, 1 line, 1.5 KB)",
    );
    assert.equal(
      formatAttachmentLine({
        path: "src/a.ts",
        fileName: "a.ts",
        mimeType: "text/plain",
        bytes: 12,
        kind: "text",
        lines: 3,
      }),
      "Attached src/a.ts (document, 3 lines, 12 B)",
    );
    assert.equal(
      formatAttachmentLine({
        path: "pic.png",
        fileName: "pic.png",
        mimeType: "image/png",
        bytes: 2048,
        kind: "upload",
        fileUuid: "file-1",
      }),
      "Uploaded pic.png (image/png, 2 KB) to claude.ai",
    );
  });
});

describe("prepareAttachments", () => {
  let root: string;

  before(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "codemode-attachments-"));
  });
  after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  let n = 0;
  async function workspace(files: Record<string, string | Buffer>): Promise<string> {
    const dir = path.join(root, `case-${++n}`, "ws");
    await fsp.mkdir(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(dir, name);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, content);
    }
    return dir;
  }

  function emptyResult(): PreparedAttachments {
    return { attachments: [], files: [], included: [], warnings: [] };
  }

  it("inlines text documents with normalised content and metadata, deduplicating repeated paths", async () => {
    const ws = await workspace({
      "notes.md": "\uFEFF# Title\r\nline two\r\n",
      "data.json": '{"a":1}',
      "crlf.ts": "const a = 1;\r\nconst b = 2;",
    });
    const result = await prepareAttachments(["notes.md", "notes.md", "data.json", "crlf.ts"], {
      cwd: ws,
      upload: async () => {
        throw new Error("text files must not be uploaded");
      },
    });
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.files, []);
    assert.equal(result.attachments.length, 3);
    assert.deepEqual(result.attachments[0], {
      file_name: "notes.md",
      file_type: "text/markdown",
      file_size: Buffer.byteLength("\uFEFF# Title\r\nline two\r\n"),
      extracted_content: "# Title\nline two\n",
    });
    assert.deepEqual(result.attachments[1], {
      file_name: "data.json",
      file_type: "application/json",
      file_size: 7,
      extracted_content: '{"a":1}',
    });
    assert.deepEqual(result.attachments[2], {
      file_name: "crlf.ts",
      file_type: "text/plain",
      file_size: Buffer.byteLength("const a = 1;\r\nconst b = 2;"),
      extracted_content: "const a = 1;\nconst b = 2;",
    });
    assert.equal(result.included.length, 3);
    assert.deepEqual(result.included[0], {
      path: "notes.md",
      fileName: "notes.md",
      mimeType: "text/markdown",
      bytes: Buffer.byteLength("\uFEFF# Title\r\nline two\r\n"),
      kind: "text",
      lines: 2,
    });
    assert.equal(result.included[2]!.lines, 2);
  });

  it("uploads binary files (NUL bytes or invalid UTF-8) and inlines valid text files, even empty ones", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0xfd, 0x80]);
    const ws = await workspace({ "pixel.png": png, "latin1.dat": invalidUtf8, "empty.bin": Buffer.alloc(0), "note.txt": "plain" });
    const uploads: UploadRequest[] = [];
    const started: string[] = [];
    const result = await prepareAttachments(["pixel.png", "latin1.dat", "empty.bin", "note.txt"], {
      cwd: ws,
      upload: async (file) => {
        uploads.push(file);
        return `uuid-${uploads.length}`;
      },
      onUploadStart: (file) => started.push(file.fileName),
    });
    assert.deepEqual(result.warnings, []);
    assert.equal(result.attachments.length, 2, "note.txt and the empty (valid UTF-8) file are inlined");
    assert.deepEqual(
      result.attachments.map((a) => [a.file_name, a.extracted_content, a.file_size]),
      [
        ["empty.bin", "", 0],
        ["note.txt", "plain", 5],
      ],
    );
    assert.deepEqual(result.files, ["uuid-1", "uuid-2"]);
    assert.deepEqual(uploads.map((u) => u.fileName), ["pixel.png", "latin1.dat"]);
    assert.deepEqual(uploads.map((u) => u.mimeType), ["image/png", "application/octet-stream"]);
    assert.deepEqual(uploads[0]!.bytes, png, "uploaded bytes are preserved exactly");
    assert.deepEqual(uploads[1]!.bytes, invalidUtf8);
    assert.deepEqual(started, ["pixel.png", "latin1.dat"]);
    assert.deepEqual(
      result.included.map((i) => [i.path, i.kind]),
      [
        ["pixel.png", "upload"],
        ["latin1.dat", "upload"],
        ["empty.bin", "text"],
        ["note.txt", "text"],
      ],
    );
    assert.equal(result.included[0]!.fileUuid, "uuid-1");
    assert.equal(result.included[2]!.lines, 0);
  });

  it("accepts absolute paths and keeps going after bad files, oversize files and failed uploads", async () => {
    const ws = await workspace({
      "ok.md": "hello",
      "huge.bin": Buffer.alloc(60, 0),
      "big.txt": "abcdefghij",
      "broken.bin": Buffer.from([0, 1, 2]),
      "emptyid.bin": Buffer.from([0, 3]),
      "dir/inside.txt": "x",
    });
    const outside = path.join(path.dirname(ws), "outside.txt");
    await fsp.writeFile(outside, "hi", "utf8");
    let uploadCalls = 0;
    const result = await prepareAttachments(
      [
        "missing.txt",
        "dir",
        "huge.bin",
        "big.txt",
        "broken.bin",
        "emptyid.bin",
        path.join(ws, "ok.md"),
        outside,
      ],
      {
        cwd: ws,
        maxTextBytes: 8,
        maxUploadBytes: 50,
        upload: async (file) => {
          uploadCalls++;
          if (file.fileName === "broken.bin") throw new Error("upstream exploded");
          if (file.fileName === "emptyid.bin") return "";
          return "uuid-ok";
        },
      },
    );
    assert.equal(uploadCalls, 2);
    assert.equal(result.attachments.length, 2, "ok.md and the absolute outside text file are inlined");
    assert.deepEqual(result.attachments.map((a) => a.file_name), ["ok.md", "outside.txt"]);
    assert.deepEqual(result.files, []);
    assert.equal(result.included.length, 2);
    assert.equal(result.included[0]!.path, "ok.md");
    assert.equal(result.included[1]!.path, outside);
    assert.equal(result.warnings.length, 6, result.warnings.join("\n"));
    assert.match(result.warnings[0]!, /Not attaching missing\.txt: no such file\./);
    assert.match(result.warnings[1]!, /Not attaching dir: it is not a regular file\./);
    assert.match(result.warnings[2]!, /Not attaching huge\.bin: it is 60 B \(the attachment limit is 50 B\)\./);
    assert.match(result.warnings[3]!, /Not attaching big\.txt: the text file is 10 B \(inline document limit is 8 B\)/);
    assert.match(result.warnings[4]!, /Could not upload broken\.bin to claude\.ai: upstream exploded/);
    assert.match(result.warnings[5]!, /Could not upload emptyid\.bin to claude\.ai: claude\.ai returned an empty file id/);
  });

  it("uses the documented default limits and returns an empty result for no paths", async () => {
    assert.equal(MAX_INLINE_TEXT_BYTES, 5 * 1024 * 1024);
    assert.equal(MAX_UPLOAD_BYTES, 30 * 1024 * 1024);
    const ws = await workspace({});
    const result = await prepareAttachments([], { cwd: ws, upload: async () => "x" });
    assert.deepEqual(result, emptyResult());
  });
});
