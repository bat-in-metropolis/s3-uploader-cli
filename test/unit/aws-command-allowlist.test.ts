/**
 * Strict AWS command allowlist, approved through Phase 5 and extended in
 * Phase 6 with read-only HeadObject. It fails if source
 * or compiled code uses any AWS SDK command other than these, if a command is
 * used outside the module approved for it, or if the code references
 * multipart uploads, presigned URLs or other write paths.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

/** Command -> the only source module that may use it. */
const ALLOWED_COMMANDS: Record<string, string> = {
  GetCallerIdentityCommand: "auth.ts",
  HeadBucketCommand: "s3.ts",
  ListObjectsV2Command: "s3.ts",
  PutObjectCommand: "upload.ts",
  HeadObjectCommand: "overview.ts",
};

/** Non-command names that may be imported from AWS SDK clients. */
const ALLOWED_OTHER_IMPORTS = new Set([
  "STSClient",
  "S3Client",
  "fromSSO",
  "GetCallerIdentityCommandOutput",
  "HeadBucketCommandOutput",
  "ListObjectsV2CommandOutput",
  "PutObjectCommandInput",
  "PutObjectCommandOutput",
  "HeadObjectCommandOutput",
]);

const FORBIDDEN =
  /@aws-sdk\/lib-storage|@aws-sdk\/s3-request-presigner|getSignedUrl|MultipartUpload|UploadPart|\bACL\s*:|\bGrant[A-Z]\w*\s*:|ServerSideEncryption\s*:|SSEKMS\w*\s*:|StorageClass\s*:|Tagging\s*:|ObjectLock\w*\s*:/;

function files(dir: string, extension: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name), extension)
      : entry.name.endsWith(extension)
        ? [join(dir, entry.name)]
        : [],
  );
}

const SOURCES = files(join(ROOT, "src"), ".ts");
const BUILT = files(join(ROOT, "dist"), ".js");

function commandsIn(text: string): string[] {
  return [...text.matchAll(/\b([A-Z][A-Za-z0-9]*Command)\b/g)].map(
    (m) => m[1] ?? "",
  );
}

describe("AWS command allowlist", () => {
  it("finds the source modules", () => {
    expect(SOURCES.map((f) => basename(f)).sort()).toEqual(
      expect.arrayContaining([
        "auth.ts",
        "cli.ts",
        "s3.ts",
        "upload.ts",
        "overview.ts",
      ]),
    );
  });

  it("uses only approved commands, each only in its approved module", () => {
    const seen = new Set<string>();
    for (const file of SOURCES) {
      for (const command of commandsIn(readFileSync(file, "utf8"))) {
        if (command === "CommanderError") continue; // commander.js, not AWS
        expect(Object.keys(ALLOWED_COMMANDS)).toContain(command);
        expect(`${command} in ${basename(file)}`).toBe(
          `${command} in ${ALLOWED_COMMANDS[command]}`,
        );
        seen.add(command);
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(ALLOWED_COMMANDS).sort());
  });

  it("never allows downloading object content", () => {
    expect(Object.keys(ALLOWED_COMMANDS)).not.toContain("GetObjectCommand");
    for (const file of [...SOURCES, ...BUILT]) {
      expect(readFileSync(file, "utf8"), basename(file)).not.toMatch(
        /GetObject(Command|Attributes)|SelectObjectContent/,
      );
    }
  });

  it("imports nothing else from AWS SDK packages", () => {
    for (const file of SOURCES) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/import\s+\*\s+as\s+\w+\s+from\s+"@aws-sdk\//);
      for (const match of text.matchAll(
        /import\s*\{([^}]*)\}\s*from\s*"(@aws-sdk\/[^"]+)"/g,
      )) {
        expect([
          "@aws-sdk/client-sts",
          "@aws-sdk/client-s3",
          "@aws-sdk/credential-providers",
        ]).toContain(match[2]);
        for (const raw of (match[1] ?? "").split(",")) {
          const name = raw.replace(/\btype\b/, "").trim();
          if (name === "") continue;
          expect(
            Object.hasOwn(ALLOWED_COMMANDS, name) ||
              ALLOWED_OTHER_IMPORTS.has(name),
            `${name} imported in ${basename(file)}`,
          ).toBe(true);
        }
      }
    }
  });

  it("references no multipart upload, presigner, ACL, grant, encryption, storage class, tagging or object lock settings", () => {
    for (const file of [...SOURCES, ...BUILT]) {
      expect(readFileSync(file, "utf8"), basename(file)).not.toMatch(FORBIDDEN);
    }
  });

  it.skipIf(BUILT.length === 0)(
    "uses only approved commands in the compiled output",
    () => {
      for (const file of BUILT) {
        for (const command of commandsIn(readFileSync(file, "utf8"))) {
          if (command === "CommanderError") continue;
          expect(Object.keys(ALLOWED_COMMANDS)).toContain(command);
        }
      }
    },
  );
});
