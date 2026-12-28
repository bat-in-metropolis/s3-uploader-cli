/**
 * Sends PutObject through the pinned @aws-sdk/client-s3 offline: the real
 * serializer, checksum middleware, retry strategy, signer and deserializer
 * run, and each request is answered in-process just before it would reach
 * the network. Nothing here contacts AWS.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeWrite,
  createStsClient,
  fetchCallerIdentity,
  type AuthDependencies,
  type CredentialProvider,
} from "../../src/auth.ts";
import { openLocalFile, type LocalFile } from "../../src/local-file.ts";
import { createS3Client } from "../../src/s3.ts";
import { uploadObject } from "../../src/upload.ts";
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
  headers: Record<string, string>;
  body: Buffer;
}

interface Reply {
  statusCode: number;
  headers?: Record<string, string>;
  body?: string;
  error?: Error;
}

async function drain(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string" || body instanceof Uint8Array)
    return Buffer.from(body);
  const chunks: Buffer[] = [];
  for await (const chunk of body as Readable)
    chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function offlineWriter(reply: (attempt: number) => Reply, maxAttempts = 1) {
  const client = createS3Client(syntheticConfig, providedCredentials, {
    maxAttempts,
  });
  const requests: Captured[] = [];
  client.middlewareStack.add(
    () => async (args) => {
      const request = args.request as Captured & { body: unknown };
      requests.push({
        method: request.method,
        hostname: request.hostname,
        path: request.path,
        headers: { ...request.headers },
        body: await drain(request.body),
      });
      const r = reply(requests.length);
      if (r.error) throw r.error;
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

const XML_ERROR = (code: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>synthetic</Message></Error>`;

let dir: string;
let file: LocalFile;
const CONTENT = Buffer.from(
  "synthetic upload content for the SDK test\n".repeat(100),
);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bb-upload-put-"));
  const path = join(dir, "report.pdf");
  writeFileSync(path, CONTENT);
  file = await openLocalFile(path);
});

afterEach(async () => {
  await file.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("PutObject request through the pinned SDK", () => {
  it("is a single fixed-length, conditional, owner-checked PUT carrying the SHA-256 checksum", async () => {
    const { client, requests } = offlineWriter(() => ({
      statusCode: 200,
      headers: {
        etag: '"synthetic-etag"',
        "x-amz-version-id": "synthetic-version",
      },
    }));
    const key = "legal/Q1 Résumés/report.pdf";
    const outcome = await uploadObject(client, syntheticConfig, key, file);
    expect(outcome).toEqual({
      status: "uploaded",
      eTag: '"synthetic-etag"',
      versionId: "synthetic-version",
    });
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.method).toBe("PUT");
    expect(request?.hostname).toBe(
      `${syntheticConfig.bucket}.s3.${syntheticConfig.region}.amazonaws.com`,
    );
    expect(request?.path).toBe("/legal/Q1%20R%C3%A9sum%C3%A9s/report.pdf");

    const headers = request?.headers ?? {};
    expect(headers["if-none-match"]).toBe("*");
    expect(headers["x-amz-expected-bucket-owner"]).toBe(
      syntheticConfig.expectedBucketOwner,
    );
    expect(headers["content-length"]).toBe(String(CONTENT.length));
    expect(headers["content-type"]).toBe("application/pdf");
    expect(headers["x-amz-checksum-sha256"]).toBe(
      createHash("sha256").update(CONTENT).digest("base64"),
    );
    // Our checksum header stops the SDK adding its own streaming CRC32 trailer.
    expect(headers["content-encoding"]).toBeUndefined();
    expect(headers["x-amz-trailer"]).toBeUndefined();
    expect(headers["x-amz-decoded-content-length"]).toBeUndefined();
    expect(headers["transfer-encoding"]).toBeUndefined();
    // Nothing that changes access or encryption.
    for (const name of Object.keys(headers)) {
      expect(name).not.toMatch(
        /^x-amz-(acl|grant-|server-side-encryption|tagging|storage-class|meta-|object-lock|website-redirect)/,
      );
    }
    // Signed with the provided credentials; the conditional and owner headers are signed too.
    const authorization = headers["authorization"] ?? "";
    expect(authorization).toContain(`Credential=${PROVIDED_KEY_ID}/`);
    expect(authorization).toMatch(/SignedHeaders=[^,]*if-none-match/);
    expect(authorization).toMatch(/SignedHeaders=[^,]*x-amz-checksum-sha256/);
    expect(authorization).toMatch(
      /SignedHeaders=[^,]*x-amz-expected-bucket-owner/,
    );
    expect(request?.body.equals(CONTENT)).toBe(true);
  });

  it.each([
    [412, "PreconditionFailed", "exists"],
    [409, "ConditionalRequestConflict", "conflict"],
    [400, "BadDigest", "content-changed"],
    [403, "AccessDenied", "access-denied"],
  ])(
    "parses HTTP %i %s as a definite rejection",
    async (statusCode, code, reason) => {
      const { client, requests } = offlineWriter(() => ({
        statusCode,
        headers: { "content-type": "application/xml" },
        body: XML_ERROR(code),
      }));
      await expect(
        uploadObject(client, syntheticConfig, "k.pdf", file),
      ).resolves.toMatchObject({
        status: "rejected",
        reason,
      });
      expect(requests).toHaveLength(1);
    },
  );

  it.each([
    [500, "InternalError"],
    [503, "SlowDown"],
  ])(
    "sends HTTP %i %s exactly once and reports an uncertain outcome",
    async (statusCode, code) => {
      const { client, requests } = offlineWriter(() => ({
        statusCode,
        headers: { "content-type": "application/xml" },
        body: XML_ERROR(code),
      }));
      const outcome = await uploadObject(
        client,
        syntheticConfig,
        "k.pdf",
        file,
      );
      expect(outcome.status).toBe("uncertain");
      expect(requests).toHaveLength(1);
    },
  );

  it("sends a request that fails in transit exactly once and reports an uncertain outcome", async () => {
    const { client, requests } = offlineWriter(() => ({
      statusCode: 0,
      error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    }));
    const outcome = await uploadObject(client, syntheticConfig, "k.pdf", file);
    expect(outcome.status).toBe("uncertain");
    expect(requests).toHaveLength(1);
  });

  it("is never retried: the SDK refuses to retry a stream body, and the upload client allows one attempt", async () => {
    // Even with the SDK default of 3 attempts, a failed stream upload is not resent.
    const defaults = offlineWriter(
      () => ({
        statusCode: 500,
        headers: { "content-type": "application/xml" },
        body: XML_ERROR("InternalError"),
      }),
      3,
    );
    await uploadObject(defaults.client, syntheticConfig, "k.pdf", file);
    expect(defaults.requests).toHaveLength(1);
    // The upload client additionally sets maxAttempts to 1.
    const single = offlineWriter(() => ({ statusCode: 200 }));
    await expect(single.client.config.maxAttempts()).resolves.toBe(1);
  });

  it("prints no SDK diagnostics to the console when an upload fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { client } = offlineWriter(() => ({
        statusCode: 412,
        headers: { "content-type": "application/xml" },
        body: XML_ERROR("PreconditionFailed"),
      }));
      await uploadObject(client, syntheticConfig, "k.pdf", file);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("credential continuity from STS to PutObject", () => {
  it("signs the STS check and the upload with the same snapshot while the provider rotates", async () => {
    // Like a refreshing SSO provider: every call returns new credentials.
    let calls = 0;
    const rotating = (async () => {
      calls += 1;
      return {
        accessKeyId: `SYNTHETIC-ROTATING-KEY-${calls}`,
        secretAccessKey: `synthetic-secret-${calls}`,
        sessionToken: `synthetic-token-${calls}`,
        expiration: new Date(Date.now() + 3_600_000),
      };
    }) as unknown as CredentialProvider;

    const stsAuthorizations: string[] = [];
    const arn = `arn:aws:sts::${syntheticConfig.accountId}:assumed-role/AWSReservedSSO_${syntheticConfig.permissionSet}_0123456789abcdef/user@example.com`;
    const xml = `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>${arn}</Arn><UserId>AROAEXAMPLE:user@example.com</UserId><Account>${syntheticConfig.accountId}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>00000000-0000-0000-0000-000000000000</RequestId></ResponseMetadata></GetCallerIdentityResponse>`;
    const deps: AuthDependencies = {
      createCredentials: () => {
        throw new Error("no new provider expected");
      },
      getCallerIdentity: (config, credentials) =>
        fetchCallerIdentity(config, credentials, (c, cr) => {
          const client = createStsClient(c, cr);
          client.middlewareStack.add(
            () => async (args) => {
              const request = args.request as {
                headers: Record<string, string>;
              };
              stsAuthorizations.push(request.headers["authorization"] ?? "");
              return {
                response: {
                  statusCode: 200,
                  headers: { "content-type": "text/xml" },
                  body: Readable.from([Buffer.from(xml)]),
                },
              } as never;
            },
            { step: "deserialize", priority: "low", name: "offlineSts" },
          );
          return client;
        }),
      isInteractive: () => false,
      confirmLogin: async () => false,
      runLogin: async () => ({ status: "cancelled" }),
      notify: () => {},
    };

    const authorization = await authorizeWrite(syntheticConfig, rotating, deps);
    expect(authorization.status).toBe("verified");
    if (authorization.status !== "verified") return;

    // Something else resolves the original provider in between (as a
    // refresh would): the upload must not pick up those credentials.
    await rotating();
    await rotating();

    const writer = createS3Client(syntheticConfig, authorization.credentials, {
      maxAttempts: 1,
    });
    const requests: Captured[] = [];
    writer.middlewareStack.add(
      () => async (args) => {
        const request = args.request as Captured & { body: unknown };
        requests.push({
          method: request.method,
          hostname: request.hostname,
          path: request.path,
          headers: { ...request.headers },
          body: await drain(request.body),
        });
        return {
          response: { statusCode: 200, headers: {}, body: Readable.from([]) },
        } as never;
      },
      { step: "deserialize", priority: "low", name: "offlinePut" },
    );
    const outcome = await uploadObject(writer, syntheticConfig, "k.pdf", file);
    expect(outcome.status).toBe("uploaded");

    expect(stsAuthorizations).toHaveLength(1);
    expect(stsAuthorizations[0]).toContain(
      "Credential=SYNTHETIC-ROTATING-KEY-1/",
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers["authorization"]).toContain(
      "Credential=SYNTHETIC-ROTATING-KEY-1/",
    );
    expect(requests[0]?.headers["x-amz-security-token"]).toBe(
      "synthetic-token-1",
    );
    expect(calls).toBe(3);
  });
});

describe("aborting an in-flight PutObject (pinned SDK, local server)", () => {
  it("rejects promptly and is reported as uncertain, never as uploaded", async () => {
    const { createServer } = await import("node:http");
    const { S3Client } = await import("@aws-sdk/client-s3");
    let received!: () => void;
    const requestArrived = new Promise<void>((resolve) => {
      received = resolve;
    });
    // Accepts the request and never answers, like a stalled network.
    const server = createServer(() => received());
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as { port: number };
    const client = new S3Client({
      region: syntheticConfig.region,
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      credentials: providedCredentials,
      maxAttempts: 1,
    });
    try {
      const controller = new AbortController();
      const pending = uploadObject(
        client,
        syntheticConfig,
        "legal/report.pdf",
        file,
        controller.signal,
      );
      await requestArrived;
      controller.abort();
      const outcome = await pending;
      expect(outcome.status).toBe("uncertain");
      expect(outcome.status === "uncertain" && outcome.message).toContain(
        "The upload outcome is unknown: no response from Amazon S3",
      );
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("network idle timeouts on the S3 client (local server)", () => {
  it("ends a PutObject that never gets an answer as an uncertain outcome", async () => {
    const { createServer } = await import("node:http");
    let requests = 0;
    // Reads the whole body, then never answers.
    const server = createServer((request) => {
      requests += 1;
      request.resume();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as { port: number };
    const client = createS3Client(syntheticConfig, providedCredentials, {
      maxAttempts: 1,
      timeoutsMs: { connection: 2000, socket: 300 },
    });
    // After signing, send the request to the local server instead of AWS.
    client.middlewareStack.add(
      (next) => async (args) => {
        const request = args.request as {
          protocol: string;
          hostname: string;
          port?: number;
        };
        request.protocol = "http:";
        request.hostname = "127.0.0.1";
        request.port = port;
        return next(args);
      },
      { step: "finalizeRequest", priority: "low", name: "toLocalServer" },
    );
    try {
      const started = Date.now();
      const outcome = await uploadObject(
        client,
        syntheticConfig,
        "legal/report.pdf",
        file,
      );
      expect(outcome.status).toBe("uncertain");
      expect(Date.now() - started).toBeLessThan(5000);
      expect(requests).toBe(1);
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses 10 s connection and 60 s idle socket timeouts by default", async () => {
    const client = createS3Client(syntheticConfig, providedCredentials);
    const handler = client.config.requestHandler as unknown as {
      configProvider: Promise<{
        connectionTimeout?: number;
        socketTimeout?: number;
      }>;
    };
    await expect(handler.configProvider).resolves.toMatchObject({
      connectionTimeout: 10_000,
      socketTimeout: 60_000,
    });
    client.destroy();
  });
});

describe("local read error through the real HTTP transport", () => {
  // A loopback server and the SDK's own request handler, so the body is piped
  // into a real socket. The server never answers: only the abort can end the
  // request.
  async function loopback(onData: () => void = () => {}) {
    const seen = { requests: 0, bytes: 0 };
    let closed: () => void = () => {};
    const connectionClosed = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const server = createServer((request) => {
      seen.requests += 1;
      request.on("error", () => {});
      request.socket.once("close", () => closed());
      request.on("data", (chunk: Buffer) => {
        seen.bytes += chunk.length;
        onData();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const client = new S3Client({
      region: syntheticConfig.region,
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      forcePathStyle: true,
      credentials: providedCredentials,
      maxAttempts: 1,
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      },
    });
    const close = () => {
      client.destroy();
      server.closeAllConnections();
      server.close();
    };
    return { client, seen, connectionClosed, close };
  }

  it("aborts a partly sent request and reports an uncertain outcome", async () => {
    let body: Readable | undefined;
    const server = await loopback(() =>
      body?.destroy(Object.assign(new Error("x"), { code: "EIO" })),
    );
    try {
      const outcome = await uploadObject(
        server.client,
        syntheticConfig,
        "k.pdf",
        {
          size: 1024 * 1024,
          contentType: file.contentType,
          sha256: file.sha256,
          createReadStream: () => {
            body = new Readable({ read() {} });
            body.push(Buffer.alloc(64 * 1024));
            return body;
          },
        },
      );
      expect(outcome.status).toBe("uncertain");
      expect(JSON.stringify(outcome)).toContain("local file could not be read");
      await server.connectionClosed;
      expect(server.seen.requests).toBe(1);
      expect(server.seen.bytes).toBeGreaterThan(0);
    } finally {
      server.close();
    }
  });

  it("survives a real file system read error and leaves the handle closable", async () => {
    const server = await loopback();
    // Reading a directory handle fails with EISDIR.
    const handle = await open(dir, "r");
    try {
      const outcome = await uploadObject(
        server.client,
        syntheticConfig,
        "k.pdf",
        {
          size: 1024,
          contentType: file.contentType,
          sha256: file.sha256,
          createReadStream: () => handle.createReadStream({ autoClose: false }),
        },
      );
      expect(outcome.status).toBe("uncertain");
      expect(JSON.stringify(outcome)).toContain("local file could not be read");
    } finally {
      await handle.close();
      server.close();
    }
  });
});
