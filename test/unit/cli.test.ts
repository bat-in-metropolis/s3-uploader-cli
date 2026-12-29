import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import manifest from "../../package.json" with { type: "json" };
import {
  AuthError,
  verifyIdentity,
  type AuthenticatedSession,
  type CredentialProvider,
  type VerifiedIdentity,
  type WriteAuthorization,
} from "../../src/auth.ts";
import {
  handleInterrupts,
  runCli,
  type CliDependencies,
} from "../../src/cli.ts";
import { ConfigError, type AppConfig } from "../../src/config.ts";
import { Separator } from "@inquirer/prompts";
import {
  buildChoices,
  type LevelView,
  type NavigationAction,
} from "../../src/destination.ts";
import {
  LocalFileError,
  openLocalFile,
  resolveLocalPath,
  type LocalFile,
} from "../../src/local-file.ts";
import { InterruptedError } from "../../src/terminal.ts";
import { syntheticConfig } from "../fixtures.ts";
import {
  bucketWith,
  fakeS3,
  readBody,
  sdkError,
  type FakeS3Handler,
} from "../s3-fake.ts";

const IDENTITY: VerifiedIdentity = {
  accountId: syntheticConfig.accountId,
  permissionSet: syntheticConfig.permissionSet,
};
/** Compared by object identity: the provider must flow unchanged from auth to S3. */
const VERIFIED_PROVIDER = (async () => ({
  accessKeyId: "SYNTHETIC-VERIFIED-KEY",
  secretAccessKey: "synthetic-value",
})) as unknown as CredentialProvider;
const SESSION: AuthenticatedSession = {
  identity: IDENTITY,
  credentials: VERIFIED_PROVIDER,
};
/** The fixed snapshot that authorizeWrite verified; the write must use exactly this. */
const PINNED_PROVIDER = (async () => ({
  accessKeyId: "SYNTHETIC-PINNED-KEY",
  secretAccessKey: "synthetic-value",
})) as unknown as CredentialProvider;
const AUTHORIZED: WriteAuthorization = {
  status: "verified",
  identity: IDENTITY,
  credentials: PINNED_PROVIDER,
};

const KEYS = [
  "legal/",
  "legal/pdf/a.pdf",
  "legal/Q1 Reports/x.pdf",
  "marketing/brochure.pdf",
  "readme.txt",
];

const CONTENT = Buffer.from("synthetic document content\n");

/** An in-memory LocalFile; records stream creation, change checks and closes. */
function fakeFile(overrides: Partial<LocalFile> = {}) {
  const calls = { close: 0, streams: 0, assertUnchanged: 0 };
  const file: LocalFile = {
    path: "/home/example/Documents/report.pdf",
    name: "report.pdf",
    size: CONTENT.length,
    contentType: "application/pdf",
    sha256: createHash("sha256").update(CONTENT).digest("base64"),
    createReadStream: () => {
      calls.streams += 1;
      return Readable.from([CONTENT]);
    },
    assertUnchanged: async () => {
      calls.assertUnchanged += 1;
    },
    close: async () => {
      calls.close += 1;
    },
    ...overrides,
  };
  return { file, calls };
}

interface InvokeOptions {
  readonly overrides?: Partial<CliDependencies>;
  readonly s3?: FakeS3Handler;
  readonly interactive?: boolean;
  /** Scripted answers for the folder prompt, in order. */
  readonly actions?: NavigationAction[];
  /** Scripted answers for yes/no questions, in order; unanswered questions get No. */
  readonly answers?: boolean[];
  readonly file?: Partial<LocalFile>;
}

async function invoke(args: string[], options: InvokeOptions = {}) {
  let stdout = "";
  let stderr = "";
  const loadConfig = vi.fn(async () => ({
    path: "/home/example/.config/bb-upload/config.json",
    format: "v1" as const,
    buckets: [syntheticConfig] as const,
  }));
  const authenticate = vi.fn<CliDependencies["authenticate"]>(
    async () => SESSION,
  );
  const authorizeWrite = vi.fn<CliDependencies["authorizeWrite"]>(
    async () => AUTHORIZED,
  );
  const s3 = fakeS3(options.s3 ?? bucketWith(KEYS));
  const createS3Client = vi.fn<CliDependencies["createS3Client"]>(
    () => s3.client,
  );
  const { file, calls: fileCalls } = fakeFile(options.file);
  const openFile = vi.fn<CliDependencies["openFile"]>(async () => file);
  const promptFilePath = vi.fn<CliDependencies["promptFilePath"]>(
    async () => "typed/report.pdf",
  );
  const answers = [...(options.answers ?? [])];
  const questions: string[] = [];
  const confirm = vi.fn<CliDependencies["confirm"]>(async (question) => {
    questions.push(question);
    return answers.shift() ?? false;
  });
  const copyToClipboard = vi.fn<CliDependencies["copyToClipboard"]>(
    async () => ({ status: "copied" }),
  );
  // Never registers a real SIGINT handler in tests.
  const removeInterruptHandler = vi.fn();
  let interrupt: (() => void) | undefined;
  const onInterrupt = vi.fn<CliDependencies["onInterrupt"]>((handler) => {
    interrupt = handler;
    return removeInterruptHandler;
  });
  const views: LevelView[] = [];
  const queue = [...(options.actions ?? [])];
  const chooseFolder = vi.fn(async (_bucket: string, view: LevelView) => {
    views.push(view);
    return queue.shift() ?? ({ type: "cancel" } as const);
  });
  const code = await runCli(args, {
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: (text) => {
      stderr += text;
    },
    openFile,
    promptFilePath,
    loadConfig,
    authenticate,
    authorizeWrite,
    createS3Client,
    isInteractive: () => options.interactive ?? true,
    chooseFolder,
    confirm,
    copyToClipboard,
    onInterrupt,
    ...options.overrides,
  });
  return {
    code,
    stdout,
    stderr,
    loadConfig,
    authenticate,
    authorizeWrite,
    createS3Client,
    chooseFolder,
    views,
    sent: s3.sent,
    destroy: s3.destroy,
    openFile,
    promptFilePath,
    fileCalls,
    confirm,
    questions,
    copyToClipboard,
    onInterrupt,
    removeInterruptHandler,
    interrupt: () => interrupt?.(),
    puts: () => s3.sent.filter((c) => c.name === "PutObject"),
    heads: () => s3.sent.filter((c) => c.name === "HeadObject"),
  };
}

describe("CLI arguments", () => {
  it("prints help without loading configuration or authenticating", async () => {
    const result = await invoke(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: bb-upload");
    expect(result.stderr).toBe("");
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.authenticate).not.toHaveBeenCalled();
  });

  it("prints the package version without loading configuration or authenticating", async () => {
    const result = await invoke(["--version"]);
    expect({
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
    }).toEqual({
      code: 0,
      stdout: manifest.version + "\n",
      stderr: "",
    });
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.authenticate).not.toHaveBeenCalled();
  });

  it.each([["--unknown"], ["first.txt", "second.txt"]])(
    "rejects invalid invocation %j before any configuration or AWS work",
    async (...args) => {
      const result = await invoke(args);
      expect(result.code).toBe(2);
      expect(result.loadConfig).not.toHaveBeenCalled();
      expect(result.authenticate).not.toHaveBeenCalled();
    },
  );
});

