import { describe, expect, it } from "vitest";
import {
  checkPrefix,
  listFolderPage,
  S3Error,
  verifyBucket,
} from "../../src/s3.ts";
import { syntheticConfig } from "../fixtures.ts";
import { bucketWith, fakeS3, sdkError } from "../s3-fake.ts";

const OWNER = syntheticConfig.expectedBucketOwner;

function expectOwnerOnEverything(sent: { input: Record<string, unknown> }[]) {
  expect(sent.length).toBeGreaterThan(0);
  for (const { input } of sent) {
    expect(input["Bucket"]).toBe(syntheticConfig.bucket);
    expect(input["ExpectedBucketOwner"]).toBe(OWNER);
  }
}

describe("verifyBucket", () => {
  it("passes when S3 reports the configured Region", async () => {
    const { client, sent } = fakeS3(bucketWith([]));
    await expect(
      verifyBucket(client, syntheticConfig),
    ).resolves.toBeUndefined();
    expect(sent.map((c) => c.name)).toEqual(["HeadBucket"]);
    expectOwnerOnEverything(sent);
  });

  it("uses the configured owner even when it differs from the caller account", async () => {
    const config = { ...syntheticConfig, expectedBucketOwner: "333333333333" };
    const { client, sent } = fakeS3(bucketWith([]));
    await verifyBucket(client, config);
    expect(sent[0]?.input["ExpectedBucketOwner"]).toBe("333333333333");
  });

  it("stops when a successful response reports another Region", async () => {
    const { client } = fakeS3(() => ({
      $metadata: {},
      BucketRegion: "eu-west-1",
    }));
    await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject({
      kind: "region-mismatch",
      message: expect.stringContaining(
        "is in Region eu-west-1, but the configuration says us-west-2",
      ),
    });
  });

  it("fails closed when S3 does not report a Region", async () => {
    const { client } = fakeS3(() => ({ $metadata: {} }));
    await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject({
      kind: "region-unknown",
    });
  });

  it.each([301, 400, 403])(
    "reads the Region from the error headers of an HTTP %i response",
    async (status) => {
      const { client } = fakeS3(() =>
        sdkError("Unknown", status, { "x-amz-bucket-region": "ap-south-1" }),
      );
      await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject(
        {
          kind: "region-mismatch",
        },
      );
    },
  );

  it("does not print a Region header that is not a Region code", async () => {
    const { client } = fakeS3(() =>
      sdkError("Unknown", 301, { "x-amz-bucket-region": "\u001b[2Jevil" }),
    );
    const error = await verifyBucket(client, syntheticConfig).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ kind: "region-mismatch" });
    expect((error as Error).message).toContain("in a different Region");
    expect((error as Error).message).not.toContain("evil");
  });

  it("reports 403 in the configured Region as owner mismatch or missing access", async () => {
    const { client } = fakeS3(() =>
      sdkError("Unknown", 403, {
        "x-amz-bucket-region": syntheticConfig.region,
      }),
    );
    await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject({
      kind: "bucket-access",
      message: expect.stringContaining("expectedBucketOwner does not own it"),
    });
  });

  it("reports a missing bucket", async () => {
    const { client } = fakeS3(() => sdkError("NotFound", 404));
    await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject({
      kind: "bucket-not-found",
    });
  });

  it("reports network failures without raw details", async () => {
    const { client } = fakeS3(() =>
      Object.assign(new Error("getaddrinfo ENOTFOUND synthetic-detail"), {
        code: "ENOTFOUND",
      }),
    );
    const error = await verifyBucket(client, syntheticConfig).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(S3Error);
    expect(error).toMatchObject({ kind: "network" });
    expect((error as Error).message).not.toContain("synthetic-detail");
  });

  it("reports unexpected errors by name and status only", async () => {
    const { client } = fakeS3(() => sdkError("SlowDown", 503));
    const error = await verifyBucket(client, syntheticConfig).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ kind: "unknown" });
    expect((error as Error).message).toContain("(SlowDown, HTTP 503)");
    expect((error as Error).message).not.toContain(
      "synthetic AWS error detail",
    );
  });
});

