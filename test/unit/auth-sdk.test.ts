/**
 * Runs the pinned AWS SDK against a synthetic, temporary home directory.
 * Nothing here reaches the network: every HTTP request is answered or
 * rejected in-process, and the real ~/.aws directory is never read.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { GetCallerIdentityCommand, type STSClient } from "@aws-sdk/client-sts";
import { fromSSO } from "@aws-sdk/credential-providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  classifyAwsError,
  createSsoCredentialProvider,
  createStsClient,
  fetchCallerIdentity,
  type CredentialProvider,
} from "../../src/auth.ts";
import type { AppConfig } from "../../src/config.ts";
import { syntheticConfig } from "../fixtures.ts";

const START_URL = "https://example.invalid/start";
const SESSION = "example-session";
const PROFILE = syntheticConfig.profile;

// Obviously fake placeholders; not shaped like real AWS keys.
const AMBIENT_KEY_ID = "SYNTHETIC-AMBIENT-KEY-ID";
const PROVIDED_KEY_ID = "SYNTHETIC-PROVIDED-KEY-ID";
const providedCredentials = async () => ({
  accessKeyId: PROVIDED_KEY_ID,
  secretAccessKey: "synthetic-provided-value",
  sessionToken: "synthetic-provided-session",
});

let home: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bb-upload-sdk-"));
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
});

afterEach(() => {
  process.env = { ...savedEnv };
  rmSync(home, { recursive: true, force: true });
});

function writeAwsConfig(text: string) {
  writeFileSync(join(home, ".aws", "config"), text);
}

const LEGACY_PROFILE = `[profile ${PROFILE}]
sso_start_url = ${START_URL}
sso_region = us-west-2
sso_account_id = ${syntheticConfig.accountId}
sso_role_name = ${syntheticConfig.permissionSet}
region = us-west-2
`;

const SESSION_PROFILE = `[profile ${PROFILE}]
sso_session = ${SESSION}
sso_account_id = ${syntheticConfig.accountId}
sso_role_name = ${syntheticConfig.permissionSet}
region = us-west-2

[sso-session ${SESSION}]
sso_start_url = ${START_URL}
sso_region = us-west-2
`;

/** Writes a synthetic token into the temporary home's cache, where the SDK looks for it. */
function writeToken(cacheId: string, token: Record<string, unknown>) {
  const name = createHash("sha1").update(cacheId).digest("hex");
  writeFileSync(
    join(home, ".aws", "sso", "cache", `${name}.json`),
    JSON.stringify(token),
  );
}

const PAST = new Date(Date.now() - 3_600_000).toISOString();
const FUTURE = new Date(Date.now() + 3_600_000).toISOString();

/** Rejects any HTTP request, so an unexpected network attempt fails the test. */
const refuseNetwork = {
  handle: () => Promise.reject(new Error("unexpected network request in test")),
};

function respond(
  statusCode: number,
  headers: Record<string, string>,
  body: string,
) {
  return {
    handle: async () => ({
      response: {
        statusCode,
        headers,
        body: Readable.from([Buffer.from(body)]),
      },
    }),
  };
}

async function providerFailure(
  clientConfig: Record<string, unknown> = { requestHandler: refuseNetwork },
): Promise<unknown> {
  const provider = fromSSO({
    profile: PROFILE,
    clientConfig: {
      ignoreConfiguredEndpointUrls: true,
      maxAttempts: 1,
      ...clientConfig,
    },
  });
  return provider().then(
    () => {
      throw new Error("expected the provider to fail");
    },
    (error: unknown) => error,
  );
}

