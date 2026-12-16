import {
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client,
  type HeadBucketCommandOutput,
  type ListObjectsV2CommandOutput,
} from "@aws-sdk/client-s3";
import {
  classifyAwsError,
  safeErrorLabel,
  type CredentialProvider,
} from "./auth.ts";
import { bucketRequestParams, isRegionCode, type AppConfig } from "./config.ts";

// Read-only operations: this module sends only HeadBucket and ListObjectsV2.
// The single write operation (PutObject) lives in upload.ts.

export type S3ErrorKind =
  | "bucket-access" // 403: not owned by expectedBucketOwner, or listing not permitted
  | "bucket-not-found"
  | "region-mismatch"
  | "region-unknown"
  | "network"
  | "credentials"
  | "unknown";

/** S3 failures that stop the run. Messages carry no raw AWS payloads. */
export class S3Error extends Error {
  override readonly name = "S3Error";
  readonly kind: S3ErrorKind;

  constructor(kind: S3ErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface S3Like {
  send(command: HeadBucketCommand): Promise<HeadBucketCommandOutput>;
  send(command: ListObjectsV2Command): Promise<ListObjectsV2CommandOutput>;
  destroy(): void;
}

/**
 * The SDK writes some diagnostics to console.warn when no logger is set (for
 * example after any failed streaming upload). bb-upload reports every outcome
 * itself, so SDK log output is discarded rather than mixed into the terminal.
 */
const SILENT_LOGGER = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Idle network timeouts. Without them the pinned SDK waits forever on a
 * connection that stops answering. They limit inactivity, not total time, so
 * a slow upload that keeps sending is never cut off. A timeout has no HTTP
 * response, so during PutObject it is reported as an uncertain outcome.
 */
export const CONNECTION_TIMEOUT_MS = 10_000;
export const SOCKET_IDLE_TIMEOUT_MS = 60_000;

export interface S3ClientOptions {
  /** 1 for the upload client: an upload whose outcome is uncertain is never retried. */
  readonly maxAttempts?: number;
  /** Overrides the idle timeouts; for tests. */
  readonly timeoutsMs?: {
    readonly connection: number;
    readonly socket: number;
  };
}

/**
 * Uses the provider that passed STS verification, so S3 requests are signed
 * with the same identity. Region and profile are explicit, configured endpoint
 * overrides are ignored, and region redirects are not followed: a bucket in
 * another Region is reported instead of silently switching.
 */
export function createS3Client(
  config: Pick<AppConfig, "profile" | "region">,
  credentials: CredentialProvider,
  options: S3ClientOptions = {},
): S3Client {
  return new S3Client({
    region: config.region,
    profile: config.profile,
    credentials,
    ignoreConfiguredEndpointUrls: true,
    followRegionRedirects: false,
    logger: SILENT_LOGGER,
    requestHandler: {
      connectionTimeout:
        options.timeoutsMs?.connection ?? CONNECTION_TIMEOUT_MS,
      socketTimeout: options.timeoutsMs?.socket ?? SOCKET_IDLE_TIMEOUT_MS,
    },
    ...(options.maxAttempts === undefined
      ? {}
      : { maxAttempts: options.maxAttempts }),
  });
}

export function httpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { $metadata?: { httpStatusCode?: unknown } })
    .$metadata?.httpStatusCode;
  return typeof status === "number" ? status : undefined;
}

