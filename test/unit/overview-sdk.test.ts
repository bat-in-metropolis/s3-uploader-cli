/**
 * Sends HeadObject through the pinned @aws-sdk/client-s3 offline and checks
 * the Object URL against the request the SDK actually serializes. Nothing
 * here contacts AWS.
 */
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { CredentialProvider } from "../../src/auth.ts";
import type { AppConfig } from "../../src/config.ts";
import { fetchObjectOverview, objectUrl } from "../../src/overview.ts";
import { createS3Client } from "../../src/s3.ts";
import { syntheticConfig } from "../fixtures.ts";

const credentials = (async () => ({
  accessKeyId: "SYNTHETIC-OVERVIEW-KEY",
  secretAccessKey: "synthetic-value",
})) as unknown as CredentialProvider;

interface Captured {
  method: string;
  hostname: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
}

interface Reply {
  statusCode: number;
  headers?: Record<string, string>;
}

function offlineReader(config: AppConfig, replies: Reply | readonly Reply[]) {
  const list = Array.isArray(replies) ? replies : [replies];
  const reply = (n: number): Reply =>
    list[Math.min(n, list.length) - 1] as Reply;
  const client = createS3Client(config, credentials);
  const requests: Captured[] = [];
  client.middlewareStack.add(
    () => async (args) => {
      const request = args.request as Captured;
      requests.push({
        method: request.method,
        hostname: request.hostname,
        path: request.path,
        query: { ...request.query },
        headers: { ...request.headers },
      });
      return {
        response: {
          statusCode: reply(requests.length).statusCode,
          headers: reply(requests.length).headers ?? {},
          body: Readable.from([]),
        },
      } as never;
    },
    { step: "deserialize", priority: "low", name: "offlineReply" },
  );
  return { client, requests };
}

const ETAG_ONLY = { eTag: '"synthetic-etag"' };

const KEYS = [
  "report.pdf",
  "legal/pdf/report.pdf",
  "Q1 Reports/a b.pdf",
  "Résumé.pdf",
  "Résumé.pdf",
  "a+b.pdf",
  "100%.pdf",
  "what?.pdf",
  "#1.pdf",
  "a&b=c;d,e.pdf",
  "~tilde_-.pdf",
  "it's (final)*!.pdf",
  "文書/報告.pdf",
  "colon:at@dollar$.pdf",
];

describe("Object URL matches the SDK's request", () => {
  it.each(KEYS)("virtual-hosted bucket, key %j", async (key) => {
    const { client, requests } = offlineReader(syntheticConfig, {
      statusCode: 200,
    });
    await fetchObjectOverview(client, syntheticConfig, key, ETAG_ONLY);
    const [request] = requests;
    expect(`https://${request?.hostname}${request?.path}`).toBe(
      objectUrl(syntheticConfig, key),
    );
  });

  it.each(KEYS.slice(0, 4))(
    "dotted bucket (path style), key %j",
    async (key) => {
      const config = { ...syntheticConfig, bucket: "example.document.assets" };
      const { client, requests } = offlineReader(config, { statusCode: 200 });
      await fetchObjectOverview(client, config, key, ETAG_ONLY);
      const [request] = requests;
      expect(request?.hostname).toBe(`s3.${config.region}.amazonaws.com`);
      expect(`https://${request?.hostname}${request?.path}`).toBe(
        objectUrl(config, key),
      );
    },
  );
});

