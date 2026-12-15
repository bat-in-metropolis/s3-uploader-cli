/**
 * Runs the pinned @aws-sdk/client-s3 offline. Each request passes through the
 * SDK's real serializer, signer and deserializer, and is answered in-process
 * by a synthetic HTTP response just before it would reach the network.
 * Nothing here contacts AWS, and the real ~/.aws directory is never read.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { S3Client } from "@aws-sdk/client-s3";
import { fromSSO } from "@aws-sdk/credential-providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createStsClient,
  fetchCallerIdentity,
  type CredentialProvider,
} from "../../src/auth.ts";
import {
  checkPrefix,
  createS3Client,
  listFolderPage,
  verifyBucket,
} from "../../src/s3.ts";
import { syntheticConfig } from "../fixtures.ts";

const PROVIDED_KEY_ID = "SYNTHETIC-PROVIDED-KEY-ID";
const providedCredentials = (async () => ({
  accessKeyId: PROVIDED_KEY_ID,
  secretAccessKey: "synthetic-provided-value",
  sessionToken: "synthetic-provided-session",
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
  body?: string;
}

/**
 * A real S3 client whose requests are recorded after signing and answered by
 * `reply` instead of the network. Retries are allowed to run so tests can
 * detect any unexpected retry or redirect.
 */
function offlineS3(reply: (request: Captured) => Reply) {
  const client = createS3Client(syntheticConfig, providedCredentials);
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
      const r = reply(request);
      return {
        response: {
          statusCode: r.statusCode,
          headers: r.headers ?? {},
          body: Readable.from([Buffer.from(r.body ?? "")]),
        },
      } as never;
    },
    { step: "deserialize", priority: "low", name: "offlineReply" },
  );
  return { client: client as S3Client, requests };
}