describe("CLI workflow", () => {
  it("verifies and prints the identity, and uploads nothing when the upload is declined", async () => {
    const result = await invoke([
      "example document.txt",
      "--dest",
      "legal/pdf",
    ]);
    expect(result.code).toBe(1);
    expect(result.authenticate).toHaveBeenCalledWith(syntheticConfig);
    expect(result.stdout).toContain("Verified AWS identity");
    expect(result.stdout).toContain(
      `${syntheticConfig.accountId} (Example account)`,
    );
    expect(result.stdout).toContain(
      `Permission set: ${syntheticConfig.permissionSet}`,
    );
    expect(result.stdout).toContain(
      `Profile:        ${syntheticConfig.profile}`,
    );
    expect(result.stdout).not.toMatch(/Session|Role|arn:/i);
    expect(result.stderr).toBe("Upload cancelled. No file was uploaded.\n");
  });

  it("prints help that documents --dest", async () => {
    const result = await invoke(["--help"]);
    expect(result.stdout).toContain("--dest <prefix>");
    expect(result.createS3Client).not.toHaveBeenCalled();
  });

  it("describes the conditional upload without claiming objects are never overwritten", async () => {
    const result = await invoke(["--help"]);
    expect(result.stdout.replace(/\s+/g, " ")).toContain(
      "The upload is conditional: S3 refuses it if an object currently exists at the key.",
    );
    expect(result.stdout).not.toMatch(/never overwritten/i);
  });

  it("never prints the STS session name or role suffix from a real verification", async () => {
    const arn = `arn:aws:sts::${syntheticConfig.accountId}:assumed-role/AWSReservedSSO_${syntheticConfig.permissionSet}_0123456789abcdef/person@example.com`;
    const result = await invoke(["file.txt", "--dest", "/"], {
      overrides: {
        authenticate: async (config) => ({
          identity: verifyIdentity({ account: config.accountId, arn }, config),
          credentials: VERIFIED_PROVIDER,
        }),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Verified AWS identity");
    expect(result.stdout + result.stderr).not.toContain("person@example.com");
    expect(result.stdout + result.stderr).not.toContain("0123456789abcdef");
  });

  it("stops on configuration errors before authenticating", async () => {
    const result = await invoke(["file.txt", "--dest", "/"], {
      overrides: {
        loadConfig: () =>
          Promise.reject(new ConfigError("Configuration file not found: /x")),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "bb-upload: Configuration file not found: /x\nNo file was uploaded.\n",
    );
    expect(result.authenticate).not.toHaveBeenCalled();
    expect(result.stdout).toBe("");
  });

  it("reports authentication errors and prints no identity", async () => {
    const result = await invoke(["file.txt", "--dest", "/"], {
      overrides: {
        authenticate: () =>
          Promise.reject(
            new AuthError(
              "identity",
              "The signed-in AWS account does not match.",
            ),
          ),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "bb-upload: The signed-in AWS account does not match.\nNo file was uploaded.\n",
    );
    expect(result.stdout).toBe("");
    // No S3 client is created and no S3 request is sent when authentication fails.
    expect(result.createS3Client).not.toHaveBeenCalled();
    expect(result.sent).toEqual([]);
  });

  it("shows only the name of unexpected errors", async () => {
    const result = await invoke(["file.txt", "--dest", "/"], {
      overrides: {
        authenticate: () =>
          Promise.reject(
            Object.assign(new Error("synthetic-sensitive-payload"), {
              name: "WeirdError",
            }),
          ),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "bb-upload: unexpected error (WeirdError). No file was uploaded.\n",
    );
  });

  it("resolves with exit status 1 when a dependency rejects with a non-Error", async () => {
    const result = await invoke(["file.txt", "--dest", "/"], {
      overrides: {
        loadConfig: () => Promise.reject("not an error object"),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "bb-upload: unexpected error (Error). No file was uploaded.\n",
    );
  });
});

describe("CLI S3 verification and --dest", () => {
  it("builds the S3 client with the exact provider that passed verification", async () => {
    const result = await invoke(["file.txt", "--dest", "legal/"]);
    expect(result.createS3Client).toHaveBeenCalledOnce();
    expect(result.createS3Client.mock.calls[0]?.[0]).toBe(syntheticConfig);
    expect(result.createS3Client.mock.calls[0]?.[1]).toBe(VERIFIED_PROVIDER);
    expect(result.destroy).toHaveBeenCalledOnce();
  });

  it("verifies the bucket before checking the destination, with the owner on every request", async () => {
    const result = await invoke(["file.txt", "--dest", "legal/pdf"]);
    expect(result.sent.map((c) => c.name)).toEqual([
      "HeadBucket",
      "ListObjectsV2",
    ]);
    for (const { input } of result.sent) {
      expect(input["ExpectedBucketOwner"]).toBe(
        syntheticConfig.expectedBucketOwner,
      );
    }
    expect(result.sent[1]?.input).toMatchObject({
      Prefix: "legal/pdf/",
      MaxKeys: 1,
    });
    expect(result.stdout).toContain("Verified bucket");
    expect(result.stdout).toContain(
      `s3://${syntheticConfig.bucket}/legal/pdf/`,
    );
    expect(result.stdout).toMatch(/Status: +existing folder/);
  });

  it.each([
    ["new-folder/", "new or empty folder"],
    ["/", "existing folder"],
  ])("reports --dest %s as %s", async (dest, status) => {
    const result = await invoke(["file.txt", "--dest", dest]);
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(new RegExp(`Status: +${status}`));
  });

  it("reports an unlistable --dest as unverified, not missing", async () => {
    const result = await invoke(["file.txt", "--dest", "private/"], {
      s3: ({ name }) =>
        name === "HeadBucket"
          ? { $metadata: {}, BucketRegion: syntheticConfig.region }
          : sdkError("AccessDenied", 403),
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(
      "unverified (listing this prefix is not permitted)",
    );
    expect(result.stdout).not.toContain("new or empty");
  });

  it("stops on a network failure while checking --dest", async () => {
    const result = await invoke(["file.txt", "--dest", "legal/"], {
      s3: ({ name }) =>
        name === "HeadBucket"
          ? { $metadata: {}, BucketRegion: syntheticConfig.region }
          : Object.assign(new Error("x"), { code: "ECONNRESET" }),
    });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Destination");
    expect(result.stderr).toContain(
      "Could not reach Amazon S3 while checking the destination",
    );
  });

  it("stops on a bucket Region mismatch before any listing", async () => {
    const result = await invoke(["file.txt", "--dest", "legal/"], {
      s3: () => ({ $metadata: {}, BucketRegion: "eu-west-1" }),
    });
    expect(result.code).toBe(1);
    expect(result.sent.map((c) => c.name)).toEqual(["HeadBucket"]);
    expect(result.stdout).not.toContain("Verified bucket");
    expect(result.stderr).toContain("is in Region eu-west-1");
    expect(result.destroy).toHaveBeenCalledOnce();
  });

  it("stops when the bucket owner check is refused", async () => {
    const result = await invoke(["file.txt"], {
      s3: () =>
        sdkError("Unknown", 403, {
          "x-amz-bucket-region": syntheticConfig.region,
        }),
    });
    expect(result.code).toBe(1);
    expect(result.chooseFolder).not.toHaveBeenCalled();
    expect(result.stderr).toContain("expectedBucketOwner does not own it");
  });

  it.each([
    ["", 'the destination is empty (use "/" for the bucket root)'],
    ["/legal/", 'the destination must not start with "/"'],
    ["legal/../x/", 'a "." or ".." folder name'],
    ["legal/\u001b[31mx/", "control or formatting characters"],
  ])("rejects --dest %j before configuration or AWS", async (dest, reason) => {
    const result = await invoke(["file.txt", "--dest", dest]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(reason);
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.authenticate).not.toHaveBeenCalled();
    expect(result.createS3Client).not.toHaveBeenCalled();
  });

  it("requires --dest when there is no terminal, before any AWS work", async () => {
    const result = await invoke(["file.txt"], { interactive: false });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Use --dest <prefix>");
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.authenticate).not.toHaveBeenCalled();
  });
});

describe("CLI interactive navigation", () => {
  it("opens a folder, goes back, opens another and uses it", async () => {
    const result = await invoke(["file.txt"], {
      actions: [
        { type: "open", prefix: "legal/" },
        { type: "back" },
        { type: "open", prefix: "marketing/" },
        { type: "select" },
      ],
    });
    expect(result.code).toBe(1);
    expect(result.views.map((v) => v.prefix)).toEqual([
      "",
      "legal/",
      "",
      "marketing/",
    ]);
    expect(result.views[0]?.folders).toEqual(["legal/", "marketing/"]);
    expect(result.views[1]?.folders).toEqual([
      "legal/Q1 Reports/",
      "legal/pdf/",
    ]);
    expect(result.chooseFolder.mock.calls[0]?.[0]).toBe(syntheticConfig.bucket);
    expect(result.stdout).toContain(
      `s3://${syntheticConfig.bucket}/marketing/`,
    );
    expect(result.stdout).toMatch(/Status: +existing folder/);
    expect(result.stderr).toBe("Upload cancelled. No file was uploaded.\n");
    for (const command of result.sent) {
      expect(["HeadBucket", "ListObjectsV2"]).toContain(command.name);
      expect(command.input["ExpectedBucketOwner"]).toBe(
        syntheticConfig.expectedBucketOwner,
      );
    }
  });

  it("can choose the bucket root", async () => {
    const result = await invoke(["file.txt"], {
      actions: [{ type: "select" }],
    });
    expect(result.stdout).toContain(`  s3://${syntheticConfig.bucket}/\n`);
  });

  it("reports cancellation and prints no destination", async () => {
    const result = await invoke(["file.txt"], {
      actions: [{ type: "open", prefix: "legal/" }, { type: "cancel" }],
    });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Destination");
    expect(result.stderr).toBe(
      "Destination selection cancelled. No file was uploaded.\n",
    );
    expect(result.destroy).toHaveBeenCalledOnce();
  });

  it("stops when listing fails with a network error", async () => {
    const result = await invoke(["file.txt"], {
      s3: ({ name }) =>
        name === "HeadBucket"
          ? { $metadata: {}, BucketRegion: syntheticConfig.region }
          : Object.assign(new Error("x"), { name: "TimeoutError" }),
    });
    expect(result.code).toBe(1);
    expect(result.chooseFolder).not.toHaveBeenCalled();
    expect(result.stderr).toContain(
      "Could not reach Amazon S3 while listing folders",
    );
  });

  it("browses a folder with unsafe characters using the raw prefix, but will not upload into it", async () => {
    const unsafe = "legal/\u001b[2Jhidden/";
    const result = await invoke(["file.txt"], {
      s3: bucketWith([`${unsafe}doc.pdf`]),
      actions: [
        { type: "open", prefix: "legal/" },
        { type: "open", prefix: unsafe },
        { type: "select" },
      ],
      answers: [true, true],
    });
    expect(result.views[2]?.prefix).toBe(unsafe);
    expect(result.views[2]?.unusableReason).toContain(
      "control or formatting characters",
    );
    expect(result.sent.at(-1)?.input["Prefix"]).toBe(unsafe);
    // Selecting it is ignored; the next scripted answer is cancel.
    expect(result.views).toHaveLength(4);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Destination selection cancelled");
    expect(result.confirm).not.toHaveBeenCalled();
    expect(result.puts()).toEqual([]);
    expect(result.stdout).not.toContain("\u001b");
    // What the folder prompt renders for the parent and the unsafe folder:
    // the name is escaped for display and the disabled reason is shown.
    const rendered = result.views
      .slice(1, 3)
      .flatMap((view) => buildChoices(syntheticConfig.bucket, view))
      .flatMap((choice) =>
        choice instanceof Separator
          ? [choice.separator]
          : [choice.name, choice.disabled ?? ""],
      )
      .join("\n");
    expect(rendered).toContain("legal/\\u{1b}[2Jhidden/");
    expect(rendered).toContain("(cannot upload here:");
    expect(rendered).not.toContain("\u001b");
  });
});

describe("bucket owner and Region checks cannot be bypassed", () => {
  const REGION_HEADER = { "x-amz-bucket-region": syntheticConfig.region };
  const FAILURES: [string, () => unknown, string][] = [
    [
      "wrong owner (403, configured Region)",
      () => sdkError("Unknown", 403, REGION_HEADER),
      "expectedBucketOwner does not own it",
    ],
    [
      "wrong owner (403, no Region header)",
      () => sdkError("Unknown", 403),
      "expectedBucketOwner does not own it",
    ],
    [
      "wrong Region (200 names another Region)",
      () => ({ $metadata: {}, BucketRegion: "eu-west-1" }),
      "is in Region eu-west-1, but the configuration says us-west-2",
    ],
    [
      "wrong Region (301 redirect)",
      () => sdkError("Unknown", 301, { "x-amz-bucket-region": "eu-west-1" }),
      "is in Region eu-west-1",
    ],
    [
      "wrong Region (400)",
      () => sdkError("Unknown", 400, { "x-amz-bucket-region": "eu-west-1" }),
      "is in Region eu-west-1",
    ],
    [
      "wrong Region and wrong owner together (403, other Region)",
      () => sdkError("Unknown", 403, { "x-amz-bucket-region": "eu-west-1" }),
      "is in Region eu-west-1",
    ],
    [
      "Region not reported",
      () => ({ $metadata: {} }),
      "did not report the bucket Region",
    ],
    [
      "bucket not found (404)",
      () => sdkError("NotFound", 404),
      "does not exist",
    ],
  ];
  const MODES: [string, string[]][] = [
    ["interactive", []],
    ["--dest folder", ["--dest", "legal/"]],
    ["--dest bucket root", ["--dest", "/"]],
  ];

  for (const [mode, extra] of MODES) {
    it.each(FAILURES)(
      `${mode}: %s stops before any listing or prompt`,
      async (_label, failure, message) => {
        // ListObjectsV2 would succeed, so any listing at all would be visible here.
        const listing = bucketWith(KEYS);
        const result = await invoke(["file.txt", ...extra], {
          s3: (command) =>
            command.name === "HeadBucket" ? failure() : listing(command),
          actions: [{ type: "select" }],
        });
        expect(result.code).toBe(1);
        expect(result.sent.map((c) => c.name)).toEqual(["HeadBucket"]);
        expect(result.sent[0]?.input["ExpectedBucketOwner"]).toBe(
          syntheticConfig.expectedBucketOwner,
        );
        expect(result.chooseFolder).not.toHaveBeenCalled();
        expect(result.stdout).toContain("Verified AWS identity");
        expect(result.stdout).not.toContain("Verified bucket");
        expect(result.stdout).not.toContain("Destination");
        expect(result.stderr).toContain(message);
        expect(result.stderr).not.toContain("Upload cancelled");
        expect(result.confirm).not.toHaveBeenCalled();
        expect(result.puts()).toEqual([]);
        expect(result.destroy).toHaveBeenCalledOnce();
      },
    );
  }

  it("stops navigation if a later listing reports another Region", async () => {
    const result = await invoke(["file.txt"], {
      s3: ({ name, input }) =>
        name === "HeadBucket"
          ? { $metadata: {}, BucketRegion: syntheticConfig.region }
          : input["Prefix"] === ""
            ? { $metadata: {}, CommonPrefixes: [{ Prefix: "legal/" }] }
            : sdkError("PermanentRedirect", 301, {
                "x-amz-bucket-region": "eu-west-1",
              }),
      actions: [{ type: "open", prefix: "legal/" }, { type: "select" }],
    });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Destination");
    expect(result.stderr).toContain("is in Region eu-west-1");
  });

  it("sends only HeadBucket and ListObjectsV2, each with the bucket owner, in every mode", async () => {
    const runs = await Promise.all([
      invoke(["file.txt"], {
        actions: [
          { type: "open", prefix: "legal/" },
          { type: "more" },
          { type: "back" },
          { type: "select" },
        ],
      }),
      invoke(["file.txt", "--dest", "legal/pdf/"]),
      invoke(["file.txt", "--dest", "/"]),
    ]);
    for (const run of runs) {
      expect(run.sent.length).toBeGreaterThan(0);
      for (const { name, input } of run.sent) {
        expect(["HeadBucket", "ListObjectsV2"]).toContain(name);
        expect(input["ExpectedBucketOwner"]).toBe(
          syntheticConfig.expectedBucketOwner,
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 5: confirmation and upload

/** bucketWith(KEYS), but the n-th HeadBucket (1-based) and PutObject can be replaced. */
function bucketScript(
  options: {
    keys?: string[];
    headBucket?: Record<number, () => unknown>;
    put?: () => unknown;
    log?: string[];
  } = {},
): FakeS3Handler {
  const base = bucketWith(options.keys ?? KEYS);
  let heads = 0;
  return async (command) => {
    options.log?.push(command.name);
    if (command.name === "HeadBucket") {
      heads += 1;
      const override = options.headBucket?.[heads];
      if (override) return override();
    }
    if (command.name === "PutObject" && options.put) {
      await readBody(command.input);
      return options.put();
    }
    return base(command);
  };
}

const RENEWED_PROVIDER = (async () => ({
  accessKeyId: "SYNTHETIC-RENEWED-KEY",
  secretAccessKey: "synthetic-value",
})) as unknown as CredentialProvider;

describe("upload confirmation and write", () => {
  it("uploads after one confirmation to an existing folder, with the exact conditional request", async () => {
    const log: string[] = [];
    const result = await invoke(["report.pdf", "--dest", "legal/pdf"], {
      answers: [true],
      s3: bucketScript({ log }),
      file: {
        assertUnchanged: async () => {
          log.push("assertUnchanged");
        },
      },
    });
    expect(result.code).toBe(0);
    expect(result.questions).toEqual([
      `Upload to s3://${syntheticConfig.bucket}/legal/pdf/report.pdf? S3 refuses the upload if an object currently exists at this key. Public access unknown: this object may be readable by others (not verified by bb-upload).`,
    ]);
    // Read checks, confirmation, then identity and bucket again, the file
    // check, one write, and the read-only overview.
    expect(log).toEqual([
      "HeadBucket",
      "ListObjectsV2",
      "HeadBucket",
      "assertUnchanged",
      "PutObject",
      "HeadObject",
    ]);
    expect(result.authenticate).toHaveBeenCalledOnce();
    expect(result.authorizeWrite).toHaveBeenCalledOnce();
    expect(result.authorizeWrite.mock.calls[0]?.[1]).toBe(VERIFIED_PROVIDER);
    expect(result.createS3Client).toHaveBeenCalledTimes(2);
    expect(result.createS3Client.mock.calls[0]?.[1]).toBe(VERIFIED_PROVIDER);
    // The write is signed only with the snapshot that STS just verified.
    expect(result.createS3Client.mock.calls[1]?.[1]).toBe(PINNED_PROVIDER);
    expect(result.createS3Client.mock.calls[1]?.[2]).toEqual({
      maxAttempts: 1,
    });

    const [put] = result.puts();
    expect(Object.keys(put?.input ?? {}).sort()).toEqual([
      "Body",
      "Bucket",
      "ChecksumSHA256",
      "ContentLength",
      "ContentType",
      "ExpectedBucketOwner",
      "IfNoneMatch",
      "Key",
    ]);
    expect(put?.input).toMatchObject({
      Bucket: syntheticConfig.bucket,
      Key: "legal/pdf/report.pdf",
      ExpectedBucketOwner: syntheticConfig.expectedBucketOwner,
      IfNoneMatch: "*",
      ContentLength: CONTENT.length,
      ContentType: "application/pdf",
      ChecksumSHA256: createHash("sha256").update(CONTENT).digest("base64"),
    });
    expect(result.stdout).toContain("Uploaded\n\nObject overview\n");
    expect(result.stdout).toContain('  ETag:           "synthetic-etag"\n');
    // assertUnchanged is replaced above to log its position, so only close and streams are counted here.
    expect(result.fileCalls.close).toBe(1);
    expect(result.fileCalls.streams).toBe(1);
    expect(result.destroy).toHaveBeenCalledTimes(2);
  });

  it("shows the complete summary before asking", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/pdf/"]);
    const summary = result.stdout.slice(
      result.stdout.indexOf("Upload summary"),
    );
    for (const line of [
      `Account:        ${syntheticConfig.accountId} (Example account)`,
      `Permission set: ${syntheticConfig.permissionSet}`,
      `Bucket:         s3://${syntheticConfig.bucket} (owner ${syntheticConfig.expectedBucketOwner})`,
      `Region:         ${syntheticConfig.region}`,
      "Local file:     /home/example/Documents/report.pdf",
      `Size:           ${CONTENT.length} bytes (${CONTENT.length} B)`,
      "Content type:   application/pdf",
      `Destination:    s3://${syntheticConfig.bucket}/legal/pdf/`,
      "Status:         existing folder",
      "Object key:     legal/pdf/report.pdf",
      `Object:         s3://${syntheticConfig.bucket}/legal/pdf/report.pdf`,
    ]) {
      expect(summary).toContain(line);
    }
    expect(result.confirm).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "a new or empty folder",
      ["--dest", "new-folder/"],
      bucketScript(),
      "Uploading will create this folder",
    ],
    [
      "an unverified folder",
      ["--dest", "private/"],
      bucketScript({}),
      "could not list",
    ],
  ])(
    "asks an extra question for %s and uploads only after both answers",
    async (_label, extra, s3, phrase) => {
      const handler: FakeS3Handler =
        extra[1] === "private/"
          ? async (command) =>
              command.name === "ListObjectsV2"
                ? sdkError("AccessDenied", 403)
                : s3(command)
          : s3;
      const result = await invoke(["report.pdf", ...extra], {
        answers: [true, true],
        s3: handler,
      });
      expect(result.code).toBe(0);
      expect(result.questions).toHaveLength(2);
      expect(result.questions[0]).toContain(phrase);
      expect(result.questions[1]).toContain(
        "S3 refuses the upload if an object currently exists at this key. Public access unknown: this object may be readable by others (not verified by bb-upload).",
      );
      expect(result.puts()).toHaveLength(1);
      expect(result.puts()[0]?.input["Key"]).toBe(`${extra[1]}report.pdf`);
    },
  );

  it.each([
    [
      "the extra question for a new folder",
      ["--dest", "new-folder/"],
      [false],
      1,
    ],
    [
      "the upload question for a new folder",
      ["--dest", "new-folder/"],
      [true, false],
      2,
    ],
    [
      "the upload question for an existing folder",
      ["--dest", "legal/"],
      [false],
      1,
    ],
    [
      "an unanswered question (Ctrl+C counts as No)",
      ["--dest", "legal/"],
      [],
      1,
    ],
  ])("cancels when %s is declined", async (_label, extra, answers, asked) => {
    const result = await invoke(["report.pdf", ...extra], { answers });
    expect(result.code).toBe(1);
    expect(result.confirm).toHaveBeenCalledTimes(asked);
    expect(result.stderr).toBe("Upload cancelled. No file was uploaded.\n");
    expect(result.puts()).toEqual([]);
    expect(result.authenticate).toHaveBeenCalledOnce();
    expect(result.fileCalls.close).toBe(1);
  });

  it("uploads to a folder chosen interactively", async () => {
    const result = await invoke(["report.pdf"], {
      actions: [{ type: "open", prefix: "legal/" }, { type: "select" }],
      answers: [true],
    });
    expect(result.code).toBe(0);
    expect(result.puts()[0]?.input["Key"]).toBe("legal/report.pdf");
  });

  it("disables folders whose object key would be too long", async () => {
    const deep = `legal/${"é".repeat(505)}/`; // 6 + 1010 + 1 = 1017 bytes
    const result = await invoke(["report.pdf"], {
      s3: bucketWith([`${deep}x.pdf`]),
      actions: [
        { type: "open", prefix: "legal/" },
        { type: "open", prefix: deep },
        { type: "select" },
      ],
    });
    expect(result.views[2]?.unusableReason).toContain(
      "more than the S3 limit of 1024",
    );
    expect(result.views[1]?.unusableReason).toBeUndefined();
    expect(result.puts()).toEqual([]);
    expect(result.confirm).not.toHaveBeenCalled();
  });
});

describe("dry run", () => {
  it("runs every check, prints the summary and never asks or writes", async () => {
    const result = await invoke([
      "report.pdf",
      "--dest",
      "legal/",
      "--dry-run",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Upload summary");
    expect(result.stdout).toContain(
      "Dry run: the read-only checks passed (local file, configuration, identity, bucket owner and Region, destination).\n" +
        "PutObject permission was not tested, so a real upload can still be refused. Nothing was uploaded and no upload request was sent.\n",
    );
    expect(result.sent.map((c) => c.name)).toEqual([
      "HeadBucket",
      "ListObjectsV2",
    ]);
    expect(result.confirm).not.toHaveBeenCalled();
    expect(result.authenticate).toHaveBeenCalledOnce();
    expect(result.createS3Client).toHaveBeenCalledOnce();
    expect(result.fileCalls).toEqual({
      close: 1,
      streams: 0,
      assertUnchanged: 0,
    });
  });

  it("works without a terminal when --dest is given", async () => {
    const result = await invoke(
      ["report.pdf", "--dest", "new-folder/", "--dry-run"],
      {
        interactive: false,
      },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/Status: +new or empty folder/);
    expect(result.puts()).toEqual([]);
  });

  it("supports interactive navigation", async () => {
    const result = await invoke(["report.pdf", "--dry-run"], {
      actions: [{ type: "open", prefix: "marketing/" }, { type: "select" }],
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Object key:     marketing/report.pdf");
    expect(result.puts()).toEqual([]);
  });

  it("still fails on a bucket problem", async () => {
    const result = await invoke(["report.pdf", "--dest", "/", "--dry-run"], {
      s3: () => sdkError("Unknown", 403),
    });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Dry run");
  });
});

describe("checks before any AWS work", () => {
  it("refuses to run without a terminal unless it is a dry run", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      interactive: false,
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "no terminal is available to confirm the upload",
    );
    expect(result.openFile).not.toHaveBeenCalled();
    expect(result.loadConfig).not.toHaveBeenCalled();
  });

  it("reports a local file problem before configuration or AWS", async () => {
    const result = await invoke(["missing.pdf", "--dest", "legal/"], {
      overrides: {
        openFile: () =>
          Promise.reject(
            new LocalFileError("File not found: /home/example/missing.pdf"),
          ),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "bb-upload: File not found: /home/example/missing.pdf\nNo file was uploaded.\n",
    );
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.authenticate).not.toHaveBeenCalled();
    expect(result.createS3Client).not.toHaveBeenCalled();
  });

  it.each([
    [" report.pdf", "starts or ends with whitespace"],
    ["re\u0007port.pdf", "control or formatting characters"],
  ])("rejects the file name %j before configuration", async (name, reason) => {
    const result = await invoke(["x", "--dest", "legal/"], { file: { name } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).not.toContain("\u0007");
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.fileCalls.close).toBe(1);
  });

  it("rejects a --dest whose object key would exceed 1,024 bytes, before configuration", async () => {
    const prefix = `${"a".repeat(1014)}/`; // 1015 + "report.pdf" (10) = 1025
    const result = await invoke(["report.pdf", "--dest", prefix]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "would be 1025 bytes of UTF-8, more than the S3 limit of 1024",
    );
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.fileCalls.close).toBe(1);
  });

  it("accepts an object key of exactly 1,024 bytes", async () => {
    const prefix = `${"a".repeat(1013)}/`;
    const result = await invoke(["report.pdf", "--dest", prefix, "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Object key:     ${prefix}report.pdf`);
  });
});

describe("re-verification before the write", () => {
  it("stops without writing when the identity re-check fails", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: {
        authorizeWrite: () =>
          Promise.reject(
            new AuthError(
              "identity",
              "The signed-in role does not belong to the configured permission set. bb-upload stopped.",
            ),
          ),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("permission set");
    expect(result.stderr).toContain("No file was uploaded.");
    expect(result.puts()).toEqual([]);
    expect(result.createS3Client).toHaveBeenCalledOnce();
    expect(result.fileCalls.close).toBe(1);
  });

  it("stops without writing when the credentials are about to expire", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: {
        authorizeWrite: () =>
          Promise.reject(
            new AuthError(
              "session",
              "The AWS credentials for profile example-sso expire in less than 5 minutes, which is too soon to start an upload. Run bb-upload again.",
            ),
          ),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("expire in less than 5 minutes");
    expect(result.confirm).toHaveBeenCalledOnce();
    expect(result.puts()).toEqual([]);
  });

  it("asks again after the session is renewed, then writes with the newly verified snapshot", async () => {
    const authorizeWrite = vi
      .fn<CliDependencies["authorizeWrite"]>()
      .mockResolvedValueOnce({
        status: "renewed",
        session: { identity: IDENTITY, credentials: RENEWED_PROVIDER },
      })
      .mockResolvedValueOnce(AUTHORIZED);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true, true],
      overrides: { authorizeWrite },
    });
    expect(result.code).toBe(0);
    expect(result.confirm).toHaveBeenCalledTimes(2);
    expect(result.stdout).toContain(
      "The AWS session was renewed after you confirmed",
    );
    expect(result.stdout.split("Upload summary")).toHaveLength(3);
    // The second authorization starts from the renewed provider.
    expect(authorizeWrite.mock.calls[0]?.[1]).toBe(VERIFIED_PROVIDER);
    expect(authorizeWrite.mock.calls[1]?.[1]).toBe(RENEWED_PROVIDER);
    expect(result.createS3Client.mock.calls[1]?.[1]).toBe(PINNED_PROVIDER);
    expect(result.createS3Client.mock.calls[1]?.[2]).toEqual({
      maxAttempts: 1,
    });
    expect(result.puts()).toHaveLength(1);
  });

  it("does not write when the confirmation after renewal is declined", async () => {
    const authorizeWrite = vi
      .fn<CliDependencies["authorizeWrite"]>()
      .mockResolvedValue({
        status: "renewed",
        session: { identity: IDENTITY, credentials: RENEWED_PROVIDER },
      });
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true, false],
      overrides: { authorizeWrite },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("Upload cancelled. No file was uploaded.\n");
    expect(authorizeWrite).toHaveBeenCalledOnce();
    expect(result.createS3Client).toHaveBeenCalledOnce();
    expect(result.puts()).toEqual([]);
  });

  it.each([
    [
      "the bucket owner no longer matches",
      () => sdkError("Unknown", 403),
      "expectedBucketOwner does not own it",
    ],
    [
      "the bucket Region no longer matches",
      () => ({ $metadata: {}, BucketRegion: "eu-west-1" }),
      "is in Region eu-west-1",
    ],
    [
      "the bucket Region is not reported",
      () => ({ $metadata: {} }),
      "did not report the bucket Region",
    ],
  ])("stops without writing when %s", async (_label, second, message) => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: bucketScript({ headBucket: { 2: second } }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.puts()).toEqual([]);
    expect(result.fileCalls.assertUnchanged).toBe(0);
    expect(result.destroy).toHaveBeenCalledTimes(2);
    expect(result.fileCalls.close).toBe(1);
  });

  it("stops without writing when the file changed after confirmation", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      file: {
        assertUnchanged: () =>
          Promise.reject(
            new LocalFileError(
              "/home/example/Documents/report.pdf was modified after it was checked.",
            ),
          ),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("was modified after it was checked");
    expect(result.stderr).toContain("No file was uploaded.");
    expect(result.puts()).toEqual([]);
    expect(result.fileCalls.streams).toBe(0);
  });
});

describe("upload outcomes", () => {
  it.each([
    [
      "an existing object (412)",
      { put: () => sdkError("PreconditionFailed", 412) },
      1,
      "An object already exists at this key. Nothing was overwritten or uploaded.",
    ],
    [
      "a concurrent conditional write (409)",
      { put: () => sdkError("ConditionalRequestConflict", 409) },
      1,
      "Another write to this key was in progress",
    ],
    [
      "access denied (403)",
      { put: () => sdkError("AccessDenied", 403) },
      1,
      "S3 denied the upload",
    ],
    [
      "a server error (500)",
      { put: () => sdkError("InternalError", 500) },
      3,
      "The upload outcome is unknown",
    ],
    [
      "a connection reset",
      {
        put: () =>
          Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      },
      3,
      "no response from Amazon S3",
    ],
  ])("reports %s", async (_label, script, code, message) => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: bucketScript(script),
    });
    expect(result.code).toBe(code);
    expect(result.stderr).toContain(message);
    expect(result.stdout).not.toContain("Uploaded");
    expect(result.puts()).toHaveLength(1);
    expect(result.fileCalls.close).toBe(1);
    expect(result.destroy).toHaveBeenCalledTimes(2);
  });

  it("is rejected by S3 when the key already exists, without any existence check", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/pdf/"], {
      answers: [true],
      s3: bucketWith([...KEYS, "legal/pdf/report.pdf"]),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists");
    expect(result.sent.map((c) => c.name)).toEqual([
      "HeadBucket",
      "ListObjectsV2",
      "HeadBucket",
      "PutObject",
    ]);
  });
});

describe("no PutObject unless every prerequisite passes", () => {
  const cases: [string, string[], InvokeOptions][] = [
    [
      "configuration fails",
      ["--dest", "legal/"],
      {
        answers: [true],
        overrides: { loadConfig: () => Promise.reject(new ConfigError("bad")) },
      },
    ],
    [
      "authentication fails",
      ["--dest", "legal/"],
      {
        answers: [true],
        overrides: {
          authenticate: () =>
            Promise.reject(new AuthError("session", "expired")),
        },
      },
    ],
    [
      "the first bucket check fails",
      ["--dest", "legal/"],
      {
        answers: [true],
        s3: bucketScript({ headBucket: { 1: () => sdkError("Unknown", 403) } }),
      },
    ],
    [
      "the destination check fails",
      ["--dest", "legal/"],
      {
        answers: [true],
        s3: async (c) =>
          c.name === "ListObjectsV2"
            ? Object.assign(new Error("x"), { code: "ECONNRESET" })
            : bucketWith(KEYS)(c),
      },
    ],
    [
      "navigation is cancelled",
      [],
      { answers: [true], actions: [{ type: "cancel" }] },
    ],
    ["the user declines", ["--dest", "legal/"], { answers: [false] }],
    ["it is a dry run", ["--dest", "legal/", "--dry-run"], { answers: [true] }],
    [
      "the identity re-check fails",
      ["--dest", "legal/"],
      {
        answers: [true],
        overrides: {
          authorizeWrite: () =>
            Promise.reject(new AuthError("network", "offline")),
        },
      },
    ],
    [
      "the second bucket check fails",
      ["--dest", "legal/"],
      {
        answers: [true],
        s3: bucketScript({ headBucket: { 2: () => sdkError("Unknown", 403) } }),
      },
    ],
    [
      "the file changed",
      ["--dest", "legal/"],
      {
        answers: [true],
        file: {
          assertUnchanged: () => Promise.reject(new LocalFileError("changed")),
        },
      },
    ],
  ];
  it.each(cases)("%s", async (_label, extra, options) => {
    const result = await invoke(["report.pdf", ...extra], options);
    expect(result.puts()).toEqual([]);
    expect(result.fileCalls.streams).toBe(0);
    expect(result.fileCalls.close).toBe(1);
    expect(result.stdout).not.toContain("Uploaded");
  });
});

describe("cleanup never changes the reported result", () => {
  it("keeps a successful upload when closing the file fails", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      file: { close: () => Promise.reject(new Error("EIO")) },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Uploaded\n");
    expect(result.stderr).toBe(
      "bb-upload: warning: could not release the local file (Error). This does not change the result above.\n",
    );
    expect(result.stderr).not.toContain("No file was uploaded");
  });

  it("keeps a successful upload when destroying the S3 clients fails", async () => {
    const s3 = fakeS3(bucketWith(KEYS));
    const failing = {
      send: s3.client.send,
      destroy: () => {
        throw Object.assign(new Error("x"), { name: "DestroyError" });
      },
    } as unknown as typeof s3.client;
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: { createS3Client: () => failing },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Uploaded\n");
    expect(result.stderr).toBe(
      "bb-upload: warning: could not release the S3 read client (DestroyError), the S3 write client (DestroyError). This does not change the result above.\n",
    );
    expect(result.fileCalls.close).toBe(1);
  });

  it("reports a stream cleanup problem after the upload without changing it", async () => {
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      // Answers PutObject without reading the body, so only uploadObject
      // calls destroy on the stream.
      s3: (command) =>
        command.name === "PutObject"
          ? { $metadata: { httpStatusCode: 200 }, ETag: '"synthetic-etag"' }
          : base(command),
      file: {
        createReadStream: () => {
          const stream = Readable.from([CONTENT]);
          stream.destroy = () => {
            throw Object.assign(new Error("x"), { name: "StreamError" });
          };
          return stream;
        },
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Uploaded\n");
    // The handler above does not store the object, so the overview is unavailable too.
    expect(result.stderr).toBe(
      "bb-upload: warning: could not read the object overview: the object was not found (NotFound, HTTP 404). The upload itself succeeded.\n" +
        "bb-upload: warning: could not release the upload stream (StreamError). This does not change the result above.\n",
    );
  });

  it("keeps the exit status of a rejected upload when cleanup fails", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/pdf/"], {
      answers: [true],
      s3: bucketWith([...KEYS, "legal/pdf/report.pdf"]),
      file: { close: () => Promise.reject(new Error("EIO")) },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("An object already exists at this key.");
    expect(result.stderr).toContain("could not release the local file");
  });

  it("keeps a cancelled run cancelled when cleanup fails", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [false],
      file: { close: () => Promise.reject(new Error("EIO")) },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "Upload cancelled. No file was uploaded.\n" +
        "bb-upload: warning: could not release the local file (Error). This does not change the result above.\n",
    );
  });

  it("keeps the upload result when reporting it fails", async () => {
    let stderr = "";
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: {
        writeOut: (text) => {
          if (text.startsWith("Uploaded")) throw new Error("EPIPE");
        },
        writeErr: (text) => {
          stderr += text;
        },
      },
    });
    expect(result.code).toBe(0);
    expect(stderr).toBe(
      "bb-upload: The upload succeeded, but reporting the result failed (Error).\n",
    );
    expect(result.fileCalls.close).toBe(1);
  });
});

describe("reporting failures after a definite outcome", () => {
  it.each([
    [
      "a rejection",
      () => sdkError("PreconditionFailed", 412),
      1,
      "S3 refused the upload and nothing was stored, but reporting the result failed (Error).",
    ],
    [
      "an uncertain outcome",
      () => sdkError("InternalError", 500),
      3,
      "The upload outcome is unknown (verify whether the object was stored before retrying), but reporting the result failed (Error).",
    ],
  ])(
    "keeps %s when its report cannot be written",
    async (_label, put, code, message) => {
      const lines: string[] = [];
      let writes = 0;
      const result = await invoke(["report.pdf", "--dest", "legal/"], {
        answers: [true],
        s3: bucketScript({ put }),
        overrides: {
          // The outcome report is the run's first stderr write; it fails.
          writeErr: (text) => {
            writes += 1;
            if (writes === 1) throw new Error("EPIPE");
            lines.push(text);
          },
        },
      });
      expect(result.code).toBe(code);
      expect(lines).toEqual([`bb-upload: ${message}\n`]);
    },
  );
});

describe("uncertain upload outcome", () => {
  it("tells the operator to verify the exact object before any retry", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: bucketScript({ put: () => sdkError("InternalError", 500) }),
    });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Do not retry yet");
    expect(result.stderr).toContain(
      "check whether this exact object key exists and, if it does, whether it holds this file",
    );
    expect(result.stderr).toContain(
      `  Object:  s3://${syntheticConfig.bucket}/legal/report.pdf\n`,
    );
    expect(result.stderr).toContain(`  Size:    ${CONTENT.length} bytes\n`);
    expect(result.stderr).toContain(
      `  SHA-256: ${createHash("sha256").update(CONTENT).digest("base64")} (base64)\n`,
    );
    expect(result.stderr).not.toMatch(/safe to (re-?run|retry)|again is safe/i);
    expect(result.puts()).toHaveLength(1);
  });

  it("exits 3 and releases everything when the local file cannot be read", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      // bucketScript reads the body before answering, so the read error
      // surfaces during the request.
      s3: bucketScript({
        put: () => ({ $metadata: { httpStatusCode: 200 } }),
      }),
      file: {
        createReadStream: () =>
          new Readable({
            read() {
              this.destroy(Object.assign(new Error("x"), { code: "EIO" }));
            },
          }),
      },
    });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("local file could not be read");
    expect(result.stderr).toContain(
      `  Object:  s3://${syntheticConfig.bucket}/legal/report.pdf\n`,
    );
    expect(result.puts()).toHaveLength(1);
    expect(result.heads()).toHaveLength(0);
    expect(result.copyToClipboard).not.toHaveBeenCalled();
    expect(result.fileCalls.close).toBe(1);
    expect(result.destroy).toHaveBeenCalled();
    expect(result.removeInterruptHandler).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Phase 6: object overview, Object URL and clipboard

describe("object overview after a confirmed upload", () => {
  const KEY = "legal/report.pdf";
  const URL = `https://${syntheticConfig.bucket}.s3.${syntheticConfig.region}.amazonaws.com/legal/report.pdf`;

  it("shows the overview, checks the stored SHA-256 and copies the Object URL", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
    });
    expect(result.code).toBe(0);
    const overview = result.stdout.slice(result.stdout.indexOf("Uploaded"));
    expect(overview).toBe(
      [
        "Uploaded",
        "",
        "Object overview",
        `  Key:            ${KEY}`,
        `  S3 URI:         s3://${syntheticConfig.bucket}/${KEY}`,
        `  Object URL:     ${URL}`,
        `  ARN:            arn:aws:s3:::${syntheticConfig.bucket}/${KEY}`,
        `  Region:         ${syntheticConfig.region}`,
        '  ETag:           "synthetic-etag"',
        "",
        "Stored object (HeadObject)",
        `  Size:           ${CONTENT.length} bytes (${CONTENT.length} B)`,
        "  Type:           application/pdf",
        "  Last modified:  2026-12-16T12:00:00.000Z",
        "  Storage class:  STANDARD",
        "  Encryption:     AES256",
        "  SHA-256:        matches the local file",
        "",
        "bb-upload changes no access setting and has not checked who can read this object.",
        "Object URL copied to the clipboard.",
        "",
      ].join("\n"),
    );
    expect(result.stderr).toBe("");
    expect(result.copyToClipboard).toHaveBeenCalledOnce();
    expect(result.copyToClipboard).toHaveBeenCalledWith(URL);
    expect(result.heads().map((c) => c.input)).toEqual([
      {
        Bucket: syntheticConfig.bucket,
        ExpectedBucketOwner: syntheticConfig.expectedBucketOwner,
        Key: KEY,
        ChecksumMode: "ENABLED",
        IfMatch: '"synthetic-etag"',
      },
    ]);
  });

  it("reports the upload before the overview request is sent", async () => {
    const base = bucketWith(KEYS);
    let stdoutAtHead: string | undefined;
    const out: string[] = [];
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: { writeOut: (text: string) => void out.push(text) },
      s3: (command) => {
        if (command.name === "HeadObject") stdoutAtHead = out.join("");
        return base(command);
      },
    });
    expect(result.code).toBe(0);
    expect(stdoutAtHead).toContain("Uploaded\n\nObject overview\n");
    expect(stdoutAtHead).toContain(`  Object URL:     ${URL}\n`);
    expect(stdoutAtHead).not.toContain("Stored object");
  });

  it("falls back to If-Match once when the version request is denied", async () => {
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: async (command) => {
        if (command.name === "PutObject") {
          await readBody(command.input);
          return {
            $metadata: { httpStatusCode: 200 },
            ETag: '"e"',
            VersionId: "synthetic-version",
          };
        }
        if (command.name === "HeadObject") {
          if (command.input["VersionId"] !== undefined) {
            return sdkError("Unknown", 403);
          }
          return {
            $metadata: { httpStatusCode: 200 },
            ContentLength: CONTENT.length,
            ETag: '"e"',
            VersionId: "synthetic-version",
            ChecksumSHA256: createHash("sha256")
              .update(CONTENT)
              .digest("base64"),
            ChecksumType: "FULL_OBJECT",
          };
        }
        return base(command);
      },
    });
    expect(result.code).toBe(0);
    expect(
      result.heads().map((c) => c.input["VersionId"] ?? c.input["IfMatch"]),
    ).toEqual(["synthetic-version", '"e"']);
    expect(result.stdout).toContain(
      "  SHA-256:        matches the local file\n",
    );
    expect(result.stderr).toBe("");
  });

  it("names a possible version permission when a versioned overview is denied", async () => {
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: async (command) => {
        if (command.name === "PutObject") {
          await readBody(command.input);
          return { $metadata: { httpStatusCode: 200 }, VersionId: "v" };
        }
        if (command.name === "HeadObject") return sdkError("Unknown", 403);
        return base(command);
      },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(
      "needs s3:GetObject (and, for a specific version, possibly s3:GetObjectVersion)",
    );
  });

  it("keeps a successful upload when S3 returned no version ID or ETag", async () => {
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: async (command) => {
        if (command.name === "PutObject") {
          await readBody(command.input);
          return { $metadata: { httpStatusCode: 200 } };
        }
        return base(command);
      },
    });
    expect(result.code).toBe(0);
    expect(result.heads()).toEqual([]);
    expect(result.stdout).toContain("Uploaded\n");
    expect(result.stdout).not.toContain("Stored object");
    expect(result.stderr).toBe(
      "bb-upload: warning: could not read the object overview: S3 returned neither a version ID nor an ETag for the upload, so no metadata request was sent that could be tied to it. The upload itself succeeded.\n",
    );
    expect(result.copyToClipboard).toHaveBeenCalledWith(URL);
  });

  it("names the uploaded version when the PUT returned one", async () => {
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: async (command) => {
        if (command.name === "PutObject") {
          await readBody(command.input);
          return {
            $metadata: { httpStatusCode: 200 },
            ETag: '"e"',
            VersionId: "synthetic-version",
          };
        }
        if (command.name === "HeadObject") {
          return {
            $metadata: { httpStatusCode: 200 },
            VersionId: command.input["VersionId"],
          };
        }
        return base(command);
      },
    });
    expect(result.code).toBe(0);
    expect(result.heads()[0]?.input).toMatchObject({
      VersionId: "synthetic-version",
    });
    expect(result.heads()[0]?.input).not.toHaveProperty("IfMatch");
    expect(result.stdout).toContain("  Version ID:     synthetic-version\n");
    expect(result.stdout).toContain("  SHA-256:        not reported by S3\n");
  });

  it("reads the overview with the read client, not the pinned write client", async () => {
    const reader = fakeS3(bucketWith(KEYS));
    const writer = fakeS3(bucketWith(KEYS));
    const clients = [reader.client, writer.client];
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: { createS3Client: () => clients.shift() ?? writer.client },
    });
    expect(result.code).toBe(0);
    expect(writer.sent.map((c) => c.name)).toEqual(["HeadBucket", "PutObject"]);
    expect(reader.sent.map((c) => c.name)).toEqual([
      "HeadBucket",
      "ListObjectsV2",
      "HeadObject",
    ]);
  });

  it("keeps the upload successful when the overview cannot be read", async () => {
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: (command) =>
        command.name === "HeadObject"
          ? sdkError("Unknown", 403)
          : base(command),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`  Object URL:     ${URL}\n`);
    expect(result.stdout).toContain('  ETag:           "synthetic-etag"\n');
    expect(result.stdout).not.toContain("Last modified");
    expect(result.stderr).toBe(
      "bb-upload: warning: could not read the object overview: access denied (Unknown, HTTP 403); reading object metadata needs s3:GetObject. The upload itself succeeded.\n",
    );
    expect(result.copyToClipboard).toHaveBeenCalledWith(URL);
  });

  it("warns when the stored SHA-256 differs from the local file", async () => {
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: async (command) => {
        const answer = await base(command);
        return command.name === "HeadObject"
          ? { ...(answer as object), ChecksumSHA256: "b3RoZXI=" }
          : answer;
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "  SHA-256:        DOES NOT MATCH the local file\n",
    );
    expect(result.stderr).toContain(
      "the SHA-256 that S3 reports for this object does not match the local file",
    );
  });

  it("does not copy with --no-copy", async () => {
    const result = await invoke(
      ["report.pdf", "--dest", "legal/", "--no-copy"],
      {
        answers: [true],
      },
    );
    expect(result.code).toBe(0);
    expect(result.copyToClipboard).not.toHaveBeenCalled();
    expect(result.stdout).not.toContain("clipboard");
    expect(result.heads()).toHaveLength(1);
  });

  it.each([
    [
      { status: "unsupported" } as const,
      "Object URL not copied: clipboard copying is supported on macOS only.\n",
    ],
    [
      { status: "unavailable" } as const,
      "Object URL not copied: pbcopy was not found.\n",
    ],
    [
      { status: "failed", detail: "timed out" } as const,
      "Object URL not copied: pbcopy failed (timed out).\n",
    ],
  ])(
    "reports a clipboard result of %j without changing the exit status",
    async (copied, note) => {
      const result = await invoke(["report.pdf", "--dest", "legal/"], {
        answers: [true],
        overrides: { copyToClipboard: async () => copied },
      });
      expect(result.code).toBe(0);
      expect(result.stdout.endsWith(note)).toBe(true);
    },
  );

  it("shows the Object URL in the summary, including for a dry run", async () => {
    const result = await invoke([
      "report.pdf",
      "--dest",
      "legal/",
      "--dry-run",
    ]);
    expect(result.stdout).toContain(`  Object URL:     ${URL}\n`);
  });

  const notUploaded: [string, string[], InvokeOptions, number][] = [
    ["a dry run", ["--dest", "legal/", "--dry-run"], {}, 0],
    ["a declined confirmation", ["--dest", "legal/"], { answers: [false] }, 1],
    [
      "a rejected upload (412)",
      ["--dest", "legal/pdf/"],
      { answers: [true], s3: bucketWith([...KEYS, "legal/pdf/report.pdf"]) },
      1,
    ],
    [
      "an uncertain upload (500)",
      ["--dest", "legal/"],
      {
        answers: [true],
        s3: bucketScript({ put: () => sdkError("InternalError", 500) }),
      },
      3,
    ],
    [
      "a failed write authorization",
      ["--dest", "legal/"],
      {
        answers: [true],
        overrides: {
          authorizeWrite: () =>
            Promise.reject(new AuthError("network", "offline")),
        },
      },
      1,
    ],
    ["cancelled navigation", [], { actions: [{ type: "cancel" }] }, 1],
  ];
  it.each(notUploaded)(
    "neither reads the overview nor copies after %s",
    async (_label, extra, options, code) => {
      const result = await invoke(["report.pdf", ...extra], options);
      expect(result.code).toBe(code);
      expect(result.heads()).toEqual([]);
      expect(result.copyToClipboard).not.toHaveBeenCalled();
      expect(result.stdout).not.toContain("Object overview");
    },
  );
});

