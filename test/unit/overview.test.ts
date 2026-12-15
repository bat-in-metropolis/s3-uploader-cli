import { describe, expect, it, vi } from "vitest";
import {
  compareChecksum,
  encodeKeyPath,
  fetchObjectOverview,
  objectArn,
  objectUrl,
  s3Uri,
  type HeadLike,
} from "../../src/overview.ts";
import { syntheticConfig } from "../fixtures.ts";
import { sdkError } from "../s3-fake.ts";

const SHA = "c3ludGhldGljLXNoYTI1Ni12YWx1ZS1mb3ItdGVzdHM=";

describe("objectUrl", () => {
  const base = `https://${syntheticConfig.bucket}.s3.${syntheticConfig.region}.amazonaws.com`;

  it.each([
    ["report.pdf", "/report.pdf"],
    ["legal/pdf/report.pdf", "/legal/pdf/report.pdf"],
    ["Q1 Reports/a b.pdf", "/Q1%20Reports/a%20b.pdf"],
    ["Résumé.pdf", "/R%C3%A9sum%C3%A9.pdf"],
    ["Résumé.pdf", "/Re%CC%81sume%CC%81.pdf"],
    ["a+b.pdf", "/a%2Bb.pdf"],
    ["100%.pdf", "/100%25.pdf"],
    ["what?.pdf", "/what%3F.pdf"],
    ["#1.pdf", "/%231.pdf"],
    ["a&b=c.pdf", "/a%26b%3Dc.pdf"],
    ["~tilde_-.pdf", "/~tilde_-.pdf"],
    ["it's (final)*!.pdf", "/it%27s%20%28final%29%2A%21.pdf"],
    ["文書/報告.pdf", "/%E6%96%87%E6%9B%B8/%E5%A0%B1%E5%91%8A.pdf"],
  ])("encodes %j", (key, path) => {
    expect(objectUrl(syntheticConfig, key)).toBe(`${base}${path}`);
  });

  it("keeps the / separators and encodes nothing else into them", () => {
    expect(encodeKeyPath("a/b c/d")).toBe("a/b%20c/d");
  });

  it("uses path style for a bucket name with dots", () => {
    expect(
      objectUrl(
        { bucket: "example.document.assets", region: "eu-west-1" },
        "a b.pdf",
      ),
    ).toBe(
      "https://s3.eu-west-1.amazonaws.com/example.document.assets/a%20b.pdf",
    );
  });

  it.each([
    ["cn-north-1", "https://example-bucket.s3.cn-north-1.amazonaws.com.cn/k"],
    [
      "us-gov-west-1",
      "https://example-bucket.s3.us-gov-west-1.amazonaws.com/k",
    ],
    ["us-east-1", "https://example-bucket.s3.us-east-1.amazonaws.com/k"],
  ])("uses the partition's DNS suffix in %s", (region, url) => {
    expect(objectUrl({ bucket: "example-bucket", region }, "k")).toBe(url);
  });

  it("never contains characters that need terminal escaping", () => {
    const url = objectUrl(syntheticConfig, "x\u001b[2J‮.pdf");
    expect(url).toMatch(/^[\x21-\x7e]+$/);
  });
});

describe("s3Uri and objectArn", () => {
  it("are unencoded", () => {
    expect(s3Uri("b", "a b/c.pdf")).toBe("s3://b/a b/c.pdf");
    expect(objectArn(syntheticConfig, "a b/c.pdf")).toBe(
      `arn:aws:s3:::${syntheticConfig.bucket}/a b/c.pdf`,
    );
  });

  it.each([
    ["cn-north-1", "aws-cn"],
    ["us-gov-west-1", "aws-us-gov"],
    ["eu-west-1", "aws"],
  ])("uses the partition for %s", (region, partition) => {
    expect(objectArn({ bucket: "b", region }, "k")).toBe(
      `arn:${partition}:s3:::b/k`,
    );
  });
});