const LIST_XML = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${inner}</ListBucketResult>`;

let home: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bb-upload-s3-sdk-"));
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AWS_")) delete process.env[key];
  }
  process.env["HOME"] = home;
  process.env["AWS_CONFIG_FILE"] = join(home, ".aws", "config");
  process.env["AWS_SHARED_CREDENTIALS_FILE"] = join(
    home,
    ".aws",
    "credentials",
  );
  mkdirSync(join(home, ".aws", "sso", "cache"), { recursive: true });
  writeFileSync(join(home, ".aws", "credentials"), "");
  writeFileSync(join(home, ".aws", "config"), "");
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(home, { recursive: true, force: true });
});

describe("S3 client isolation", () => {
  beforeEach(() => {
    process.env["AWS_ACCESS_KEY_ID"] = "SYNTHETIC-AMBIENT-KEY-ID";
    process.env["AWS_SECRET_ACCESS_KEY"] = "synthetic-ambient-value";
    process.env["AWS_PROFILE"] = "ambient-profile";
    process.env["AWS_REGION"] = "eu-west-1";
    process.env["AWS_ENDPOINT_URL"] = "https://ambient.example.invalid";
    process.env["AWS_ENDPOINT_URL_S3"] = "https://ambient-s3.example.invalid";
  });

  it("signs HeadBucket with the verified provider, configured Region and real endpoint", async () => {
    const { client, requests } = offlineS3(() => ({
      statusCode: 200,
      headers: { "x-amz-bucket-region": syntheticConfig.region },
    }));
    await verifyBucket(client, syntheticConfig);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.method).toBe("HEAD");
    expect(request?.hostname).toBe(
      `${syntheticConfig.bucket}.s3.${syntheticConfig.region}.amazonaws.com`,
    );
    const authorization = request?.headers["authorization"] ?? "";
    expect(authorization).toContain(`Credential=${PROVIDED_KEY_ID}/`);
    expect(authorization).toContain(
      `/${syntheticConfig.region}/s3/aws4_request`,
    );
    expect(authorization).not.toContain("SYNTHETIC-AMBIENT-KEY-ID");
    expect(request?.headers["x-amz-expected-bucket-owner"]).toBe(
      syntheticConfig.expectedBucketOwner,
    );
    // The owner header is covered by the signature, so it cannot be stripped in transit.
    expect(authorization).toContain("x-amz-expected-bucket-owner");
    client.destroy();
  });

  it("sends ListObjectsV2 with Prefix, Delimiter and the bucket owner", async () => {
    const { client, requests } = offlineS3(() => ({
      statusCode: 200,
      headers: { "content-type": "application/xml" },
      body: LIST_XML("<KeyCount>0</KeyCount><IsTruncated>false</IsTruncated>"),
    }));
    await listFolderPage(
      client,
      syntheticConfig,
      "Q1 Reports/",
      "synthetic-token",
    );
    const [request] = requests;
    expect(request?.method).toBe("GET");
    expect(request?.query).toMatchObject({
      "list-type": "2",
      prefix: "Q1 Reports/",
      delimiter: "/",
      "continuation-token": "synthetic-token",
    });
    expect(request?.headers["x-amz-expected-bucket-owner"]).toBe(
      syntheticConfig.expectedBucketOwner,
    );
    expect(request?.headers["authorization"]).toContain(
      `Credential=${PROVIDED_KEY_ID}/`,
    );
    client.destroy();
  });
});

describe("bucket Region from the pinned SDK", () => {
  it("reads BucketRegion from the x-amz-bucket-region header of a 200 response", async () => {
    const { client } = offlineS3(() => ({
      statusCode: 200,
      headers: { "x-amz-bucket-region": syntheticConfig.region },
    }));
    await expect(
      verifyBucket(client, syntheticConfig),
    ).resolves.toBeUndefined();
  });

  it("stops when a 200 response names another Region", async () => {
    const { client } = offlineS3(() => ({
      statusCode: 200,
      headers: { "x-amz-bucket-region": "eu-west-1" },
    }));
    await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject({
      kind: "region-mismatch",
    });
  });

  it("fails closed when a 200 response has no Region header", async () => {
    const { client } = offlineS3(() => ({ statusCode: 200 }));
    await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject({
      kind: "region-unknown",
    });
  });

  it.each([301, 400])(
    "reads the Region from a body-less HEAD %i error and does not follow the redirect",
    async (statusCode) => {
      const { client, requests } = offlineS3(() => ({
        statusCode,
        headers: { "x-amz-bucket-region": "eu-west-1" },
      }));
      const error = await verifyBucket(client, syntheticConfig).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ kind: "region-mismatch" });
      expect((error as Error).message).toContain("in Region eu-west-1");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.hostname).toContain(syntheticConfig.region);
    },
  );

  it("reports a body-less 403 in the configured Region as owner mismatch or no access", async () => {
    const { client, requests } = offlineS3(() => ({
      statusCode: 403,
      headers: { "x-amz-bucket-region": syntheticConfig.region },
    }));
    await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject({
      kind: "bucket-access",
    });
    expect(requests).toHaveLength(1);
  });

  it("reports a body-less 404 as a missing bucket", async () => {
    const { client } = offlineS3(() => ({ statusCode: 404 }));
    await expect(verifyBucket(client, syntheticConfig)).rejects.toMatchObject({
      kind: "bucket-not-found",
    });
  });

  it("reads the Region from a ListObjectsV2 PermanentRedirect and does not follow it", async () => {
    const { client, requests } = offlineS3(() => ({
      statusCode: 301,
      headers: {
        "content-type": "application/xml",
        "x-amz-bucket-region": "eu-west-1",
      },
      body: `<?xml version="1.0" encoding="UTF-8"?><Error><Code>PermanentRedirect</Code><Message>synthetic</Message><Endpoint>${syntheticConfig.bucket}.s3.eu-west-1.amazonaws.com</Endpoint></Error>`,
    }));
    await expect(
      listFolderPage(client, syntheticConfig, ""),
    ).rejects.toMatchObject({
      kind: "region-mismatch",
    });
    expect(requests).toHaveLength(1);
  });
});

describe("ListObjectsV2 parsing through the pinned SDK", () => {
  it("parses CommonPrefixes, Contents, the folder marker and the next token", async () => {
    const { client } = offlineS3(() => ({
      statusCode: 200,
      headers: { "content-type": "application/xml" },
      body: LIST_XML(
        [
          "<Prefix>legal/</Prefix><Delimiter>/</Delimiter>",
          "<IsTruncated>true</IsTruncated><NextContinuationToken>synthetic-next</NextContinuationToken>",
          "<Contents><Key>legal/</Key><Size>0</Size></Contents>",
          "<Contents><Key>legal/contract.pdf</Key><Size>10</Size></Contents>",
          "<CommonPrefixes><Prefix>legal/Q1 Reports/</Prefix></CommonPrefixes>",
          "<CommonPrefixes><Prefix>legal/R&#233;sum&#233;s &amp; &#25991;&#26360;/</Prefix></CommonPrefixes>",
          "<KeyCount>4</KeyCount>",
        ].join(""),
      ),
    }));
    await expect(
      listFolderPage(client, syntheticConfig, "legal/"),
    ).resolves.toEqual({
      status: "ok",
      page: {
        folders: ["legal/Q1 Reports/", "legal/Résumés & 文書/"],
        objectCount: 1,
        hasMarker: true,
        nextToken: "synthetic-next",
      },
    });
  });

  it("returns access-denied for a ListObjectsV2 AccessDenied error", async () => {
    const { client } = offlineS3(() => ({
      statusCode: 403,
      headers: {
        "content-type": "application/xml",
        "x-amz-bucket-region": syntheticConfig.region,
      },
      body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>synthetic</Message></Error>',
    }));
    await expect(
      listFolderPage(client, syntheticConfig, "private/"),
    ).resolves.toEqual({
      status: "access-denied",
    });
    await expect(
      checkPrefix(client, syntheticConfig, "private/"),
    ).resolves.toBe("access-denied");
  });

  it("fails closed on a ListObjectsV2 403 that is not AccessDenied", async () => {
    const { client } = offlineS3(() => ({
      statusCode: 403,
      headers: {
        "content-type": "application/xml",
        "x-amz-bucket-region": syntheticConfig.region,
      },
      body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code><Message>synthetic</Message></Error>',
    }));
    const error = await checkPrefix(client, syntheticConfig, "legal/").catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ kind: "unknown" });
    expect((error as Error).message).toContain(
      "(SignatureDoesNotMatch, HTTP 403)",
    );
    expect((error as Error).message).not.toContain("synthetic");
  });

  it("checks a prefix with MaxKeys 1 and reports an empty result as empty", async () => {
    const { client, requests } = offlineS3(() => ({
      statusCode: 200,
      headers: { "content-type": "application/xml" },
      body: LIST_XML("<KeyCount>0</KeyCount><IsTruncated>false</IsTruncated>"),
    }));
    await expect(
      checkPrefix(client, syntheticConfig, "new-folder/"),
    ).resolves.toBe("empty");
    expect(requests[0]?.query).toMatchObject({
      "max-keys": "1",
      prefix: "new-folder/",
    });
  });
});

describe("one verified provider for STS and S3", () => {
  const START_URL = "https://example.invalid/start";

  it("signs both requests with the same role credentials from a single SSO call", async () => {
    writeFileSync(
      join(home, ".aws", "config"),
      `[profile ${syntheticConfig.profile}]\nsso_start_url = ${START_URL}\nsso_region = us-west-2\nsso_account_id = ${syntheticConfig.accountId}\nsso_role_name = ${syntheticConfig.permissionSet}\nregion = us-west-2\n`,
    );
    const tokenFile = createHash("sha1").update(START_URL).digest("hex");
    writeFileSync(
      join(home, ".aws", "sso", "cache", `${tokenFile}.json`),
      JSON.stringify({
        accessToken: "synthetic-token",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
    let portalCalls = 0;
    const provider = fromSSO({
      profile: syntheticConfig.profile,
      clientConfig: {
        ignoreConfiguredEndpointUrls: true,
        requestHandler: {
          handle: async () => {
            portalCalls += 1;
            return {
              response: {
                statusCode: 200,
                headers: { "content-type": "application/json" },
                body: Readable.from([
                  Buffer.from(
                    JSON.stringify({
                      roleCredentials: {
                        accessKeyId: "SYNTHETIC-SSO-ROLE-KEY",
                        secretAccessKey: "synthetic-sso-value",
                        sessionToken: "synthetic-sso-session",
                        expiration: Date.now() + 3_600_000,
                      },
                    }),
                  ),
                ]),
              },
            };
          },
        },
      },
    });

    const arn = `arn:aws:sts::${syntheticConfig.accountId}:assumed-role/AWSReservedSSO_${syntheticConfig.permissionSet}_0123456789abcdef/user@example.com`;
    let stsAuthorization = "";
    await fetchCallerIdentity(
      syntheticConfig,
      provider,
      (config, credentials) => {
        const sts = createStsClient(config, credentials);
        sts.middlewareStack.add(
          () => async (args) => {
            stsAuthorization =
              (args.request as { headers: Record<string, string> }).headers[
                "authorization"
              ] ?? "";
            return {
              response: {
                statusCode: 200,
                headers: { "content-type": "text/xml" },
                body: Readable.from([
                  Buffer.from(
                    `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${arn}</Arn><UserId>x</UserId><Account>${syntheticConfig.accountId}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`,
                  ),
                ]),
              },
            } as never;
          },
          { step: "deserialize", priority: "low", name: "offlineSts" },
        );
        return sts;
      },
    );

    const s3 = createS3Client(syntheticConfig, provider);
    let s3Authorization = "";
    s3.middlewareStack.add(
      () => async (args) => {
        s3Authorization =
          (args.request as { headers: Record<string, string> }).headers[
            "authorization"
          ] ?? "";
        return {
          response: {
            statusCode: 200,
            headers: { "x-amz-bucket-region": syntheticConfig.region },
            body: Readable.from([]),
          },
        } as never;
      },
      { step: "deserialize", priority: "low", name: "offlineS3" },
    );
    await verifyBucket(s3, syntheticConfig);
    s3.destroy();

    expect(portalCalls).toBe(1);
    expect(stsAuthorization).toContain("Credential=SYNTHETIC-SSO-ROLE-KEY/");
    expect(s3Authorization).toContain("Credential=SYNTHETIC-SSO-ROLE-KEY/");
  });
});