// ---------------------------------------------------------------------------
// Phase 7: Ctrl+C

describe("Ctrl+C", () => {
  function interruptible() {
    let handler: (() => void) | undefined;
    const remove = vi.fn();
    const onInterrupt = vi.fn<CliDependencies["onInterrupt"]>((h) => {
      handler = h;
      return remove;
    });
    return { onInterrupt, remove, press: () => handler?.() };
  }

  function untilAborted(signal: AbortSignal | undefined): Promise<never> {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      );
    });
  }

  const interruptedAt: [string, string[], InvokeOptions][] = [
    [
      "the upload question",
      ["--dest", "legal/"],
      {
        overrides: {
          confirm: () => Promise.reject(new InterruptedError()),
        },
      },
    ],
    [
      "the folder prompt",
      [],
      {
        overrides: {
          chooseFolder: () => Promise.reject(new InterruptedError()),
        },
      },
    ],
    [
      "SSO sign-in",
      ["--dest", "legal/"],
      {
        overrides: {
          authenticate: () =>
            Promise.reject(
              new InterruptedError("SSO sign-in was cancelled with Ctrl+C."),
            ),
        },
      },
    ],
  ];
  it.each(interruptedAt)(
    "at %s exits 130 and uploads nothing",
    async (_label, extra, options) => {
      const result = await invoke(["report.pdf", ...extra], options);
      expect(result.code).toBe(130);
      expect(result.stderr).toMatch(
        /^bb-upload: .*Ctrl\+C\. No file was uploaded\.\n$/,
      );
      expect(result.puts()).toEqual([]);
      expect(result.onInterrupt).not.toHaveBeenCalled();
    },
  );

  it("keeps exit 1 for an explicit No", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [false],
    });
    expect(result.code).toBe(1);
    expect(result.onInterrupt).not.toHaveBeenCalled();
  });

  it("guards only the upload and its follow-up, and removes the handler", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
    });
    expect(result.code).toBe(0);
    expect(result.onInterrupt).toHaveBeenCalledOnce();
    expect(result.removeInterruptHandler).toHaveBeenCalledOnce();
  });

  it("does not stop an in-flight upload on the first press, and reports its result", async () => {
    const guard = interruptible();
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: { onInterrupt: guard.onInterrupt },
      s3: (command) => {
        if (command.name === "PutObject") guard.press();
        return base(command);
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Uploaded\n");
    expect(result.stderr).toBe(
      "bb-upload: the upload request is in progress. Waiting for Amazon S3's answer so the result can be reported. Press Ctrl+C again to stop waiting; the outcome will then be unknown.\n",
    );
    expect(guard.remove).toHaveBeenCalledOnce();
  });

  it("aborts on the second press and reports an uncertain outcome with exit 3", async () => {
    const guard = interruptible();
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: { onInterrupt: guard.onInterrupt },
      s3: (command) => {
        if (command.name !== "PutObject") return bucketWith(KEYS)(command);
        const pending = untilAborted(command.abortSignal);
        guard.press();
        guard.press();
        return pending;
      },
    });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain(
      "bb-upload: stopping the upload request. Its outcome will be reported as unknown.\n",
    );
    expect(result.stderr).toContain(
      "bb-upload: The upload outcome is unknown: no response from Amazon S3 (AbortError).",
    );
    expect(result.stderr).toContain("Do not retry yet");
    expect(result.stderr).toContain(
      `  Object:  s3://${syntheticConfig.bucket}/legal/report.pdf\n`,
    );
    expect(result.stderr).toContain(
      `  SHA-256: ${createHash("sha256").update(CONTENT).digest("base64")} (base64)\n`,
    );
    expect(result.heads()).toEqual([]);
    expect(result.copyToClipboard).not.toHaveBeenCalled();
    expect(result.fileCalls.close).toBe(1);
    expect(guard.remove).toHaveBeenCalledOnce();
  });

  it("after a confirmed upload, skips the read-only follow-up and keeps exit 0", async () => {
    const guard = interruptible();
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: { onInterrupt: guard.onInterrupt },
      s3: (command) => {
        if (command.name !== "HeadObject") return base(command);
        const pending = untilAborted(command.abortSignal);
        guard.press();
        return pending;
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Uploaded\n");
    expect(result.stderr).toContain(
      "bb-upload: interrupted after the upload finished. Skipping the remaining read-only steps; the result stands.\n",
    );
    expect(result.heads()).toHaveLength(1);
    expect(result.copyToClipboard).not.toHaveBeenCalled();
  });
});