describe("fetchObjectOverview", () => {
  function client(answer: () => unknown) {
    const inputs: Record<string, unknown>[] = [];
    const send = vi.fn(async (command: { input: Record<string, unknown> }) => {
      inputs.push(command.input);
      const result = answer();
      if (result instanceof Error) throw result;
      return result;
    });
    return { client: { send } as unknown as HeadLike, inputs, send };
  }

  const OUTPUT = {
    $metadata: { httpStatusCode: 200 },
    ContentLength: 42,
    ContentType: "application/pdf",
    LastModified: new Date("2026-12-16T12:00:00Z"),
    ETag: '"etag"',
    VersionId: "v1",
    ServerSideEncryption: "aws:kms",
    SSEKMSKeyId: "arn:aws:kms:us-west-2:111111111111:key/synthetic",
    Metadata: { secret: "synthetic" },
    ChecksumSHA256: SHA,
    ChecksumType: "FULL_OBJECT",
  };

  it("names the uploaded version and always sends the bucket owner and checksum mode", async () => {
    const fake = client(() => OUTPUT);
    await fetchObjectOverview(fake.client, syntheticConfig, "a/b.pdf", {
      eTag: '"etag"',
      versionId: "v1",
    });
    expect(fake.inputs).toEqual([
      {
        Bucket: syntheticConfig.bucket,
        ExpectedBucketOwner: syntheticConfig.expectedBucketOwner,
        Key: "a/b.pdf",
        ChecksumMode: "ENABLED",
        VersionId: "v1",
      },
    ]);
  });

  it("requires the uploaded ETag when the bucket returned no version", async () => {
    const fake = client(() => OUTPUT);
    await fetchObjectOverview(fake.client, syntheticConfig, "k", {
      eTag: '"etag"',
    });
    expect(fake.inputs[0]).toMatchObject({ IfMatch: '"etag"' });
    expect(fake.inputs[0]).not.toHaveProperty("VersionId");
  });

  it("returns the displayed fields only, never the KMS key ID or user metadata", async () => {
    const fake = client(() => OUTPUT);
    const result = await fetchObjectOverview(
      fake.client,
      syntheticConfig,
      "k",
      {
        versionId: "v1",
      },
    );
    expect(result).toEqual({
      status: "read",
      stored: {
        size: 42,
        contentType: "application/pdf",
        lastModified: new Date("2026-12-16T12:00:00Z"),
        eTag: '"etag"',
        versionId: "v1",
        storageClass: "STANDARD",
        encryption: "aws:kms",
        sha256: SHA,
        checksumType: "FULL_OBJECT",
      },
    });
    expect(JSON.stringify(result)).not.toContain("kms:us-west-2");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it.each([
    [
      sdkError("Forbidden", 403),
      "access denied (Forbidden, HTTP 403); reading object metadata needs s3:GetObject",
    ],
    [
      sdkError("PreconditionFailed", 412),
      "the object at this key has changed since the upload (PreconditionFailed, HTTP 412)",
    ],
    [
      sdkError("NotFound", 404),
      "the object was not found (NotFound, HTTP 404)",
    ],
    [
      sdkError("InternalError", 500),
      "the request failed (InternalError, HTTP 500)",
    ],
    [
      Object.assign(new Error("x"), { name: "TimeoutError" }),
      "the request failed (TimeoutError)",
    ],
  ])(
    "reports a failure as unavailable without throwing (%#)",
    async (error, reason) => {
      const fake = client(() => error);
      await expect(
        fetchObjectOverview(fake.client, syntheticConfig, "k", {
          eTag: '"etag"',
        }),
      ).resolves.toEqual({ status: "unavailable", reason });
    },
  );

  it("sends no request when the upload returned neither a version ID nor an ETag", async () => {
    const fake = client(() => OUTPUT);
    await expect(
      fetchObjectOverview(fake.client, syntheticConfig, "k", {}),
    ).resolves.toEqual({
      status: "unavailable",
      reason:
        "S3 returned neither a version ID nor an ETag for the upload, so no metadata request was sent that could be tied to it",
    });
    expect(fake.send).not.toHaveBeenCalled();
  });

  it("matches the ETag, not the version, when the version ID is null", async () => {
    const fake = client(() => OUTPUT);
    await fetchObjectOverview(fake.client, syntheticConfig, "k", {
      eTag: '"etag"',
      versionId: "null",
    });
    expect(fake.inputs[0]).toMatchObject({ IfMatch: '"etag"' });
    expect(fake.inputs[0]).not.toHaveProperty("VersionId");
  });

  it("sends no request for a null version ID without an ETag", async () => {
    const fake = client(() => OUTPUT);
    const result = await fetchObjectOverview(
      fake.client,
      syntheticConfig,
      "k",
      {
        versionId: "null",
      },
    );
    expect(result.status).toBe("unavailable");
    expect(fake.send).not.toHaveBeenCalled();
  });

  it("names s3:GetObjectVersion only when a version was requested", async () => {
    const denied = () => sdkError("Unknown", 403);
    const versioned = await fetchObjectOverview(
      client(denied).client,
      syntheticConfig,
      "k",
      { versionId: "v1", eTag: '"etag"' },
    );
    const byETag = await fetchObjectOverview(
      client(denied).client,
      syntheticConfig,
      "k",
      { versionId: "null", eTag: '"etag"' },
    );
    expect(versioned.status === "unavailable" && versioned.reason).toContain(
      "s3:GetObjectVersion",
    );
    expect(byETag.status === "unavailable" && byETag.reason).not.toContain(
      "s3:GetObjectVersion",
    );
  });
});

describe("compareChecksum", () => {
  it.each([
    [{ sha256: SHA, checksumType: "FULL_OBJECT" }, "matches"],
    [{ sha256: SHA }, "matches"],
    [{ sha256: "b3RoZXI=", checksumType: "FULL_OBJECT" }, "differs"],
    [{ sha256: SHA, checksumType: "COMPOSITE" }, "not-reported"],
    [{}, "not-reported"],
  ])("%j is %s", (stored, expected) => {
    expect(compareChecksum(stored, SHA)).toBe(expected);
  });
});

describe("fetchObjectOverview fallback after a denied version request", () => {
  const UPLOADED = { versionId: "v1", eTag: '"etag"' };
  const STORED = {
    $metadata: { httpStatusCode: 200 },
    ContentLength: 42,
    ETag: '"etag"',
    VersionId: "v1",
    ChecksumSHA256: SHA,
    ChecksumType: "FULL_OBJECT",
  };

  function scripted(...answers: unknown[]) {
    const inputs: Record<string, unknown>[] = [];
    const send = vi.fn(async (command: { input: Record<string, unknown> }) => {
      inputs.push(command.input);
      const answer = answers[inputs.length - 1];
      if (answer === undefined) throw new Error("unexpected extra request");
      if (answer instanceof Error) throw answer;
      return answer;
    });
    return { client: { send } as unknown as HeadLike, inputs };
  }

  const BASE = {
    Bucket: syntheticConfig.bucket,
    ExpectedBucketOwner: syntheticConfig.expectedBucketOwner,
    Key: "k",
    ChecksumMode: "ENABLED",
  };

  it.each([
    ["HTTP 403", sdkError("Unknown", 403)],
    [
      "an AccessDenied name",
      Object.assign(new Error("x"), { name: "AccessDenied" }),
    ],
  ])(
    "after %s, sends exactly one If-Match request and uses it when the version matches",
    async (_label, denied) => {
      const fake = scripted(denied, STORED);
      const result = await fetchObjectOverview(
        fake.client,
        syntheticConfig,
        "k",
        UPLOADED,
      );
      expect(fake.inputs).toEqual([
        { ...BASE, VersionId: "v1" },
        { ...BASE, IfMatch: '"etag"' },
      ]);
      expect(result).toMatchObject({
        status: "read",
        stored: { size: 42, versionId: "v1", sha256: SHA },
      });
    },
  );

  it.each([
    ["a different version ID", { ...STORED, VersionId: "v2" }],
    ["no version ID", { ...STORED, VersionId: undefined }],
  ])(
    "discards the fallback metadata when it reports %s",
    async (_label, answer) => {
      const fake = scripted(sdkError("Unknown", 403), answer);
      const result = await fetchObjectOverview(
        fake.client,
        syntheticConfig,
        "k",
        UPLOADED,
      );
      expect(fake.inputs).toHaveLength(2);
      expect(result).toEqual({
        status: "unavailable",
        reason:
          "the request for this version was denied, and the object matched by ETag reports a missing or different version ID, so its metadata was discarded",
      });
    },
  );

  it("sends no fallback without an ETag", async () => {
    const fake = scripted(sdkError("Unknown", 403));
    const result = await fetchObjectOverview(
      fake.client,
      syntheticConfig,
      "k",
      { versionId: "v1" },
    );
    expect(fake.inputs).toEqual([{ ...BASE, VersionId: "v1" }]);
    expect(result).toEqual({
      status: "unavailable",
      reason:
        "access denied (Unknown, HTTP 403); reading object metadata needs s3:GetObject (and, for a specific version, possibly s3:GetObjectVersion)",
    });
  });

  it.each([
    [
      "HTTP 412",
      sdkError("Unknown", 412),
      "the object at this key has changed since the upload (Unknown, HTTP 412)",
    ],
    [
      "access denied",
      sdkError("Unknown", 403),
      "access denied (Unknown, HTTP 403); reading object metadata needs s3:GetObject",
    ],
    [
      "a network error",
      Object.assign(new Error("x"), { name: "TimeoutError" }),
      "the request failed (TimeoutError)",
    ],
  ])(
    "reports a fallback that fails with %s, without a further request",
    async (_label, error, detail) => {
      const fake = scripted(sdkError("Unknown", 403), error);
      const result = await fetchObjectOverview(
        fake.client,
        syntheticConfig,
        "k",
        UPLOADED,
      );
      expect(fake.inputs).toHaveLength(2);
      expect(result).toEqual({
        status: "unavailable",
        reason: `the request for this version was denied (it may need s3:GetObjectVersion), and the request by ETag also failed: ${detail}`,
      });
    },
  );

  it.each([
    ["HTTP 412", sdkError("Unknown", 412)],
    ["HTTP 404", sdkError("NotFound", 404)],
    ["HTTP 500", sdkError("InternalError", 500)],
    [
      "a network error",
      Object.assign(new Error("x"), { name: "TimeoutError" }),
    ],
  ])(
    "sends no fallback after %s on the version request",
    async (_label, error) => {
      const fake = scripted(error);
      const result = await fetchObjectOverview(
        fake.client,
        syntheticConfig,
        "k",
        UPLOADED,
      );
      expect(fake.inputs).toHaveLength(1);
      expect(result.status).toBe("unavailable");
    },
  );

  it("sends no fallback when the ETag request itself was the first request", async () => {
    const fake = scripted(sdkError("Unknown", 403));
    await fetchObjectOverview(fake.client, syntheticConfig, "k", {
      eTag: '"etag"',
    });
    expect(fake.inputs).toEqual([{ ...BASE, IfMatch: '"etag"' }]);
  });
});
