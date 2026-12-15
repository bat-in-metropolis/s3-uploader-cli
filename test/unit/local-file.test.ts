/**
 * Exercises local file validation against real files in a temporary folder.
 * Nothing here contacts AWS.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  contentTypeFor,
  LocalFileError,
  MAX_UPLOAD_BYTES,
  openLocalFile,
  resolveLocalPath,
  type LocalFile,
} from "../../src/local-file.ts";

let dir: string;
const opened: LocalFile[] = [];

beforeEach(() => {
  // os.tmpdir() is under /var on macOS, itself a symbolic link: parent links must work.
  dir = mkdtempSync(join(tmpdir(), "bb-upload-file-"));
});

afterEach(async () => {
  for (const file of opened.splice(0)) await file.close();
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string | Buffer = "synthetic content\n") {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

async function open(path: string, maxBytes?: number) {
  const file = await openLocalFile(
    path,
    maxBytes === undefined ? {} : { maxBytes },
  );
  opened.push(file);
  return file;
}

async function failure(promise: Promise<unknown>): Promise<LocalFileError> {
  const error = await promise.then(
    () => {
      throw new Error("expected a LocalFileError");
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(LocalFileError);
  return error as LocalFileError;
}

describe("resolveLocalPath", () => {
  const cwd = "/work/project";
  const home = "/home/example";

  it.each([
    ["/abs/report.pdf", "/abs/report.pdf"],
    ["/abs/../abs/./report.pdf", "/abs/report.pdf"],
    ["report.pdf", "/work/project/report.pdf"],
    ["./docs/report.pdf", "/work/project/docs/report.pdf"],
    ["../other/report.pdf", "/work/other/report.pdf"],
    ["~/Downloads/report.pdf", "/home/example/Downloads/report.pdf"],
    ["~", "/home/example"],
    ["Résumé 2026.pdf", "/work/project/Résumé 2026.pdf"],
  ])("resolves %j to %j", (input, expected) => {
    expect(resolveLocalPath(input, cwd, home)).toBe(expected);
  });

  it.each([
    ["", "empty"],
    ["~other/report.pdf", '"~user" paths are not supported'],
    ["docs/", 'ends with "/"'],
  ])("rejects %j", (input, reason) => {
    expect(() => resolveLocalPath(input, cwd, home)).toThrow(LocalFileError);
    expect(() => resolveLocalPath(input, cwd, home)).toThrow(reason);
  });
});

describe("openLocalFile", () => {
  it("opens a regular file and reports its name, size, type and SHA-256", async () => {
    const content = Buffer.from("synthetic pdf bytes");
    const file = await open(write("report.pdf", content));
    expect(file.path).toBe(join(dir, "report.pdf"));
    expect(file.name).toBe("report.pdf");
    expect(file.size).toBe(content.length);
    expect(file.contentType).toBe("application/pdf");
    expect(file.sha256).toBe(
      createHash("sha256").update(content).digest("base64"),
    );
  });

  it("streams exactly the file content, repeatably, without closing the handle", async () => {
    const content = Buffer.from("0123456789".repeat(50_000));
    const file = await open(write("data.bin", content));
    for (let i = 0; i < 2; i += 1) {
      const chunks: Buffer[] = [];
      for await (const chunk of file.createReadStream())
        chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).equals(content)).toBe(true);
    }
    await expect(file.assertUnchanged()).resolves.toBeUndefined();
  });

  it("keeps Unicode file names exactly as stored, in both normalization forms", async () => {
    for (const name of ["Résumé.pdf", "Résumé.txt", "文書 2026.txt"]) {
      const file = await open(write(name));
      expect(file.name).toBe(name);
    }
  });

  it("accepts a path through a symbolic link to a parent folder", async () => {
    mkdirSync(join(dir, "real"));
    write("real/report.pdf");
    symlinkSync(join(dir, "real"), join(dir, "linked"));
    const file = await open(join(dir, "linked", "report.pdf"));
    expect(file.name).toBe("report.pdf");
  });

  it("rejects a missing file", async () => {
    const error = await failure(openLocalFile(join(dir, "missing.pdf")));
    expect(error.message).toBe(`File not found: ${join(dir, "missing.pdf")}`);
  });

  it("rejects a path whose parent is a file", async () => {
    const parent = write("not-a-folder");
    const error = await failure(openLocalFile(join(parent, "x.pdf")));
    expect(error.message).toContain("part of the path is not a folder");
  });

  it("rejects a folder", async () => {
    mkdirSync(join(dir, "folder"));
    const error = await failure(openLocalFile(join(dir, "folder")));
    expect(error.message).toContain("is a folder, not a file");
  });

  it("rejects a symbolic link to a file as the final component", async () => {
    symlinkSync(write("target.pdf"), join(dir, "link.pdf"));
    const error = await failure(openLocalFile(join(dir, "link.pdf")));
    expect(error.message).toContain("is a symbolic link");
  });

  it("rejects a dangling symbolic link", async () => {
    symlinkSync(join(dir, "nowhere.pdf"), join(dir, "dangling.pdf"));
    const error = await failure(openLocalFile(join(dir, "dangling.pdf")));
    expect(error.message).toContain("is a symbolic link");
  });

  it("rejects a FIFO without blocking", async () => {
    const fifo = join(dir, "pipe");
    execFileSync("mkfifo", [fifo]);
    const error = await failure(openLocalFile(fifo));
    expect(error.message).toContain("is not a regular file");
  });

  it.skipIf(process.getuid?.() === 0)(
    "rejects an unreadable file",
    async () => {
      const path = write("secret.pdf");
      chmodSync(path, 0o000);
      const error = await failure(openLocalFile(path));
      expect(error.message).toContain("Permission denied");
      chmodSync(path, 0o600);
    },
  );

  it("rejects an empty file", async () => {
    const error = await failure(openLocalFile(write("empty.txt", "")));
    expect(error.message).toContain("is empty (0 bytes)");
  });

  it("enforces the size limit at the exact boundary", async () => {
    const atLimit = await open(write("at-limit.bin", Buffer.alloc(64, 1)), 64);
    expect(atLimit.size).toBe(64);
    const error = await failure(
      openLocalFile(write("over.bin", Buffer.alloc(65, 1)), { maxBytes: 64 }),
    );
    expect(error.message).toContain("larger than the");
  });

  it("uses a 100 MiB default limit: exactly 100 MiB is accepted, one byte more is not", async () => {
    expect(MAX_UPLOAD_BYTES).toBe(104_857_600);
    const over = join(dir, "over.bin");
    writeFileSync(over, "");
    truncateSync(over, MAX_UPLOAD_BYTES + 1); // sparse: no 100 MiB write
    const error = await failure(openLocalFile(over));
    expect(error.message).toContain(
      "100.0 MiB, larger than the 100.0 MiB limit",
    );
    const exact = join(dir, "exact.bin");
    writeFileSync(exact, "");
    truncateSync(exact, MAX_UPLOAD_BYTES);
    const file = await open(exact);
    expect(file.size).toBe(MAX_UPLOAD_BYTES);
  });

  it("escapes control characters in the path it reports", async () => {
    const error = await failure(openLocalFile(join(dir, "bad\u001b[2J.pdf")));
    expect(error.message).not.toContain("\u001b");
    expect(error.message).toContain("bad\\u{1b}[2J.pdf");
  });

  it("closes idempotently", async () => {
    const file = await openLocalFile(write("report.pdf"));
    await file.close();
    await expect(file.close()).resolves.toBeUndefined();
  });
});

describe("assertUnchanged: changes after validation", () => {
  it.each([
    ["content appended", (path: string) => appendFileSync(path, "more")],
    ["content truncated", (path: string) => truncateSync(path, 3)],
    [
      "rewritten in place with the same size",
      (path: string) => writeFileSync(path, "SYNTHETIC CONTENT\n"),
    ],
    [
      "modification time changed",
      (path: string) => utimesSync(path, new Date(0), new Date(0)),
    ],
  ])("detects %s", async (_label, change) => {
    const path = write("report.pdf");
    const file = await open(path);
    change(path);
    const error = await failure(file.assertUnchanged());
    expect(error.message).toContain("was modified after it was checked");
  });

  it("detects a file replaced by rename", async () => {
    const path = write("report.pdf");
    const file = await open(path);
    renameSync(write("other.pdf", "synthetic content\n"), path);
    const error = await failure(file.assertUnchanged());
    expect(error.message).toContain("was replaced after it was checked");
  });

  it("detects a file replaced by a symbolic link", async () => {
    const path = write("report.pdf");
    const file = await open(path);
    unlinkSync(path);
    symlinkSync(write("other.pdf"), path);
    const error = await failure(file.assertUnchanged());
    expect(error.message).toContain("was replaced after it was checked");
  });

  it("detects a deleted file", async () => {
    const path = write("report.pdf");
    const file = await open(path);
    unlinkSync(path);
    const error = await failure(file.assertUnchanged());
    expect(error.message).toContain(
      "was moved or deleted after it was checked",
    );
  });

  it("still streams the originally opened content after a rename-replace", async () => {
    const path = write("report.pdf", "original\n");
    const file = await open(path);
    renameSync(write("other.pdf", "replaced\n"), path);
    const chunks: Buffer[] = [];
    for await (const chunk of file.createReadStream())
      chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("original\n");
  });
});

describe("contentTypeFor", () => {
  it.each([
    ["report.pdf", "application/pdf"],
    ["REPORT.PDF", "application/pdf"],
    [
      "sheet.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
    ["photo.JPG", "image/jpeg"],
    ["notes.txt", "text/plain"],
    ["archive.tar.gz", "application/gzip"],
    ["no-extension", "application/octet-stream"],
    ["unknown.xyz", "application/octet-stream"],
    [".hidden", "application/octet-stream"],
    ["x.constructor", "application/octet-stream"],
  ])("%s is %s", (name, type) => {
    expect(contentTypeFor(name)).toBe(type);
  });
});
