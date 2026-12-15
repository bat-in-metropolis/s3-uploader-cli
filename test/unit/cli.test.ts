import { describe, expect, it, vi } from "vitest";
import manifest from "../../package.json" with { type: "json" };
import {
  AuthError,
  verifyIdentity,
  type AuthenticatedSession,
  type CredentialProvider,
  type VerifiedIdentity,
} from "../../src/auth.ts";
import { runCli, type CliDependencies } from "../../src/cli.ts";
import { ConfigError } from "../../src/config.ts";
import type { LevelView, NavigationAction } from "../../src/destination.ts";
import { syntheticConfig } from "../fixtures.ts";
import {
  bucketWith,
  fakeS3,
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

const KEYS = [
  "legal/",
  "legal/pdf/a.pdf",
  "legal/Q1 Reports/x.pdf",
  "marketing/brochure.pdf",
  "readme.txt",
];

interface InvokeOptions {
  readonly overrides?: Partial<CliDependencies>;
  readonly s3?: FakeS3Handler;
  readonly interactive?: boolean;
  /** Scripted answers for the folder prompt, in order. */
  readonly actions?: NavigationAction[];
}

async function invoke(args: string[], options: InvokeOptions = {}) {
  let stdout = "";
  let stderr = "";
  const loadConfig = vi.fn(async () => ({
    path: "/home/example/.config/bb-upload/config.json",
    config: syntheticConfig,
  }));
  const authenticate = vi.fn<CliDependencies["authenticate"]>(
    async () => SESSION,
  );
  const s3 = fakeS3(options.s3 ?? bucketWith(KEYS));
  const createS3Client = vi.fn<CliDependencies["createS3Client"]>(
    () => s3.client,
  );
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
    loadConfig,
    authenticate,
    createS3Client,
    isInteractive: () => options.interactive ?? true,
    chooseFolder,
    ...options.overrides,
  });
  return {
    code,
    stdout,
    stderr,
    loadConfig,
    authenticate,
    createS3Client,
    chooseFolder,
    views,
    sent: s3.sent,
    destroy: s3.destroy,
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

  it.each([[], ["--unknown"], ["first.txt", "second.txt"]])(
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
  it("verifies the identity, prints it, and reports that upload is unavailable", async () => {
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
    expect(result.stderr).toBe(
      "Upload support is not available yet. No file was uploaded.\n",
    );
  });

  it("prints help that documents --dest", async () => {
    const result = await invoke(["--help"]);
    expect(result.stdout).toContain("--dest <prefix>");
    expect(result.createS3Client).not.toHaveBeenCalled();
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
    expect(result.stderr).toBe("bb-upload: Configuration file not found: /x\n");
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
      "bb-upload: The signed-in AWS account does not match.\n",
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
    expect(result.stderr).toBe("bb-upload: unexpected error (WeirdError).\n");
  });

  it("resolves with exit status 1 when a dependency rejects with a non-Error", async () => {
    const result = await invoke(["file.txt", "--dest", "/"], {
      overrides: {
        loadConfig: () => Promise.reject("not an error object"),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("bb-upload: unexpected error (Error).\n");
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
    expect(result.stdout).toContain("Status: existing folder");
  });

  it.each([
    ["new-folder/", "new or empty folder"],
    ["/", "existing folder"],
  ])("reports --dest %s as %s", async (dest, status) => {
    const result = await invoke(["file.txt", "--dest", dest]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`Status: ${status}`);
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
      "unverified: listing this prefix is not permitted",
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
    expect(result.stdout).toContain("Status: existing folder");
    expect(result.stderr).toBe(
      "Upload support is not available yet. No file was uploaded.\n",
    );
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

  it("escapes unsafe characters in the printed destination but keeps the raw prefix", async () => {
    const unsafe = "legal/\u001b[2Jhidden/";
    const result = await invoke(["file.txt"], {
      s3: bucketWith([`${unsafe}doc.pdf`]),
      actions: [
        { type: "open", prefix: "legal/" },
        { type: "open", prefix: unsafe },
        { type: "select" },
      ],
    });
    expect(result.views[2]?.prefix).toBe(unsafe);
    expect(result.stdout).not.toContain("\u001b");
    expect(result.stdout).toContain("legal/\\u{1b}[2Jhidden/");
    const last = result.sent.at(-1);
    expect(last?.input["Prefix"]).toBe(unsafe);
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
        expect(result.stderr).not.toContain("Upload support");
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
