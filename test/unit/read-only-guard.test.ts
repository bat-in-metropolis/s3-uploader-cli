/**
 * Phase 4 is read-only. This guard fails if any source file imports an S3
 * operation other than HeadBucket and ListObjectsV2, or mentions a write
 * operation or presigned URLs at all.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "../../src");
const ALLOWED_S3_IMPORTS = new Set([
  "S3Client",
  "HeadBucketCommand",
  "ListObjectsV2Command",
  "HeadBucketCommandOutput",
  "ListObjectsV2CommandOutput",
]);
const WRITE_OPERATIONS =
  /\b(Put|Delete|Copy|Create|Restore|Upload|Abort|Complete|Write)[A-Za-z]*Command\b|\bUpload\b.*from "@aws-sdk\/lib-storage"|@aws-sdk\/s3-request-presigner/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : [],
  );
}

describe("read-only S3 guard", () => {
  const files = sourceFiles(SRC);

  it("finds the source files", () => {
    expect(files.length).toBeGreaterThanOrEqual(6);
  });

  it("imports only HeadBucket and ListObjectsV2 from @aws-sdk/client-s3", () => {
    const imported: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(
        /import\s*\{([^}]*)\}\s*from\s*"@aws-sdk\/client-s3"/g,
      )) {
        for (const name of (match[1] ?? "").split(",")) {
          const clean = name.replace(/\btype\b/, "").trim();
          if (clean !== "") imported.push(clean);
        }
      }
      expect(text).not.toMatch(
        /import\s+\*\s+as\s+\w+\s+from\s+"@aws-sdk\/client-s3"/,
      );
    }
    expect(imported.length).toBeGreaterThan(0);
    for (const name of imported) expect(ALLOWED_S3_IMPORTS).toContain(name);
  });

  it("references no S3 write operation, multipart upload or presigner", () => {
    for (const file of files) {
      expect(readFileSync(file, "utf8")).not.toMatch(WRITE_OPERATIONS);
    }
  });
});
