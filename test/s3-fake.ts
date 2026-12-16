/**
 * Offline stand-ins for Amazon S3. No network access: commands are answered
 * in-process from a synthetic list of object keys.
 */
import {
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type ListObjectsV2CommandInput,
  type ListObjectsV2CommandOutput,
} from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import { vi } from "vitest";
import type { S3Like } from "../src/s3.ts";
import type { HeadLike } from "../src/overview.ts";
import type { PutLike } from "../src/upload.ts";
import { syntheticConfig } from "./fixtures.ts";

export type SentCommand = {
  readonly name: string;
  readonly input: Record<string, unknown>;
};

/** Reads a PutObject body stream to the end, as S3 would. */
export async function readBody(
  input: Record<string, unknown>,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of input["Body"] as Readable) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

/** An error shaped like the SDK's: status in $metadata, raw response in a hidden $response. */
export function sdkError(
  name: string,
  status: number,
  headers: Record<string, string> = {},
): Error {
  const error = Object.assign(new Error("synthetic AWS error detail"), {
    name,
    $metadata: { httpStatusCode: status },
  });
  Object.defineProperty(error, "$response", {
    value: { statusCode: status, headers },
    enumerable: false,
  });
  return error;
}

/**
 * Simulates ListObjectsV2 with Prefix, Delimiter "/", MaxKeys and continuation
 * tokens over a flat key list, including S3's merged ordering of keys and
 * common prefixes across pages.
 */
export function simulateList(
  keys: readonly string[],
  input: ListObjectsV2CommandInput,
  pageSize = 1000,
): ListObjectsV2CommandOutput {
  const prefix = input.Prefix ?? "";
  const entries = new Map<string, "key" | "prefix">();
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const slash = input.Delimiter === "/" ? rest.indexOf("/") : -1;
    if (slash >= 0) entries.set(prefix + rest.slice(0, slash + 1), "prefix");
    else entries.set(key, "key");
  }
  const sorted = [...entries.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const start = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
  const size = Math.min(input.MaxKeys ?? pageSize, pageSize);
  const page = sorted.slice(start, start + size);
  const truncated = start + size < sorted.length;
  return {
    $metadata: { httpStatusCode: 200 },
    Contents: page
      .filter(([, kind]) => kind === "key")
      .map(([Key]) => ({ Key })),
    CommonPrefixes: page
      .filter(([, kind]) => kind === "prefix")
      .map(([Prefix]) => ({ Prefix })),
    KeyCount: page.length,
    IsTruncated: truncated,
    ...(truncated ? { NextContinuationToken: String(start + size) } : {}),
  };
}

export type FakeS3Handler = (
  command: SentCommand & { readonly abortSignal?: AbortSignal },
) => unknown;

/** Records every command and answers through the handler. */
export function fakeS3(handler: FakeS3Handler) {
  const sent: SentCommand[] = [];
  const destroy = vi.fn();
  const send = vi.fn(
    async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
      const name =
        command instanceof HeadBucketCommand
          ? "HeadBucket"
          : command instanceof ListObjectsV2Command
            ? "ListObjectsV2"
            : command instanceof PutObjectCommand
              ? "PutObject"
              : command instanceof HeadObjectCommand
                ? "HeadObject"
                : "OTHER";
      const input = (command as { input: Record<string, unknown> }).input;
      const entry = { name, input };
      sent.push(entry);
      const result = await handler(
        options?.abortSignal === undefined
          ? entry
          : { ...entry, abortSignal: options.abortSignal },
      );
      if (result instanceof Error) throw result;
      return result;
    },
  );
  return {
    client: { send, destroy } as unknown as S3Like & PutLike & HeadLike,
    sent,
    destroy,
  };
}

/** What the fake bucket remembers about an object it stored. */
interface StoredFake {
  readonly size: number;
  readonly contentType: string;
  readonly sha256: string;
  readonly eTag: string;
}

/**
 * A bucket in the configured Region containing the given keys. PutObject reads
 * the whole body, refuses an existing key (412, like IfNoneMatch) and stores
 * the object; HeadObject answers for stored objects, honouring If-Match.
 */
export function bucketWith(
  keys: readonly string[],
  pageSize = 1000,
): FakeS3Handler {
  const stored = new Map<string, StoredFake>();
  return async ({ name, input }) => {
    if (name === "PutObject") {
      const body = await readBody(input);
      const key = String(input["Key"]);
      if (keys.includes(key) || stored.has(key)) {
        return sdkError("PreconditionFailed", 412);
      }
      stored.set(key, {
        size: body.length,
        contentType: String(input["ContentType"]),
        sha256: String(input["ChecksumSHA256"]),
        eTag: '"synthetic-etag"',
      });
      return { $metadata: { httpStatusCode: 200 }, ETag: '"synthetic-etag"' };
    }
    if (name === "HeadObject") {
      const object = stored.get(String(input["Key"]));
      if (object === undefined) return sdkError("NotFound", 404);
      if (input["IfMatch"] !== undefined && input["IfMatch"] !== object.eTag) {
        return sdkError("PreconditionFailed", 412);
      }
      return {
        $metadata: { httpStatusCode: 200 },
        ContentLength: object.size,
        ContentType: object.contentType,
        LastModified: new Date("2026-12-16T12:00:00.000Z"),
        ETag: object.eTag,
        ServerSideEncryption: "AES256",
        ...(input["ChecksumMode"] === "ENABLED"
          ? { ChecksumSHA256: object.sha256, ChecksumType: "FULL_OBJECT" }
          : {}),
      };
    }
    if (name === "HeadBucket") {
      return {
        $metadata: { httpStatusCode: 200 },
        BucketRegion: syntheticConfig.region,
      };
    }
    if (name === "ListObjectsV2") {
      return simulateList(
        keys,
        input as unknown as ListObjectsV2CommandInput,
        pageSize,
      );
    }
    return new Error(`unexpected command ${name}`);
  };
}
