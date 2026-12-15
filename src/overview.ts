/**
 * The object overview shown after a successful upload: addresses for the
 * object (S3 URI, Object URL, ARN) and its stored metadata, read with one
 * HeadObject request. HeadObject is read-only and never downloads content.
 */
import {
  HeadObjectCommand,
  type HeadObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { safeErrorLabel } from "./auth.ts";
import { bucketRequestParams, type AppConfig } from "./config.ts";
import { httpStatus } from "./s3.ts";

export interface HeadLike {
  send(command: HeadObjectCommand): Promise<HeadObjectCommandOutput>;
}

// ---------------------------------------------------------------------------
// Addresses

/** Partition and DNS suffix for a Region code. */
function partitionOf(region: string): { partition: string; dnsSuffix: string } {
  if (region.startsWith("cn-")) {
    return { partition: "aws-cn", dnsSuffix: "amazonaws.com.cn" };
  }
  if (region.startsWith("us-gov-")) {
    return { partition: "aws-us-gov", dnsSuffix: "amazonaws.com" };
  }
  return { partition: "aws", dnsSuffix: "amazonaws.com" };
}

/**
 * RFC 3986 encoding of one key segment, as the AWS SDK encodes the request
 * path: encodeURIComponent, plus ! ' ( ) * which it leaves alone.
 */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The key with every segment encoded and the "/" separators kept. */
export function encodeKeyPath(key: string): string {
  return key.split("/").map(encodeSegment).join("/");
}

/**
 * The Object URL. Virtual-hosted style, like the S3 console. A bucket name
 * containing dots cannot be used as an HTTPS host name (the wildcard
 * certificate does not match), so those buckets use path style, as the AWS
 * SDK does. The URL identifies the object; it does not grant access.
 */
export function objectUrl(
  config: Pick<AppConfig, "bucket" | "region">,
  key: string,
): string {
  const { dnsSuffix } = partitionOf(config.region);
  const path = encodeKeyPath(key);
  return config.bucket.includes(".")
    ? `https://s3.${config.region}.${dnsSuffix}/${config.bucket}/${path}`
    : `https://${config.bucket}.s3.${config.region}.${dnsSuffix}/${path}`;
}

/** The S3 URI, unencoded, as the AWS CLI and console show it. */
export function s3Uri(bucket: string, key: string): string {
  return `s3://${bucket}/${key}`;
}

export function objectArn(
  config: Pick<AppConfig, "bucket" | "region">,
  key: string,
): string {
  return `arn:${partitionOf(config.region).partition}:s3:::${config.bucket}/${key}`;
}

// ---------------------------------------------------------------------------
// Stored metadata

export interface StoredObject {
  readonly size?: number;
  readonly contentType?: string;
  readonly lastModified?: Date;
  readonly eTag?: string;
  readonly versionId?: string;
  readonly storageClass?: string;
  readonly encryption?: string;
  readonly sha256?: string;
  readonly checksumType?: string;
}

export type OverviewResult =
  | { readonly status: "read"; readonly stored: StoredObject }
  | { readonly status: "unavailable"; readonly reason: string };

/** What the PUT response said about the object it stored. */
export interface UploadedVersion {
  readonly eTag?: string;
  readonly versionId?: string;
}

/**
 * Reads the uploaded object's metadata with HeadObject. The request names the
 * exact version the PUT created (VersionId), or, without versioning, requires
 * the PUT's ETag (If-Match), so a later write to the same key is never
 * described as this upload. ExpectedBucketOwner is always sent. Never throws:
 * a failure (for example, the role lacks s3:GetObject) is returned as
 * "unavailable" with a safe reason.
 */
export async function fetchObjectOverview(
  client: HeadLike,
  config: AppConfig,
  key: string,
  uploaded: UploadedVersion,
): Promise<OverviewResult> {
  try {
    const output = await client.send(
      new HeadObjectCommand({
        ...bucketRequestParams(config),
        Key: key,
        ChecksumMode: "ENABLED",
        ...(uploaded.versionId !== undefined
          ? { VersionId: uploaded.versionId }
          : uploaded.eTag !== undefined
            ? { IfMatch: uploaded.eTag }
            : {}),
      }),
    );
    return {
      status: "read",
      stored: {
        ...(output.ContentLength !== undefined
          ? { size: output.ContentLength }
          : {}),
        ...(output.ContentType ? { contentType: output.ContentType } : {}),
        ...(output.LastModified ? { lastModified: output.LastModified } : {}),
        ...(output.ETag ? { eTag: output.ETag } : {}),
        ...(output.VersionId ? { versionId: output.VersionId } : {}),
        // S3 omits the storage class header for STANDARD.
        storageClass: output.StorageClass ?? "STANDARD",
        ...(output.ServerSideEncryption
          ? { encryption: output.ServerSideEncryption }
          : {}),
        ...(output.ChecksumSHA256 ? { sha256: output.ChecksumSHA256 } : {}),
        ...(output.ChecksumType ? { checksumType: output.ChecksumType } : {}),
      },
    };
  } catch (error) {
    const status = httpStatus(error);
    const label = safeErrorLabel(error);
    const where = status === undefined ? label : `${label}, HTTP ${status}`;
    const reason =
      status === 403
        ? `access denied (${where}); reading object metadata needs s3:GetObject${
            uploaded.versionId !== undefined
              ? " (and, for a specific version, possibly s3:GetObjectVersion)"
              : ""
          }`
        : status === 412
          ? `the object at this key has changed since the upload (${where})`
          : status === 404
            ? `the object was not found (${where})`
            : `the request failed (${where})`;
    return { status: "unavailable", reason };
  }
}

export type ChecksumCheck = "matches" | "differs" | "not-reported";

/**
 * Compares the stored full-object SHA-256 with the local file's. S3 returns
 * it only when ChecksumMode is enabled and the object was stored with one.
 */
export function compareChecksum(
  stored: StoredObject,
  localSha256: string,
): ChecksumCheck {
  if (stored.sha256 === undefined) return "not-reported";
  if (
    stored.checksumType !== undefined &&
    stored.checksumType !== "FULL_OBJECT"
  )
    return "not-reported";
  return stored.sha256 === localSha256 ? "matches" : "differs";
}