describe("SSO provider errors from the installed SDK", () => {
  it.each([
    ["legacy profile, no token", LEGACY_PROFILE, () => {}],
    [
      "legacy profile, expired token",
      LEGACY_PROFILE,
      () =>
        writeToken(START_URL, { accessToken: "synthetic", expiresAt: PAST }),
    ],
    [
      "legacy profile, malformed token",
      LEGACY_PROFILE,
      () => writeToken(START_URL, { expiresAt: FUTURE }),
    ],
    ["sso-session profile, no token", SESSION_PROFILE, () => {}],
    [
      "sso-session profile, expired token without refresh fields",
      SESSION_PROFILE,
      () => writeToken(SESSION, { accessToken: "synthetic", expiresAt: PAST }),
    ],
  ])("classifies %s as a session condition", async (_label, config, setup) => {
    writeAwsConfig(config);
    setup();
    const error = await providerFailure();
    expect((error as Error).name).toBe("CredentialsProviderError");
    expect(classifyAwsError(error)).toBe("session");
  });

  it.each([
    ["a missing profile", "[profile someone-else]\nregion = us-west-2\n"],
    ["a non-SSO profile", `[profile ${PROFILE}]\nregion = us-west-2\n`],
    [
      "an incomplete SSO profile",
      `[profile ${PROFILE}]\nsso_start_url = ${START_URL}\n`,
    ],
  ])("classifies %s as a profile problem", async (_label, config) => {
    writeAwsConfig(config);
    expect(classifyAwsError(await providerFailure())).toBe("profile");
  });

  it("fails closed when the sso-session section is missing", async () => {
    writeAwsConfig(
      `[profile ${PROFILE}]\nsso_session = ${SESSION}\nsso_account_id = 111111111111\nsso_role_name = x\n`,
    );
    expect(classifyAwsError(await providerFailure())).toBe("unknown");
  });

  describe("with a valid token, GetRoleCredentials answered in-process", () => {
    beforeEach(() => {
      writeAwsConfig(LEGACY_PROFILE);
      writeToken(START_URL, { accessToken: "synthetic", expiresAt: FUTURE });
    });

    it("classifies UnauthorizedException as a session condition", async () => {
      const error = await providerFailure({
        requestHandler: respond(
          401,
          {
            "content-type": "application/json",
            "x-amzn-errortype": "UnauthorizedException",
          },
          '{"message":"Session token not found or invalid"}',
        ),
      });
      expect((error as Error).message).toMatch(/^UnauthorizedException: /);
      expect(classifyAwsError(error)).toBe("session");
    });

    it("classifies ForbiddenException as access denied", async () => {
      const error = await providerFailure({
        requestHandler: respond(
          403,
          {
            "content-type": "application/json",
            "x-amzn-errortype": "ForbiddenException",
          },
          '{"message":"No access"}',
        ),
      });
      expect(classifyAwsError(error)).toBe("access-denied");
    });

    it("classifies a DNS failure as a network error", async () => {
      const error = await providerFailure({
        requestHandler: {
          handle: () =>
            Promise.reject(
              Object.assign(
                new Error("getaddrinfo ENOTFOUND portal.sso.example.invalid"),
                {
                  code: "ENOTFOUND",
                },
              ),
            ),
        },
      });
      expect(classifyAwsError(error)).toBe("network");
    });

    it("classifies a server error as unknown", async () => {
      const error = await providerFailure({
        requestHandler: respond(
          500,
          {
            "content-type": "application/json",
            "x-amzn-errortype": "InternalServerError",
          },
          "{}",
        ),
      });
      expect(classifyAwsError(error)).toBe("unknown");
    });
  });
});

/** Captures the signed STS request and stops before it is sent. */
function captureSignedRequest(client: STSClient) {
  const captured: { headers?: Record<string, string>; hostname?: string } = {};
  client.middlewareStack.add(
    () => async (args) => {
      const request = args.request as {
        headers: Record<string, string>;
        hostname: string;
      };
      captured.headers = request.headers;
      captured.hostname = request.hostname;
      throw Object.assign(new Error("request captured"), {
        name: "CapturedRequest",
      });
    },
    { step: "deserialize", priority: "low", name: "captureSignedRequest" },
  );
  return captured;
}

