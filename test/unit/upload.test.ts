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

describe("stream cleanup after the request", () => {
  function throwingSource() {
    const { file } = source();
    return {
      ...file,
      createReadStream: () => {
        const stream = Readable.from([CONTENT]);
        stream.destroy = () => {
          throw Object.assign(new Error("x"), { name: "StreamError" });
        };
        return stream;
      },
    };
  }

  it.each([
    ["uploaded", () => ({ $metadata: { httpStatusCode: 200 }, ETag: '"e"' })],
    ["rejected", () => sdkError("PreconditionFailed", 412)],
    ["uncertain", () => sdkError("InternalError", 500)],
  ])(
    "keeps a %s outcome and reports the cleanup problem separately",
    async (status, answer) => {
      const fake = client(() => answer());
      const outcome = await uploadObject(
        fake.client,
        syntheticConfig,
        "k",
        throwingSource(),
      );
      expect(outcome.status).toBe(status);
      expect(outcome.cleanupProblem).toBe("StreamError");
      expect(fake.send).toHaveBeenCalledOnce();
    },
  );

  it("sets no cleanup problem when the stream is released normally", async () => {
    const fake = client(() => ({ $metadata: { httpStatusCode: 200 } }));
    const outcome = await uploadObject(
      fake.client,
      syntheticConfig,
      "k",
      source().file,
    );
    expect(outcome).toEqual({ status: "uploaded" });
  });
});

describe("local read error during the request", () => {
  /** Delivers part of the content, then fails as a disk or network drive can. */
  function failingSource() {
    const { file, streams } = source();
    return {
      streams,
      file: {
        ...file,
        createReadStream: () => {
          let reads = 0;
          const stream = new Readable({
            read() {
              if (reads++ === 0) this.push(CONTENT.subarray(0, 4));
              else this.destroy(Object.assign(new Error("x"), { code: "EIO" }));
            },
          });
          streams.push(stream);
          return stream;
        },
      },
    };
  }

  /** A request still waiting for S3: it ends only when it is aborted. */
  function waitingClient() {
    const send = vi.fn(
      (
        command: { input: { Body: Readable } },
        options?: { abortSignal?: AbortSignal },
      ) =>
        new Promise((_resolve, reject) => {
          command.input.Body.resume();
          options?.abortSignal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("x"), { name: "AbortError" }));
          });
        }),
    );
    return { client: { send } as unknown as PutLike, send };
  }

  it("aborts the request and reports an uncertain outcome, once", async () => {
    const { file, streams } = failingSource();
    const fake = waitingClient();
    const caller = new AbortController();
    const outcome = await uploadObject(
      fake.client,
      syntheticConfig,
      "k",
      file,
      caller.signal,
    );
    expect(outcome.status).toBe("uncertain");
    const message = outcome.status === "uncertain" ? outcome.message : "";
    expect(message).toContain("local file could not be read");
    expect(message).toContain("Do not retry yet");
    expect(fake.send).toHaveBeenCalledOnce();
    expect(streams[0]?.destroyed).toBe(true);
    // The read failure is not reported as the operator's cancellation.
    expect(caller.signal.aborted).toBe(false);
  });

  it("still aborts when the caller cancels", async () => {
    const fake = waitingClient();
    const caller = new AbortController();
    const pending = uploadObject(
      fake.client,
      syntheticConfig,
      "k",
      source().file,
      caller.signal,
    );
    caller.abort();
    const outcome = await pending;
    expect(outcome.status).toBe("uncertain");
    expect(JSON.stringify(outcome)).not.toContain("local file");
  });

  it("keeps a definite answer from S3 that arrives despite the read error", async () => {
    const { file } = failingSource();
    const send = vi.fn(async (command: { input: { Body: Readable } }) => {
      command.input.Body.resume();
      await new Promise((resolve) => command.input.Body.once("close", resolve));
      throw sdkError("PreconditionFailed", 412);
    });
    await expect(
      uploadObject({ send } as unknown as PutLike, syntheticConfig, "k", file),
    ).resolves.toMatchObject({ status: "rejected", reason: "exists" });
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
    const message = outcome.status === "uncertain" ? outcome.message : "";
    expect(message).toContain("S3 may or may not have stored the object");
    expect(message).toContain("Do not retry yet");
    expect(message).not.toMatch(/safe to (re-?run|retry)|again is safe/i);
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
