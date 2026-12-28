import {
  PutObjectCommand,
  type PutObjectCommandInput,
  type PutObjectCommandOutput,
} from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import { classifyAwsError, safeErrorLabel } from "./auth.ts";
import { bucketRequestParams, type AppConfig } from "./config.ts";
import type { LocalFile } from "./local-file.ts";
import { bucketRegionHeader, httpStatus, regionMismatch } from "./s3.ts";

// The only module that writes to S3. It sends exactly one PutObject per run.

export interface PutLike {
  send(
    command: PutObjectCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<PutObjectCommandOutput>;
}

export type UploadSource = Pick<
  LocalFile,
  "size" | "contentType" | "sha256" | "createReadStream"
>;

/**
 * The complete PutObject input. Nothing else is ever sent: no ACL, grants,
 * encryption, tagging, storage class or metadata, so bucket defaults apply.
 * IfNoneMatch "*" makes S3 refuse the write atomically if any object already
 * exists at the key. ChecksumSHA256 makes S3 refuse bytes that differ from
 * the file content hashed during validation.
 */
export function putObjectInput(
  config: AppConfig,
  key: string,
  file: UploadSource,
  body: Readable,
): PutObjectCommandInput {
  return {
    ...bucketRequestParams(config),
    Key: key,
    Body: body,
    ContentLength: file.size,
    ContentType: file.contentType,
    ChecksumSHA256: file.sha256,
    IfNoneMatch: "*",
  };
}

export type RejectionReason =
  | "exists"
  | "conflict"
  | "content-changed"
  | "access-denied"
  | "region"
  | "not-sent"
  | "other";

export type UploadOutcome = (
  | {
      readonly status: "uploaded";
      readonly eTag?: string;
      readonly versionId?: string;
    }
  | {
      /** S3 answered with an error, or the request was never sent: nothing was stored. */
      readonly status: "rejected";
      readonly reason: RejectionReason;
      readonly message: string;
    }
  | {
      /** No definite answer: the object may or may not have been stored. */
      readonly status: "uncertain";
      readonly message: string;
    }
) & {
  /** Set when releasing the body stream failed afterwards. It never changes the outcome. */
  readonly cleanupProblem?: string;
};

/**
 * Sends one PutObject and reports a definite or uncertain outcome. Never
 * throws and never retries: the client passed in must be created with
 * maxAttempts 1. A read error on the body stream aborts the request and, unless
 * the client had already received S3's answer, makes the outcome uncertain.
 * The body stream is destroyed afterwards (a failure there is reported in
 * cleanupProblem); the file handle is left for the caller to close.
 */
export async function uploadObject(
  client: PutLike,
  config: AppConfig,
  key: string,
  file: UploadSource,
  abortSignal?: AbortSignal,
): Promise<UploadOutcome> {
  let body: Readable | undefined;
  let outcome: UploadOutcome;
  // The SDK pipes the body into the request, and a pipe does not forward the
  // source's errors: without a listener a read error ends the process, and
  // without an abort the request waits for the idle timeout.
  const readFailure = new AbortController();
  const signal =
    abortSignal === undefined
      ? readFailure.signal
      : AbortSignal.any([abortSignal, readFailure.signal]);
  try {
    body = file.createReadStream();
    body.on("error", () => readFailure.abort());
    // An abort (the operator's second Ctrl+C) is a failure without a
    // response, so it is classified as uncertain like any lost response.
    const output = await client.send(
      new PutObjectCommand(putObjectInput(config, key, file, body)),
      { abortSignal: signal },
    );
    outcome = {
      status: "uploaded",
      ...(output.ETag ? { eTag: output.ETag } : {}),
      ...(output.VersionId ? { versionId: output.VersionId } : {}),
    };
  } catch (error) {
    // S3's own answer (an HTTP status) still decides the outcome. Without
    // one, part of the request may have reached S3.
    outcome =
      readFailure.signal.aborted && httpStatus(error) === undefined
        ? {
            status: "uncertain",
            message: `The upload outcome is unknown: the local file could not be read while it was being sent. ${UNCERTAIN_ADVICE}`,
          }
        : classifyUploadError(error, config, body === undefined);
  }
  // Releasing the stream happens after the outcome is decided and can only
  // add a note to it.
  try {
    body?.destroy();
  } catch (error) {
    return { ...outcome, cleanupProblem: safeErrorLabel(error) };
  }
  return outcome;
}

const UNCERTAIN_ADVICE =
  "S3 may or may not have stored the object. Do not retry yet: first check whether this exact object key exists and, if it does, whether it holds this file (compare its size and SHA-256 checksum). Decide whether to upload again only after that check.";

export function classifyUploadError(
  error: unknown,
  config: AppConfig,
  beforeSending = false,
): UploadOutcome {
  const label = safeErrorLabel(error);
  const status = httpStatus(error);

  if (status === undefined) {
    // No HTTP response. Credential resolution happens while signing, before
    // anything is sent, so those failures are definite.
    const kind = classifyAwsError(error);
    if (beforeSending || kind === "session" || kind === "profile") {
      return {
        status: "rejected",
        reason: "not-sent",
        message: `The upload was not sent because AWS credentials or the local file became unavailable (${label}). Nothing was uploaded.`,
      };
    }
    return {
      status: "uncertain",
      message: `The upload outcome is unknown: no response from Amazon S3 (${label}). ${UNCERTAIN_ADVICE}`,
    };
  }

  const where = `${label}, HTTP ${status}`;
  if (status >= 500 || (status >= 200 && status < 300)) {
    return {
      status: "uncertain",
      message: `The upload outcome is unknown (${where}). ${UNCERTAIN_ADVICE}`,
    };
  }
  const actualRegion = bucketRegionHeader(error);
  if (actualRegion !== undefined && actualRegion !== config.region) {
    return {
      status: "rejected",
      reason: "region",
      message: `${regionMismatch(actualRegion, config).message} Nothing was uploaded.`,
    };
  }
  if (status === 412) {
    return {
      status: "rejected",
      reason: "exists",
      message:
        "An object already exists at this key. Nothing was overwritten or uploaded.",
    };
  }
  if (status === 409) {
    return {
      status: "rejected",
      reason: "conflict",
      message: `Another write to this key was in progress (${where}). Nothing was overwritten, and this upload was not stored. Check the key before trying again.`,
    };
  }
  if (
    label === "BadDigest" ||
    label === "InvalidDigest" ||
    label === "IncompleteBody"
  ) {
    return {
      status: "rejected",
      reason: "content-changed",
      message: `S3 refused the upload because the data received did not match the checked file (${where}). The file probably changed during the upload. Nothing was stored.`,
    };
  }
  if (status === 403) {
    return {
      status: "rejected",
      reason: "access-denied",
      message: `S3 denied the upload (${where}). Nothing was stored.`,
    };
  }
  return {
    status: "rejected",
    reason: "other",
    message: `S3 refused the upload (${where}). Nothing was stored.`,
  };
}