describe("text returned by S3 after an upload", () => {
  it("is escaped before it reaches the terminal", async () => {
    const ESC = "\u001b[2J‮";
    const base = bucketWith(KEYS);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      s3: async (command) => {
        if (command.name === "PutObject") {
          await readBody(command.input);
          return {
            $metadata: { httpStatusCode: 200 },
            ETag: `"e${ESC}"`,
            VersionId: `v${ESC}`,
          };
        }
        if (command.name === "HeadObject") {
          return {
            $metadata: { httpStatusCode: 200 },
            ContentType: `text/plain${ESC}`,
            StorageClass: `STANDARD${ESC}`,
            ServerSideEncryption: `AES256${ESC}`,
            VersionId: `v${ESC}`,
          };
        }
        return base(command);
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("\u001b");
    expect(result.stdout).not.toContain("‮");
    expect(result.stdout).toContain(
      '  ETag:           "e\\u{1b}[2J\\u{202e}"\n',
    );
    expect(result.stdout).toContain(
      "  Type:           text/plain\\u{1b}[2J\\u{202e}\n",
    );
    expect(result.stdout).toContain(
      "  Storage class:  STANDARD\\u{1b}[2J\\u{202e}\n",
    );
    expect(result.stdout).toContain(
      "  Encryption:     AES256\\u{1b}[2J\\u{202e}\n",
    );
  });
});

describe("handleInterrupts (real process)", () => {
  it("handles SIGINT instead of exiting, until removed", () => {
    const before = process.listenerCount("SIGINT");
    const handler = vi.fn();
    const remove = handleInterrupts(handler);
    try {
      expect(process.listenerCount("SIGINT")).toBe(before + 1);
      process.emit("SIGINT");
      process.emit("SIGINT");
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      remove();
    }
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("large file opt-in", () => {
  it.each([
    [["report.pdf"], false],
    [["report.pdf", "--allow-large-file"], true],
  ])("passes the choice to file validation (%j)", async (args, allow) => {
    const result = await invoke([...args, "--dest", "legal/", "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.openFile).toHaveBeenCalledExactlyOnceWith("report.pdf", {
      allowLargeFile: allow,
    });
  });

  it.each([
    [104_857_601, []],
    [209_715_201, []],
    [209_715_201, ["--allow-large-file"]],
  ])(
    "rejects %i bytes before configuration or AWS work (%j)",
    async (size, flags) => {
      const dir = mkdtempSync(join(tmpdir(), "bb-upload-size-"));
      const path = join(dir, "big.bin");
      writeFileSync(path, "");
      truncateSync(path, size);
      try {
        const result = await invoke(
          [path, "--dest", "legal/", ...(flags as string[])],
          { overrides: { openFile: openLocalFile } },
        );
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("No file was uploaded.");
        expect(result.loadConfig).not.toHaveBeenCalled();
        expect(result.authenticate).not.toHaveBeenCalled();
        expect(result.sent).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("says that it is uploading before the silent transfer", async () => {
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
    });
    expect(result.stdout).toMatch(
      /Uploading \d+ bytes[^\n]*\.\.\.\nUploaded\n/,
    );
  });
});

describe("file path prompt", () => {
  const DRY = ["--dest", "legal/", "--dry-run"];

  it("asks only when no file argument is given, and uses the answer as is", async () => {
    const asked = await invoke(DRY);
    expect(asked.code).toBe(0);
    expect(asked.stdout).toContain("Option + Command + C");
    expect(asked.promptFilePath).toHaveBeenCalledOnce();
    expect(asked.openFile).toHaveBeenCalledExactlyOnceWith("typed/report.pdf", {
      allowLargeFile: false,
    });

    const given = await invoke(["report.pdf", ...DRY]);
    expect(given.promptFilePath).not.toHaveBeenCalled();
    expect(given.stdout).not.toContain("Option + Command + C");
  });

  it.each([[[] as string[]], [["--dest", "legal/", "--dry-run"]]])(
    "exits 2 without a terminal, before the file or configuration (%j)",
    async (args) => {
      const result = await invoke(args, { interactive: false });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("no file was given");
      expect(result.promptFilePath).not.toHaveBeenCalled();
      expect(result.openFile).not.toHaveBeenCalled();
      expect(result.loadConfig).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["an empty answer", DRY],
    ["an empty argument", ["", ...DRY]],
  ])("stops with exit 1 for %s, without re-asking", async (_name, args) => {
    const promptFilePath = vi.fn(async () => "");
    const result = await invoke(args, {
      overrides: {
        promptFilePath,
        openFile: (path, options) =>
          openLocalFile(resolveLocalPath(path, "/work", "/home/x"), options),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("The file path is empty.");
    expect(promptFilePath).toHaveBeenCalledTimes(args === DRY ? 1 : 0);
    expect(result.loadConfig).not.toHaveBeenCalled();
  });

  it("exits 130 on Ctrl+C at the prompt, before any configuration or AWS work", async () => {
    const result = await invoke(DRY, {
      overrides: {
        promptFilePath: () => Promise.reject(new InterruptedError()),
      },
    });
    expect(result.code).toBe(130);
    expect(result.stderr).toContain("No file was uploaded.");
    expect(result.loadConfig).not.toHaveBeenCalled();
  });
});

describe("bucket selection", () => {
  const FIRST: AppConfig = { ...syntheticConfig, publicAccess: "public" };
  const SECOND: AppConfig = {
    ...syntheticConfig,
    profile: "example-site",
    bucket: "example.test",
    expectedBucketOwner: "333333333333",
    publicAccess: "private",
  };
  const DRY = ["report.pdf", "--dest", "legal/", "--dry-run"];
  const v2 = () =>
    Promise.resolve({
      path: "/home/example/.config/bb-upload/config.json",
      format: "v2" as const,
      buckets: [FIRST, SECOND] as const,
    });

  function choose(config: AppConfig | undefined) {
    return vi.fn<CliDependencies["chooseBucket"]>(async () => config);
  }

  it("asks, then authenticates and verifies with only the chosen settings", async () => {
    const chooseBucket = choose(SECOND);
    const result = await invoke(["report.pdf", "--dest", "legal/"], {
      answers: [true],
      overrides: { loadConfig: v2, chooseBucket },
    });
    expect(chooseBucket).toHaveBeenCalledExactlyOnceWith([FIRST, SECOND]);
    expect(result.authenticate).toHaveBeenCalledExactlyOnceWith(SECOND);
    expect(result.authorizeWrite.mock.calls[0]?.[0]).toBe(SECOND);
    for (const call of result.createS3Client.mock.calls) {
      expect(call[0]).toBe(SECOND);
    }
    for (const command of result.sent) {
      expect(command.input).toMatchObject({
        Bucket: "example.test",
        ExpectedBucketOwner: "333333333333",
      });
    }
    expect(result.puts()).toHaveLength(1);
    expect(result.puts()[0]?.input).toMatchObject({ IfNoneMatch: "*" });
  });

  it("skips the selector for --bucket", async () => {
    const chooseBucket = choose(undefined);
    const result = await invoke([...DRY, "--bucket", "example.test"], {
      interactive: false,
      overrides: { loadConfig: v2, chooseBucket },
    });
    expect(result.code).toBe(0);
    expect(chooseBucket).not.toHaveBeenCalled();
    expect(result.authenticate).toHaveBeenCalledExactlyOnceWith(SECOND);
    expect(result.stdout).toContain("s3://example.test");
  });

  it.each([
    [
      "an unknown name",
      [...DRY, "--bucket", "nope"],
      true,
      2,
      "unknown bucket",
    ],
    ["an empty name", [...DRY, "--bucket", ""], true, 2, "unknown bucket"],
    ["no terminal and no --bucket", DRY, false, 2, "Use --bucket <name>"],
  ])(
    "stops before any AWS work for %s",
    async (_name, args, interactive, code, message) => {
      const result = await invoke(args, {
        interactive,
        overrides: { loadConfig: v2, chooseBucket: choose(FIRST) },
      });
      expect(result.code).toBe(code);
      expect(result.stderr).toContain(message);
      expect(result.authenticate).not.toHaveBeenCalled();
      expect(result.createS3Client).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["Cancel", () => Promise.resolve(undefined), 1],
    ["Ctrl+C", () => Promise.reject(new InterruptedError()), 130],
  ])("stops before any AWS work on %s", async (_name, chooseBucket, code) => {
    const result = await invoke(DRY, {
      overrides: { loadConfig: v2, chooseBucket },
    });
    expect(result.code).toBe(code);
    expect(result.authenticate).not.toHaveBeenCalled();
  });

  it.each([
    ["public", "Declared public: anyone may be able to read this object"],
    ["private", "Declared not public"],
    ["unknown", "Public access unknown: this object may be readable by others"],
  ] as const)(
    "shows the %s declaration as unverified in the summary and question",
    async (publicAccess, text) => {
      const config: AppConfig = { ...syntheticConfig, publicAccess };
      const result = await invoke(["report.pdf", "--dest", "legal/"], {
        overrides: { chooseBucket: choose(config), loadConfig: v2 },
      });
      const full = `${text} (not verified by bb-upload)`;
      expect(result.stdout).toContain(`  Public access:  ${full}\n`);
      expect(result.questions.at(-1)).toContain(full);
      expect(result.questions).toHaveLength(1);
      expect(result.stdout).not.toMatch(/is private|does not grant access/);
    },
  );
});

describe("help and guide", () => {
  const OPTIONS = [
    "--bucket <name>",
    "--allow-large-file",
    "--dest <prefix>",
    "--dry-run",
    "--no-copy",
    "--guide",
    "--version",
  ];

  it("keeps --help concise and points to the guide", async () => {
    const help = await invoke(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: bb-upload [options] [file]");
    expect(help.stdout).toContain('Run "bb-upload --guide"');
    for (const option of OPTIONS) expect(help.stdout).toContain(option);
    expect(help.stdout).not.toContain("EXIT CODES");
  });

  it.each([[["--guide"]], [["report.pdf", "--guide"]]])(
    "prints the guide for %j without a file, configuration or AWS",
    async (args) => {
      const result = await invoke(args, { interactive: false });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      for (const option of OPTIONS) expect(result.stdout).toContain(option);
      for (const heading of [
        "COPYING A FILE PATH",
        "INTERACTIVE UPLOAD",
        "BUCKETS AND DESTINATIONS",
        "EXAMPLES",
        "FILE SIZE AND LARGE FILES",
        "DRY RUN",
        "SAFETY",
        "EXIT CODES",
        "COMMON ERRORS",
      ]) {
        expect(result.stdout).toContain(heading);
      }
      expect(result.stdout).toContain("104,857,600 bytes");
      expect(result.stdout).toContain("209,715,200 bytes");
      expect(result.openFile).not.toHaveBeenCalled();
      expect(result.promptFilePath).not.toHaveBeenCalled();
      expect(result.loadConfig).not.toHaveBeenCalled();
      expect(result.authenticate).not.toHaveBeenCalled();
    },
  );

  it("still rejects an unknown option given with --guide", async () => {
    const result = await invoke(["--guide", "--nope"]);
    expect(result.code).toBe(2);
  });
});

describe("prompted large upload to a chosen bucket with a renewed session", () => {
  it("keeps the chosen bucket and confirms again", async () => {
    const first: AppConfig = { ...syntheticConfig, publicAccess: "unknown" };
    const second: AppConfig = {
      ...syntheticConfig,
      bucket: "example.test",
      profile: "example-site",
      publicAccess: "public",
    };
    const authorizeWrite = vi
      .fn<CliDependencies["authorizeWrite"]>()
      .mockResolvedValueOnce({
        status: "renewed",
        session: { identity: IDENTITY, credentials: RENEWED_PROVIDER },
      })
      .mockResolvedValueOnce(AUTHORIZED);
    const result = await invoke(["--dest", "legal/", "--allow-large-file"], {
      answers: [true, true],
      overrides: {
        authorizeWrite,
        chooseBucket: async () => second,
        loadConfig: async () => ({
          path: "/home/example/.config/bb-upload/config.json",
          format: "v2",
          buckets: [first, second],
        }),
      },
    });
    expect(result.code).toBe(0);
    expect(result.openFile).toHaveBeenCalledExactlyOnceWith(
      "typed/report.pdf",
      {
        allowLargeFile: true,
      },
    );
    expect(authorizeWrite.mock.calls.map((call) => call[0])).toEqual([
      second,
      second,
    ]);
    expect(result.questions).toHaveLength(2);
    for (const question of result.questions) {
      expect(question).toContain("s3://example.test/legal/report.pdf");
      expect(question).toContain("Declared public");
    }
    expect(result.puts()).toHaveLength(1);
    expect(result.puts()[0]?.input).toMatchObject({ Bucket: "example.test" });
  });
});

describe("escaped paths", () => {
  const DRY = ["--dest", "legal/", "--dry-run"];
  const openFile: CliDependencies["openFile"] = (path, options) =>
    openLocalFile(resolveLocalPath(path, dir, dir), options);
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bb-upload-paste-"));
    writeFileSync(join(dir, "it's a tést.txt"), "x");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("shows the real file and key for a pasted escaped path", async () => {
    const result = await invoke(DRY, {
      overrides: {
        openFile,
        promptFilePath: async () => "it\\'s\\ a\\ tést.txt",
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(join(dir, "it's a tést.txt"));
    expect(result.stdout).toContain("legal/it's a tést.txt");
  });

  it("does not unescape a command-line argument", async () => {
    const result = await invoke(["it\\'s\\ a\\ tést.txt", ...DRY], {
      overrides: { openFile },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("File not found");
    expect(result.loadConfig).not.toHaveBeenCalled();
  });
});