/** S3 reports the bucket's Region in this header on success and on most errors. */
export function bucketRegionHeader(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const headers = (
    error as { $response?: { headers?: Record<string, unknown> } }
  ).$response?.headers;
  const value = headers?.["x-amz-bucket-region"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function regionMismatch(actual: string, config: AppConfig): S3Error {
  // The value comes from a response header, so it is printed only if it looks like a Region code.
  const where = isRegionCode(actual)
    ? `in Region ${actual}`
    : "in a different Region";
  return new S3Error(
    "region-mismatch",
    `The bucket is ${where}, but the configuration says ${config.region}. Update region in the configuration after confirming it. bb-upload stopped.`,
  );
}

/**
 * A listing refused for lack of permission. ListObjectsV2 errors carry a code,
 * so other 403s (for example SignatureDoesNotMatch) are operational failures,
 * not "not permitted". HeadBucket has no body and is handled by status instead.
 */
function isListingDenied(error: unknown): boolean {
  return (
    httpStatus(error) === 403 && classifyAwsError(error) === "access-denied"
  );
}

/** Failures other than bucket access, mapped to a safe message. */
function operationalError(error: unknown, action: string): S3Error {
  const label = safeErrorLabel(error);
  switch (classifyAwsError(error)) {
    case "network":
      return new S3Error(
        "network",
        `Could not reach Amazon S3 while ${action} (${label}). Check your network connection and try again.`,
      );
    case "session":
    case "profile":
      return new S3Error(
        "credentials",
        `AWS credentials became unavailable while ${action} (${label}). Sign in again and retry.`,
      );
    default:
      return new S3Error(
        "unknown",
        `Amazon S3 returned an unexpected error while ${action} (${label}${httpStatus(error) === undefined ? "" : `, HTTP ${httpStatus(error)}`}). bb-upload stopped.`,
      );
  }
}

/**
 * HeadBucket with ExpectedBucketOwner. Succeeds only when the configured owner
 * owns the bucket, the role may access it, and S3 reports the configured Region.
 */
export async function verifyBucket(
  client: S3Like,
  config: AppConfig,
): Promise<void> {
  let output: HeadBucketCommandOutput;
  try {
    output = await client.send(
      new HeadBucketCommand(bucketRequestParams(config)),
    );
  } catch (error) {
    const actualRegion = bucketRegionHeader(error);
    if (actualRegion !== undefined && actualRegion !== config.region) {
      throw regionMismatch(actualRegion, config);
    }
    const status = httpStatus(error);
    if (status === 403) {
      throw new S3Error(
        "bucket-access",
        "Access to the bucket was denied. Either expectedBucketOwner does not own it or the role may not access it. bb-upload stopped.",
      );
    }
    if (status === 404) {
      throw new S3Error(
        "bucket-not-found",
        "The configured bucket does not exist. bb-upload stopped.",
      );
    }
    throw operationalError(error, "verifying the bucket");
  }
  if (output.BucketRegion === undefined || output.BucketRegion === "") {
    throw new S3Error(
      "region-unknown",
      "Amazon S3 did not report the bucket Region, so it could not be verified. bb-upload stopped.",
    );
  }
  if (output.BucketRegion !== config.region) {
    throw regionMismatch(output.BucketRegion, config);
  }
}

export interface FolderPage {
  /** Raw child prefixes (S3 CommonPrefixes), each ending in "/". */
  readonly folders: readonly string[];
  /** Objects directly at this level, excluding a folder marker. */
  readonly objectCount: number;
  /** A zero-byte style object whose key equals the prefix (a "folder marker"). */
  readonly hasMarker: boolean;
  readonly nextToken?: string;
}

export type FolderListing =
  | { readonly status: "ok"; readonly page: FolderPage }
  | { readonly status: "access-denied" };

/**
 * One ListObjectsV2 page at a single level (Delimiter "/"). Nothing below the
 * level is fetched. A 403 is returned as "access-denied" because a role may
 * be allowed to list only some prefixes; other failures, including other
 * 403 codes, throw S3Error.
 */
export async function listFolderPage(
  client: S3Like,
  config: AppConfig,
  prefix: string,
  continuationToken?: string,
): Promise<FolderListing> {
  let output: ListObjectsV2CommandOutput;
  try {
    output = await client.send(
      new ListObjectsV2Command({
        ...bucketRequestParams(config),
        Prefix: prefix,
        Delimiter: "/",
        ...(continuationToken === undefined
          ? {}
          : { ContinuationToken: continuationToken }),
      }),
    );
  } catch (error) {
    const actualRegion = bucketRegionHeader(error);
    if (actualRegion !== undefined && actualRegion !== config.region) {
      throw regionMismatch(actualRegion, config);
    }
    if (isListingDenied(error)) return { status: "access-denied" };
    throw operationalError(error, "listing folders");
  }

  const folders: string[] = [];
  for (const entry of output.CommonPrefixes ?? []) {
    if (typeof entry.Prefix === "string" && entry.Prefix.startsWith(prefix)) {
      folders.push(entry.Prefix);
    }
  }
  let objectCount = 0;
  let hasMarker = false;
  for (const object of output.Contents ?? []) {
    if (object.Key === prefix && prefix !== "") hasMarker = true;
    else if (typeof object.Key === "string") objectCount += 1;
  }
  const nextToken =
    output.IsTruncated === true && output.NextContinuationToken
      ? output.NextContinuationToken
      : undefined;
  return {
    status: "ok",
    page: {
      folders,
      objectCount,
      hasMarker,
      ...(nextToken === undefined ? {} : { nextToken }),
    },
  };
}

export type PrefixStatus = "exists" | "empty" | "access-denied";

/**
 * Checks whether anything is visible under a destination prefix with a single
 * one-key listing. A failed listing never means the prefix does not exist:
 * AccessDenied is "access-denied" and other failures throw S3Error.
 */
export async function checkPrefix(
  client: S3Like,
  config: AppConfig,
  prefix: string,
): Promise<PrefixStatus> {
  if (prefix === "") return "exists"; // the bucket root, already verified by HeadBucket
  let output: ListObjectsV2CommandOutput;
  try {
    output = await client.send(
      new ListObjectsV2Command({
        ...bucketRequestParams(config),
        Prefix: prefix,
        Delimiter: "/",
        MaxKeys: 1,
      }),
    );
  } catch (error) {
    const actualRegion = bucketRegionHeader(error);
    if (actualRegion !== undefined && actualRegion !== config.region) {
      throw regionMismatch(actualRegion, config);
    }
    if (isListingDenied(error)) return "access-denied";
    throw operationalError(error, "checking the destination");
  }
  const visible =
    (output.KeyCount ?? 0) > 0 ||
    (output.Contents?.length ?? 0) > 0 ||
    (output.CommonPrefixes?.length ?? 0) > 0;
  return visible ? "exists" : "empty";
}