describe("listFolderPage", () => {
  const KEYS = [
    "archive.zip",
    "legal/",
    "legal/contract.pdf",
    "legal/pdf/a.pdf",
    "legal/pdf/b.pdf",
    "legal/Q1 Reports/x.pdf",
    "legal/pdf/sub/deep.pdf",
    "marketing/brochure.pdf",
  ];

  it("lists root folders and objects with Delimiter / and the bucket owner", async () => {
    const { client, sent } = fakeS3(bucketWith(KEYS));
    const result = await listFolderPage(client, syntheticConfig, "");
    expect(result).toEqual({
      status: "ok",
      page: {
        folders: ["legal/", "marketing/"],
        objectCount: 1,
        hasMarker: false,
      },
    });
    expect(sent[0]?.input).toMatchObject({ Prefix: "", Delimiter: "/" });
    expect(sent[0]?.input).not.toHaveProperty("ContinuationToken");
    expectOwnerOnEverything(sent);
  });

  it("lists a nested level, separating the folder marker from objects", async () => {
    const { client } = fakeS3(bucketWith(KEYS));
    const result = await listFolderPage(client, syntheticConfig, "legal/");
    expect(result).toEqual({
      status: "ok",
      page: {
        folders: ["legal/Q1 Reports/", "legal/pdf/"],
        objectCount: 1,
        hasMarker: true,
      },
    });
  });

  it("passes the continuation token and returns the next one", async () => {
    const { client, sent } = fakeS3(bucketWith(KEYS, 1));
    const first = await listFolderPage(client, syntheticConfig, "legal/");
    expect(first.status === "ok" && first.page.nextToken).toBe("1");
    await listFolderPage(client, syntheticConfig, "legal/", "1");
    expect(sent[1]?.input["ContinuationToken"]).toBe("1");
    expectOwnerOnEverything(sent);
  });

  it("ignores a continuation token when the page is not truncated", async () => {
    const { client } = fakeS3(() => ({
      $metadata: {},
      IsTruncated: false,
      NextContinuationToken: "stale",
      CommonPrefixes: [],
      Contents: [],
    }));
    const result = await listFolderPage(client, syntheticConfig, "");
    expect(result.status === "ok" && result.page.nextToken).toBeUndefined();
  });

  it("drops prefixes outside the requested level", async () => {
    const { client } = fakeS3(() => ({
      $metadata: {},
      CommonPrefixes: [{ Prefix: "other/" }, { Prefix: "legal/pdf/" }, {}],
    }));
    const result = await listFolderPage(client, syntheticConfig, "legal/");
    expect(result.status === "ok" && result.page.folders).toEqual([
      "legal/pdf/",
    ]);
  });

  it("returns access-denied for 403 instead of failing", async () => {
    const { client } = fakeS3(() => sdkError("AccessDenied", 403));
    await expect(
      listFolderPage(client, syntheticConfig, "private/"),
    ).resolves.toEqual({
      status: "access-denied",
    });
  });

  it.each([
    ["a 403 without an error code", sdkError("Unknown", 403)],
    ["a SignatureDoesNotMatch 403", sdkError("SignatureDoesNotMatch", 403)],
    ["an AccessDenied code with another status", sdkError("AccessDenied", 400)],
  ])(
    "fails closed on %s instead of reporting no permission",
    async (_label, failure) => {
      const { client } = fakeS3(() => failure);
      await expect(
        listFolderPage(client, syntheticConfig, "x/"),
      ).rejects.toMatchObject({
        kind: "unknown",
      });
      await expect(
        checkPrefix(client, syntheticConfig, "x/"),
      ).rejects.toMatchObject({
        kind: "unknown",
      });
    },
  );

  it("stops on a Region redirect", async () => {
    const { client } = fakeS3(() =>
      sdkError("PermanentRedirect", 301, {
        "x-amz-bucket-region": "eu-west-1",
      }),
    );
    await expect(
      listFolderPage(client, syntheticConfig, ""),
    ).rejects.toMatchObject({
      kind: "region-mismatch",
    });
  });

  it("throws on network failures", async () => {
    const { client } = fakeS3(() =>
      Object.assign(new Error("timeout"), { name: "TimeoutError" }),
    );
    await expect(
      listFolderPage(client, syntheticConfig, ""),
    ).rejects.toMatchObject({
      kind: "network",
    });
  });
});

describe("checkPrefix", () => {
  const KEYS = ["legal/pdf/a.pdf", "legal/empty-marker/", "Legal/upper.pdf"];

  it("treats the bucket root as existing without a request", async () => {
    const { client, sent } = fakeS3(bucketWith(KEYS));
    await expect(checkPrefix(client, syntheticConfig, "")).resolves.toBe(
      "exists",
    );
    expect(sent).toEqual([]);
  });

  it.each([
    ["legal/", "exists"],
    ["legal/pdf/", "exists"],
    ["legal/empty-marker/", "exists"],
    ["Legal/", "exists"],
    ["LEGAL/", "empty"],
    ["legal/pd/", "empty"],
    ["new-folder/", "empty"],
  ])("reports %s as %s with a one-key listing", async (prefix, status) => {
    const { client, sent } = fakeS3(bucketWith(KEYS));
    await expect(checkPrefix(client, syntheticConfig, prefix)).resolves.toBe(
      status,
    );
    expect(sent[0]?.input).toMatchObject({
      Prefix: prefix,
      Delimiter: "/",
      MaxKeys: 1,
    });
    expectOwnerOnEverything(sent);
  });

  it("reports access-denied, not empty, when listing is forbidden", async () => {
    const { client } = fakeS3(() => sdkError("AccessDenied", 403));
    await expect(checkPrefix(client, syntheticConfig, "legal/")).resolves.toBe(
      "access-denied",
    );
  });

  it("throws on network failures instead of guessing", async () => {
    const { client } = fakeS3(() =>
      Object.assign(new Error("x"), { code: "ECONNRESET" }),
    );
    await expect(
      checkPrefix(client, syntheticConfig, "legal/"),
    ).rejects.toMatchObject({
      kind: "network",
    });
  });

  it("reports credential failures distinctly", async () => {
    const { client } = fakeS3(() =>
      Object.assign(new Error("Token is expired."), {
        name: "CredentialsProviderError",
      }),
    );
    await expect(
      checkPrefix(client, syntheticConfig, "legal/"),
    ).rejects.toMatchObject({
      kind: "credentials",
    });
  });
});