describe("HeadObject request through the pinned SDK", () => {
  it("is a signed HEAD for the uploaded version, owner-checked, with checksum mode", async () => {
    const { client, requests } = offlineReader(syntheticConfig, {
      statusCode: 200,
      headers: {
        "content-length": "42",
        "content-type": "application/pdf",
        "last-modified": "Wed, 16 Dec 2026 12:00:00 GMT",
        etag: '"synthetic-etag"',
        "x-amz-version-id": "synthetic-version",
        "x-amz-server-side-encryption": "AES256",
        "x-amz-checksum-sha256": "c3ludGhldGlj",
        "x-amz-checksum-type": "FULL_OBJECT",
      },
    });
    const result = await fetchObjectOverview(
      client,
      syntheticConfig,
      "a/b.pdf",
      {
        eTag: '"synthetic-etag"',
        versionId: "synthetic-version",
      },
    );
    expect(result).toEqual({
      status: "read",
      stored: {
        size: 42,
        contentType: "application/pdf",
        lastModified: new Date("2026-12-16T12:00:00Z"),
        eTag: '"synthetic-etag"',
        versionId: "synthetic-version",
        storageClass: "STANDARD",
        encryption: "AES256",
        sha256: "c3ludGhldGlj",
        checksumType: "FULL_OBJECT",
      },
    });
    const [request] = requests;
    expect(requests).toHaveLength(1);
    expect(request?.method).toBe("HEAD");
    expect(request?.query["versionId"]).toBe("synthetic-version");
    expect(request?.headers["x-amz-expected-bucket-owner"]).toBe(
      syntheticConfig.expectedBucketOwner,
    );
    expect(request?.headers["x-amz-checksum-mode"]).toBe("ENABLED");
    expect(request?.headers["if-match"]).toBeUndefined();
    expect(request?.headers["authorization"]).toContain(
      "Credential=SYNTHETIC-OVERVIEW-KEY/",
    );
  });

  it("sends If-Match with the uploaded ETag when there is no version", async () => {
    const { client, requests } = offlineReader(syntheticConfig, {
      statusCode: 200,
    });
    await fetchObjectOverview(client, syntheticConfig, "k", {
      eTag: '"synthetic-etag"',
    });
    expect(requests[0]?.headers["if-match"]).toBe('"synthetic-etag"');
    expect(requests[0]?.query["versionId"]).toBeUndefined();
  });

  // A HEAD response has no body, so the SDK names 403 and 412 "Unknown";
  // the reason is chosen from the HTTP status, not the name.
  it.each([
    [403, "access denied (Unknown, HTTP 403)"],
    [404, "the object was not found (NotFound, HTTP 404)"],
    [
      412,
      "the object at this key has changed since the upload (Unknown, HTTP 412)",
    ],
  ])(
    "parses a bodiless HTTP %i into an unavailable overview",
    async (statusCode, reason) => {
      const { client } = offlineReader(syntheticConfig, { statusCode });
      const result = await fetchObjectOverview(
        client,
        syntheticConfig,
        "k",
        ETAG_ONLY,
      );
      expect(result.status).toBe("unavailable");
      expect(result.status === "unavailable" && result.reason).toContain(
        reason,
      );
    },
  );
});

describe("fallback after a denied version request, through the pinned SDK", () => {
  it("sends one If-Match HEAD without versionId and accepts the matching version", async () => {
    const { client, requests } = offlineReader(syntheticConfig, [
      { statusCode: 403 },
      {
        statusCode: 200,
        headers: {
          "content-length": "42",
          etag: '"synthetic-etag"',
          "x-amz-version-id": "synthetic-version",
          "x-amz-checksum-sha256": "c3ludGhldGlj",
          "x-amz-checksum-type": "FULL_OBJECT",
        },
      },
    ]);
    const result = await fetchObjectOverview(
      client,
      syntheticConfig,
      "a/b.pdf",
      {
        eTag: '"synthetic-etag"',
        versionId: "synthetic-version",
      },
    );
    expect(result).toMatchObject({
      status: "read",
      stored: { versionId: "synthetic-version", sha256: "c3ludGhldGlj" },
    });
    // The default retry strategy does not retry a 403, so exactly two requests.
    expect(requests.map((r) => r.method)).toEqual(["HEAD", "HEAD"]);
    expect(requests[0]?.query["versionId"]).toBe("synthetic-version");
    expect(requests[1]?.query["versionId"]).toBeUndefined();
    expect(requests[1]?.headers["if-match"]).toBe('"synthetic-etag"');
    for (const request of requests) {
      expect(request.headers["x-amz-expected-bucket-owner"]).toBe(
        syntheticConfig.expectedBucketOwner,
      );
      expect(request.headers["x-amz-checksum-mode"]).toBe("ENABLED");
      expect(request.path).toBe("/a/b.pdf");
    }
  });
});