/** Answers the STS request in-process with a synthetic HTTP response. */
function fakeStsClient(statusCode: number, xml: string) {
  return (
    config: Pick<AppConfig, "profile" | "region">,
    credentials: CredentialProvider,
  ) => {
    const client = createStsClient(config, credentials);
    client.middlewareStack.add(
      () => async () =>
        ({
          response: {
            statusCode,
            headers: { "content-type": "text/xml" },
            body: Readable.from([Buffer.from(xml)]),
          },
        }) as never,
      { step: "deserialize", priority: "low", name: "fakeResponse" },
    );
    return client;
  };
}

describe("credential isolation", () => {
  beforeEach(() => {
    process.env["AWS_ACCESS_KEY_ID"] = AMBIENT_KEY_ID;
    process.env["AWS_SECRET_ACCESS_KEY"] = "synthetic-ambient-value";
    process.env["AWS_SESSION_TOKEN"] = "synthetic-ambient-session";
    process.env["AWS_PROFILE"] = "ambient-profile";
    process.env["AWS_REGION"] = "eu-west-1";
    process.env["AWS_ENDPOINT_URL"] = "https://ambient.example.invalid";
    process.env["AWS_ENDPOINT_URL_STS"] = "https://ambient-sts.example.invalid";
  });

  it("signs with the configured provider, region and endpoint, ignoring ambient settings", async () => {
    const client = createStsClient(syntheticConfig, providedCredentials);
    const captured = captureSignedRequest(client);
    await expect(
      client.send(new GetCallerIdentityCommand({})),
    ).rejects.toMatchObject({
      name: "CapturedRequest",
    });
    const authorization = captured.headers?.["authorization"] ?? "";
    expect(authorization).toContain(`Credential=${PROVIDED_KEY_ID}/`);
    expect(authorization).toContain("/us-west-2/sts/aws4_request");
    expect(authorization).not.toContain(AMBIENT_KEY_ID);
    expect(captured.headers?.["x-amz-security-token"]).toBe(
      "synthetic-provided-session",
    );
    expect(captured.hostname).toBe("sts.us-west-2.amazonaws.com");
    client.destroy();
  });

  it("does not fall back to ambient credentials when the SSO session is missing", async () => {
    writeAwsConfig(LEGACY_PROFILE);
    const client = createStsClient(
      syntheticConfig,
      createSsoCredentialProvider(PROFILE),
    );
    const captured = captureSignedRequest(client);
    const error = await client
      .send(new GetCallerIdentityCommand({}))
      .catch((e: unknown) => e);
    expect(captured.headers).toBeUndefined();
    expect(classifyAwsError(error)).toBe("session");
    client.destroy();
  });

  it("uses the configured profile, not AWS_PROFILE", async () => {
    writeAwsConfig(`[profile ambient-profile]\nregion = us-west-2\n`);
    const error = await createSsoCredentialProvider(PROFILE)().catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toBe(`Profile ${PROFILE} was not found.`);
  });

  it("parses a GetCallerIdentity response through the real client", async () => {
    const arn = `arn:aws:sts::${syntheticConfig.accountId}:assumed-role/AWSReservedSSO_${syntheticConfig.permissionSet}_0123456789abcdef/user@example.com`;
    const xml = `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>${arn}</Arn><UserId>AROAEXAMPLE:user@example.com</UserId><Account>${syntheticConfig.accountId}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>00000000-0000-0000-0000-000000000000</RequestId></ResponseMetadata></GetCallerIdentityResponse>`;
    const identity = await fetchCallerIdentity(
      syntheticConfig,
      providedCredentials,
      fakeStsClient(200, xml),
    );
    expect(identity).toEqual({ account: syntheticConfig.accountId, arn });
  });

  it("names an STS AccessDenied error by its code", async () => {
    const xml = `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>synthetic</Message></Error><RequestId>0</RequestId></ErrorResponse>`;
    const error = await fetchCallerIdentity(
      syntheticConfig,
      providedCredentials,
      fakeStsClient(403, xml),
    ).catch((e: unknown) => e);
    expect((error as Error).name).toBe("AccessDenied");
    expect(classifyAwsError(error)).toBe("access-denied");
  });
});
