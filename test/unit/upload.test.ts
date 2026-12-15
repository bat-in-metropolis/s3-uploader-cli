import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  classifyUploadError,
  putObjectInput,
  uploadObject,
  type PutLike,
  type UploadSource,
} from "../../src/upload.ts";
import { syntheticConfig } from "../fixtures.ts";
import { readBody, sdkError } from "../s3-fake.ts";

const CONTENT = Buffer.from("synthetic upload content");

function source() {
  const streams: Readable[] = [];
  const file: UploadSource = {
    size: CONTENT.length,
    contentType: "text/plain",
    sha256: createHash("sha256").update(CONTENT).digest("base64"),
    createReadStream: () => {
      const stream = Readable.from([CONTENT]);
      streams.push(stream);
      return stream;
    },
  };
  return { file, streams };
}

function client(answer: (input: Record<string, unknown>) => unknown) {
  const inputs: Record<string, unknown>[] = [];
  const send = vi.fn(async (command: { input: Record<string, unknown> }) => {
    inputs.push(command.input);
    const result = await answer(command.input);
    if (result instanceof Error) throw result;
    return result;
  });
  return { client: { send } as unknown as PutLike, inputs, send };
}

describe("putObjectInput", () => {
  it("contains exactly the approved fields and nothing that changes ACLs, encryption or metadata", () => {
    const { file } = source();
    const body = Readable.from([]);
    const input = putObjectInput(syntheticConfig, "a/b.txt", file, body);
    expect(input).toEqual({
      Bucket: syntheticConfig.bucket,
      ExpectedBucketOwner: syntheticConfig.expectedBucketOwner,
      Key: "a/b.txt",
      Body: body,
      ContentLength: CONTENT.length,
      ContentType: "text/plain",
      ChecksumSHA256: file.sha256,
      IfNoneMatch: "*",
    });
  });
});

describe("uploadObject", () => {
  it("sends one PutObject with the file stream and reports success", async () => {
    const { file, streams } = source();
    const fake = client(async (input) => {
      expect((await readBody(input)).equals(CONTENT)).toBe(true);
      return {
        $metadata: { httpStatusCode: 200 },
        ETag: '"etag"',
        VersionId: "v1",
      };
    });
    await expect(
      uploadObject(fake.client, syntheticConfig, "a/b.txt", file),
    ).resolves.toEqual({
      status: "uploaded",
      eTag: '"etag"',
      versionId: "v1",
    });
    expect(fake.send).toHaveBeenCalledOnce();
    expect(streams).toHaveLength(1);
    expect(streams[0]?.destroyed).toBe(true);
  });

  it.each([
    ["412", () => sdkError("PreconditionFailed", 412)],
    ["500", () => sdkError("InternalError", 500)],
    [
      "network",
      () => Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    ],
  ])(
    "never retries and always destroys the stream (%s)",
    async (_label, failure) => {
      const { file, streams } = source();
      const fake = client(() => failure());
      const outcome = await uploadObject(
        fake.client,
        syntheticConfig,
        "k",
        file,
      );
      expect(outcome.status).not.toBe("uploaded");
      expect(fake.send).toHaveBeenCalledOnce();
      expect(streams[0]?.destroyed).toBe(true);
    },
  );

  it("reports a rejection when the stream cannot be created, without sending", async () => {
    const { file } = source();
    const fake = client(() => ({ $metadata: {} }));
    const outcome = await uploadObject(fake.client, syntheticConfig, "k", {
      ...file,
      createReadStream: () => {
        throw new Error("EBADF");
      },
    });
    expect(outcome).toMatchObject({ status: "rejected", reason: "not-sent" });
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe("classifyUploadError", () => {
  it.each([
    [
      "412 PreconditionFailed",
      sdkError("PreconditionFailed", 412),
      "rejected",
      "exists",
    ],
    [
      "409 ConditionalRequestConflict",
      sdkError("ConditionalRequestConflict", 409),
      "rejected",
      "conflict",
    ],
    [
      "400 BadDigest",
      sdkError("BadDigest", 400),
      "rejected",
      "content-changed",
    ],
    [
      "400 InvalidDigest",
      sdkError("InvalidDigest", 400),
      "rejected",
      "content-changed",
    ],
    [
      "400 IncompleteBody",
      sdkError("IncompleteBody", 400),
      "rejected",
      "content-changed",
    ],
    [
      "403 AccessDenied",
      sdkError("AccessDenied", 403),
      "rejected",
      "access-denied",
    ],
    ["404 NoSuchBucket", sdkError("NoSuchBucket", 404), "rejected", "other"],
    [
      "301 with another Region",
      sdkError("PermanentRedirect", 301, {
        "x-amz-bucket-region": "eu-west-1",
      }),
      "rejected",
      "region",
    ],
    [
      "provider error before sending",
      Object.assign(new Error("Token is expired."), {
        name: "CredentialsProviderError",
      }),
      "rejected",
      "not-sent",
    ],
  ])("%s is a definite rejection", (_label, error, status, reason) => {
    expect(classifyUploadError(error, syntheticConfig)).toMatchObject({
      status,
      reason,
    });
  });

  it.each([
    ["500 InternalError", sdkError("InternalError", 500)],
    ["503 SlowDown", sdkError("SlowDown", 503)],
    ["a 200 response that failed to parse", sdkError("Unknown", 200)],
    [
      "a connection reset",
      Object.assign(new Error("x"), { code: "ECONNRESET" }),
    ],
    ["a timeout", Object.assign(new Error("x"), { name: "TimeoutError" })],
    [
      "an aborted request",
      Object.assign(new Error("x"), { name: "AbortError" }),
    ],
    ["an unknown error without a response", new Error("synthetic")],
  ])("%s is uncertain", (_label, error) => {
    const outcome = classifyUploadError(error, syntheticConfig);
    expect(outcome.status).toBe("uncertain");
    expect(outcome.status === "uncertain" && outcome.message).toContain(
      "S3 may or may not have stored the object",
    );
  });

  it("never includes raw AWS messages", () => {
    for (const status of [400, 403, 409, 412, 500]) {
      const outcome = classifyUploadError(
        sdkError("Code", status),
        syntheticConfig,
      );
      expect(JSON.stringify(outcome)).not.toContain(
        "synthetic AWS error detail",
      );
    }
  });
});
