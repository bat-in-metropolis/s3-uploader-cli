import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  AuthError,
  authenticate,
  authorizeWrite,
  classifyAwsError,
  MIN_WRITE_VALIDITY_MS,
  fetchCallerIdentity,
  isPermissionSetRole,
  parseAssumedRoleArn,
  runSsoLogin,
  safeErrorLabel,
  verifyIdentity,
  type AuthDependencies,
  type CallerIdentity,
  type CredentialProvider,
  type SsoLoginResult,
  type StsLike,
} from "../../src/auth.ts";
import { InterruptedError } from "../../src/terminal.ts";
import { syntheticConfig } from "../fixtures.ts";

const SUFFIX = "0123456789abcdef";
const ROLE = `AWSReservedSSO_${syntheticConfig.permissionSet}_${SUFFIX}`;
const ARN = `arn:aws:sts::${syntheticConfig.accountId}:assumed-role/${ROLE}/user@example.com`;
const IDENTITY: CallerIdentity = {
  account: syntheticConfig.accountId,
  arn: ARN,
};

/** A credential provider stand-in; tests compare these by object identity. */
function fakeProvider(accessKeyId: string): CredentialProvider {
  return (async () => ({
    accessKeyId,
    secretAccessKey: "synthetic-value",
  })) as unknown as CredentialProvider;
}

function providerError(
  message: string,
  name = "CredentialsProviderError",
): Error {
  return Object.assign(new Error(message), { name });
}

describe("parseAssumedRoleArn", () => {
  it("parses an assumed-role ARN without retaining the session name", () => {
    const parsed = parseAssumedRoleArn(ARN);
    expect(parsed).toEqual({
      partition: "aws",
      accountId: syntheticConfig.accountId,
      roleName: ROLE,
    });
    expect(JSON.stringify(parsed)).not.toContain("user@example.com");
  });

  it.each([
    [
      "a one-character session",
      `arn:aws:sts::111111111111:assumed-role/${ROLE}/u`,
    ],
    [
      "a session with a space",
      `arn:aws:sts::111111111111:assumed-role/${ROLE}/a b`,
    ],
    [
      "a session with a slash",
      `arn:aws:sts::111111111111:assumed-role/${ROLE}/a/b`,
    ],
    [
      "a session over 64 characters",
      `arn:aws:sts::111111111111:assumed-role/${ROLE}/${"a".repeat(65)}`,
    ],
  ])("still format-checks the session segment: rejects %s", (_label, arn) => {
    expect(parseAssumedRoleArn(arn)).toBeUndefined();
  });

  it.each([
    ["an IAM role ARN", `arn:aws:iam::111111111111:role/${ROLE}`],
    ["an IAM user ARN", "arn:aws:iam::111111111111:user/example"],
    [
      "a role path",
      `arn:aws:sts::111111111111:assumed-role/aws-reserved/${ROLE}/user`,
    ],
    ["a missing session", `arn:aws:sts::111111111111:assumed-role/${ROLE}`],
    ["a short account", `arn:aws:sts::11111111111:assumed-role/${ROLE}/user`],
    [
      "a region",
      `arn:aws:sts:us-west-2:111111111111:assumed-role/${ROLE}/user`,
    ],
    [
      "a non-aws partition",
      `arn:example:sts::111111111111:assumed-role/${ROLE}/user`,
    ],
    ["trailing text", `${ARN} `],
    ["leading text", ` ${ARN}`],
    ["an empty string", ""],
  ])("rejects %s", (_label, arn) => {
    expect(parseAssumedRoleArn(arn)).toBeUndefined();
  });

  it("accepts other AWS partitions", () => {
    expect(
      parseAssumedRoleArn(
        `arn:aws-us-gov:sts::111111111111:assumed-role/${ROLE}/user`,
      )?.partition,
    ).toBe("aws-us-gov");
  });
});

describe("isPermissionSetRole", () => {
  it("matches the exact Identity Center role", () => {
    expect(isPermissionSetRole(ROLE, syntheticConfig.permissionSet)).toBe(true);
  });

  it("matches permission set names containing underscores", () => {
    expect(
      isPermissionSetRole(
        `AWSReservedSSO_Doc_Upload_Team_${SUFFIX}`,
        "Doc_Upload_Team",
      ),
    ).toBe(true);
  });

  it.each([
    [
      "a longer permission set with the same start",
      `AWSReservedSSO_Doc_Upload_${SUFFIX}`,
      "Doc",
    ],
    ["a shorter permission set", `AWSReservedSSO_Doc_${SUFFIX}`, "Doc_Upload"],
    [
      "a hex-looking extra segment",
      `AWSReservedSSO_Doc_abcdef_${SUFFIX}`,
      "Doc",
    ],
    [
      "a different case",
      `AWSReservedSSO_exampleuploader_${SUFFIX}`,
      "ExampleUploader",
    ],
    [
      "a non-SSO role with the same name",
      `ExampleUploader_${SUFFIX}`,
      "ExampleUploader",
    ],
    [
      "a prefixed lookalike",
      `XAWSReservedSSO_ExampleUploader_${SUFFIX}`,
      "ExampleUploader",
    ],
    ["a missing suffix", "AWSReservedSSO_ExampleUploader", "ExampleUploader"],
    ["an empty suffix", "AWSReservedSSO_ExampleUploader_", "ExampleUploader"],
    [
      "a short suffix",
      "AWSReservedSSO_ExampleUploader_0123456789abcde",
      "ExampleUploader",
    ],
    [
      "a long suffix",
      `AWSReservedSSO_ExampleUploader_${SUFFIX}0`,
      "ExampleUploader",
    ],
    [
      "an uppercase suffix",
      "AWSReservedSSO_ExampleUploader_0123456789ABCDEF",
      "ExampleUploader",
    ],
    [
      "a non-hex suffix",
      "AWSReservedSSO_ExampleUploader_0123456789abcdeg",
      "ExampleUploader",
    ],
  ])("rejects %s", (_label, role, permissionSet) => {
    expect(isPermissionSetRole(role, permissionSet)).toBe(false);
  });
});

describe("verifyIdentity", () => {
  it("returns only the verified account and permission set", () => {
    const verified = verifyIdentity(IDENTITY, syntheticConfig);
    expect(verified).toStrictEqual({
      accountId: syntheticConfig.accountId,
      permissionSet: syntheticConfig.permissionSet,
    });
    expect(JSON.stringify(verified)).not.toContain("user@example.com");
    expect(JSON.stringify(verified)).not.toContain(SUFFIX);
  });

  it("ignores a session name that imitates the expected role", () => {
    const arn = `arn:aws:sts::111111111111:assumed-role/AWSReservedSSO_Other_${SUFFIX}/${ROLE}`;
    expect(() =>
      verifyIdentity({ account: "111111111111", arn }, syntheticConfig),
    ).toThrow(/does not belong to the configured permission set/);
  });

  it("rejects a mismatched STS account", () => {
    expect(() =>
      verifyIdentity({ account: "333333333333", arn: ARN }, syntheticConfig),
    ).toThrow(/account does not match/);
  });

  it("rejects a mismatched account inside the ARN", () => {
    const arn = ARN.replace(syntheticConfig.accountId, "333333333333");
    expect(() =>
      verifyIdentity(
        { account: syntheticConfig.accountId, arn },
        syntheticConfig,
      ),
    ).toThrow(/account does not match/);
  });

  it("rejects an ARN account that differs from the STS account even when one matches", () => {
    const arn = ARN.replace(syntheticConfig.accountId, "333333333333");
    expect(() =>
      verifyIdentity({ account: "333333333333", arn }, syntheticConfig),
    ).toThrow(AuthError);
  });

  it("rejects a malformed ARN", () => {
    const error = captureAuthError(() =>
      verifyIdentity(
        { account: syntheticConfig.accountId, arn: "not-an-arn" },
        syntheticConfig,
      ),
    );
    expect(error.kind).toBe("identity");
  });

  it("does not print the observed account or role", () => {
    const arn = `arn:aws:sts::333333333333:assumed-role/AWSReservedSSO_Other_${SUFFIX}/someone`;
    const error = captureAuthError(() =>
      verifyIdentity({ account: "333333333333", arn }, syntheticConfig),
    );
    expect(error.message).not.toContain("333333333333");
    expect(error.message).not.toContain("Other");
  });
});

describe("classifyAwsError", () => {
  it.each([
    "The SSO session associated with this profile is invalid. To refresh this SSO session run aws sso login with the corresponding profile.",
    "The SSO session associated with this profile has expired. To refresh this SSO session run aws sso login with the corresponding profile.",
    "The SSO token has expired and could not be refreshed. Token is expired.",
    "The SSO session token associated with profile=example-sso was not found or is invalid. To refresh this SSO session run 'aws sso login' with the corresponding profile.",
    "Token is expired. To refresh this SSO session run 'aws sso login' with the corresponding profile.",
    "Value not present for 'clientId' in SSO Token. Cannot refresh. To refresh this SSO session run 'aws sso login' with the corresponding profile.",
    "UnauthorizedException: Session token not found or invalid",
  ])("recognises session condition: %s", (message) => {
    expect(classifyAwsError(providerError(message))).toBe("session");
  });

  it.each([
    "Profile example-sso was not found.",
    "Profile example-sso is not configured with SSO credentials.",
    'Profile is configured with invalid SSO credentials. Required parameters "sso_account_id"',
    "Conflicting SSO region configurations in profile example-sso and sso-session example",
    "Sso session 'example' could not be found in shared credentials file.",
  ])("recognises profile problem: %s", (message) => {
    expect(classifyAwsError(providerError(message))).toBe("profile");
  });

  it("treats SSO ForbiddenException as access denied, not a session problem", () => {
    expect(
      classifyAwsError(providerError("ForbiddenException: No access")),
    ).toBe("access-denied");
  });

  it.each(["AccessDenied", "AccessDeniedException"])(
    "treats %s as access denied",
    (name) => {
      expect(
        classifyAwsError(Object.assign(new Error("denied"), { name })),
      ).toBe("access-denied");
    },
  );

  it.each([
    Object.assign(new Error("getaddrinfo ENOTFOUND sts.example"), {
      code: "ENOTFOUND",
    }),
    Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    Object.assign(new Error("socket timed out"), { name: "TimeoutError" }),
    providerError("Error: getaddrinfo ENOTFOUND portal.sso.example"),
    providerError("TimeoutError: the request socket timed out"),
  ])("treats connectivity failures as network errors (%#)", (error) => {
    expect(classifyAwsError(error)).toBe("network");
  });

  it.each([
    providerError("SSO returns an invalid temporary credential."),
    providerError("Could not load credentials from any providers"),
    providerError("Something new in a future SDK"),
    providerError("ExpiredTokenException: anything"),
    Object.assign(new Error("expired"), { name: "ExpiredToken" }),
    Object.assign(new Error("bad"), { name: "InvalidClientTokenId" }),
    new TypeError("Cannot read properties of undefined"),
    new Error("The SSO session associated with this profile has expired."),
    "a string",
    null,
    undefined,
  ])("fails closed on unrecognised errors (%#)", (error) => {
    expect(classifyAwsError(error)).toBe("unknown");
  });
});

describe("safeErrorLabel", () => {
  it("returns the error name only", () => {
    expect(
      safeErrorLabel(
        Object.assign(new Error("secret detail"), { name: "AccessDenied" }),
      ),
    ).toBe("AccessDenied");
  });

  it.each([null, "text", { name: "has spaces and: detail" }, { name: 42 }])(
    "falls back to Error for %j",
    (value) => {
      expect(safeErrorLabel(value)).toBe("Error");
    },
  );
});

describe("fetchCallerIdentity", () => {
  const PROVIDER = fakeProvider("SYNTHETIC-KEY-A");

  function fakeClient(send: StsLike["send"]) {
    const client = { send: vi.fn(send), destroy: vi.fn() };
    return { client, makeClient: vi.fn(() => client) };
  }

  it("returns the account and ARN, then destroys the client", async () => {
    const { client, makeClient } = fakeClient(async () => ({
      Account: syntheticConfig.accountId,
      Arn: ARN,
      UserId: "AROAEXAMPLE:user@example.com",
      $metadata: {},
    }));
    await expect(
      fetchCallerIdentity(syntheticConfig, PROVIDER, makeClient),
    ).resolves.toEqual(IDENTITY);
    expect(makeClient).toHaveBeenCalledWith(syntheticConfig, PROVIDER);
    expect(client.destroy).toHaveBeenCalledOnce();
  });

  it("rejects an incomplete response", async () => {
    const { makeClient } = fakeClient(async () => ({
      Account: "111111111111",
      $metadata: {},
    }));
    await expect(
      fetchCallerIdentity(syntheticConfig, PROVIDER, makeClient),
    ).rejects.toMatchObject({
      kind: "identity",
    });
  });

  it("destroys the client when the request fails", async () => {
    const failure = providerError("Token is expired.");
    const { client, makeClient } = fakeClient(() => Promise.reject(failure));
    await expect(
      fetchCallerIdentity(syntheticConfig, PROVIDER, makeClient),
    ).rejects.toBe(failure);
    expect(client.destroy).toHaveBeenCalledOnce();
  });
});

describe("authenticate", () => {
  const SESSION_ERROR = providerError(
    "The SSO session associated with this profile has expired. To refresh this SSO session run aws sso login with the corresponding profile.",
  );

  function deps(
    identities: (CallerIdentity | Error)[],
    overrides: Partial<AuthDependencies> = {},
  ) {
    const queue = [...identities];
    const notices: string[] = [];
    const providers: CredentialProvider[] = [];
    const d = {
      createCredentials: vi.fn<AuthDependencies["createCredentials"]>(() => {
        const provider = fakeProvider(`SYNTHETIC-KEY-${providers.length + 1}`);
        providers.push(provider);
        return provider;
      }),
      getCallerIdentity: vi.fn<AuthDependencies["getCallerIdentity"]>(
        async () => {
          const next = queue.shift();
          if (next === undefined) throw new Error("unexpected call");
          if (next instanceof Error) throw next;
          return next;
        },
      ),
      isInteractive: vi.fn(() => true),
      confirmLogin: vi.fn(async () => true),
      runLogin: vi.fn(async (): Promise<SsoLoginResult> => ({
        status: "succeeded",
      })),
      notify: vi.fn((text: string) => {
        notices.push(text);
      }),
      ...overrides,
    };
    return { d, notices, providers };
  }

  it("reuses a valid session without prompting", async () => {
    const { d, providers } = deps([IDENTITY]);
    const session = await authenticate(syntheticConfig, d);
    expect(session.identity).toStrictEqual({
      accountId: syntheticConfig.accountId,
      permissionSet: syntheticConfig.permissionSet,
    });
    expect(d.getCallerIdentity).toHaveBeenCalledOnce();
    expect(d.confirmLogin).not.toHaveBeenCalled();
    expect(d.runLogin).not.toHaveBeenCalled();
    // The provider that passed verification is the one handed back for S3.
    expect(d.createCredentials).toHaveBeenCalledExactlyOnceWith("example-sso");
    expect(d.getCallerIdentity).toHaveBeenCalledWith(
      syntheticConfig,
      providers[0],
    );
    expect(session.credentials).toBe(providers[0]);
  });

  it("returns the renewed provider, never the one that failed", async () => {
    const { d, providers } = deps([SESSION_ERROR, IDENTITY]);
    const session = await authenticate(syntheticConfig, d);
    expect(providers).toHaveLength(2);
    expect(d.getCallerIdentity).toHaveBeenNthCalledWith(
      1,
      syntheticConfig,
      providers[0],
    );
    expect(d.getCallerIdentity).toHaveBeenNthCalledWith(
      2,
      syntheticConfig,
      providers[1],
    );
    expect(session.credentials).toBe(providers[1]);
    expect(session.credentials).not.toBe(providers[0]);
  });

  it("renews an expired session with consent and retries with a fresh lookup", async () => {
    const { d, notices } = deps([SESSION_ERROR, IDENTITY]);
    await expect(authenticate(syntheticConfig, d)).resolves.toMatchObject({
      identity: { accountId: syntheticConfig.accountId },
    });
    expect(d.confirmLogin).toHaveBeenCalledWith(
      'Run "aws sso login --profile example-sso" now?',
    );
    expect(d.runLogin).toHaveBeenCalledWith("example-sso");
    expect(d.getCallerIdentity).toHaveBeenCalledTimes(2);
    expect(notices.join("")).toContain("missing or expired");
  });

  it("still verifies the identity after renewal", async () => {
    const { d } = deps([SESSION_ERROR, { account: "333333333333", arn: ARN }]);
    await expect(authenticate(syntheticConfig, d)).rejects.toMatchObject({
      kind: "identity",
    });
  });

  it("does not prompt a second time when the session is still invalid", async () => {
    const { d } = deps([SESSION_ERROR, SESSION_ERROR]);
    const error = await authenticate(syntheticConfig, d).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ kind: "session" });
    expect((error as Error).message).toContain(
      "still not valid after signing in",
    );
    expect(d.confirmLogin).toHaveBeenCalledOnce();
    expect(d.runLogin).toHaveBeenCalledOnce();
  });

  it("classifies a different failure on the retry", async () => {
    const { d } = deps([
      SESSION_ERROR,
      Object.assign(new Error("x"), { code: "ENOTFOUND" }),
    ]);
    await expect(authenticate(syntheticConfig, d)).rejects.toMatchObject({
      kind: "network",
    });
  });

  it("stops when the user declines", async () => {
    const { d } = deps([SESSION_ERROR], {
      confirmLogin: vi.fn(async () => false),
    });
    await expect(authenticate(syntheticConfig, d)).rejects.toMatchObject({
      kind: "renewal",
    });
    expect(d.runLogin).not.toHaveBeenCalled();
    expect(d.getCallerIdentity).toHaveBeenCalledOnce();
  });

  it("does not prompt without a terminal and explains the command", async () => {
    const { d } = deps([SESSION_ERROR], { isInteractive: vi.fn(() => false) });
    const error = await authenticate(syntheticConfig, d).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ kind: "session" });
    expect((error as Error).message).toContain(
      "Run: aws sso login --profile example-sso",
    );
    expect(d.confirmLogin).not.toHaveBeenCalled();
  });

  it("reports a cancelled SSO sign-in as an interrupt without retrying", async () => {
    const { d } = deps([SESSION_ERROR], {
      runLogin: vi.fn(async (): Promise<SsoLoginResult> => ({
        status: "cancelled",
      })),
    });
    const error = await authenticate(syntheticConfig, d).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InterruptedError);
    expect((error as Error).message).toBe(
      "SSO sign-in was cancelled with Ctrl+C.",
    );
    expect(d.getCallerIdentity).toHaveBeenCalledOnce();
  });

  it.each<[SsoLoginResult, RegExp]>([
    [{ status: "missing-cli" }, /AWS CLI \(aws\) was not found/],
    [
      { status: "failed", exitCode: 255 },
      /did not complete successfully \(exit code 255\)/,
    ],
    [{ status: "failed", exitCode: null }, /did not complete successfully\. /],
  ])("reports renewal result %j without retrying", async (result, message) => {
    const { d } = deps([SESSION_ERROR], {
      runLogin: vi.fn(async () => result),
    });
    const error = await authenticate(syntheticConfig, d).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ kind: "renewal" });
    expect((error as Error).message).toMatch(message);
    expect(d.getCallerIdentity).toHaveBeenCalledOnce();
  });

  it.each<[string, unknown, string]>([
    [
      "access denied",
      providerError("ForbiddenException: No access"),
      "access-denied",
    ],
    [
      "STS access denied",
      Object.assign(new Error("d"), { name: "AccessDenied" }),
      "access-denied",
    ],
    [
      "network",
      Object.assign(new Error("n"), { code: "ECONNREFUSED" }),
      "network",
    ],
    ["profile", providerError("Profile example-sso was not found."), "profile"],
    ["unknown", providerError("Something new"), "unknown"],
    ["identity", new AuthError("identity", "incomplete"), "identity"],
  ])("never offers login for %s errors", async (_label, failure, kind) => {
    const { d } = deps([failure as Error]);
    await expect(authenticate(syntheticConfig, d)).rejects.toMatchObject({
      kind,
    });
    expect(d.confirmLogin).not.toHaveBeenCalled();
    expect(d.runLogin).not.toHaveBeenCalled();
  });

  it("never repeats raw AWS error messages", async () => {
    const raw = providerError(
      "UnauthorizedException: synthetic-sensitive-detail",
    );
    const { d } = deps([
      raw,
      Object.assign(new Error("synthetic-sensitive-detail"), { name: "Odd" }),
    ]);
    const error = await authenticate(syntheticConfig, d).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).not.toContain(
      "synthetic-sensitive-detail",
    );
    expect((error as Error).message).toContain("(Odd)");
  });
});

describe("runSsoLogin", () => {
  type Child = EventEmitter;

  function fakeSpawn(behaviour: (child: Child) => void) {
    const calls: unknown[][] = [];
    const spawn = vi.fn((...args: unknown[]) => {
      calls.push(args);
      const child = new EventEmitter();
      queueMicrotask(() => behaviour(child));
      return child;
    });
    return { spawn, calls };
  }

  function fakeSignals() {
    const listeners = new Set<() => void>();
    return {
      listeners,
      on: vi.fn((_event: string, listener: () => void) =>
        listeners.add(listener),
      ),
      off: vi.fn((_event: string, listener: () => void) =>
        listeners.delete(listener),
      ),
    };
  }

  async function run(behaviour: (child: Child) => void) {
    const { spawn, calls } = fakeSpawn(behaviour);
    const signals = fakeSignals();
    const result = await runSsoLogin(
      "example-sso",
      spawn as unknown as Parameters<typeof runSsoLogin>[1],
      signals as unknown as Parameters<typeof runSsoLogin>[2],
    );
    return { result, calls, signals };
  }

  it("invokes the AWS CLI with separate arguments and no shell", async () => {
    const { result, calls, signals } = await run((child) =>
      child.emit("close", 0, null),
    );
    expect(result).toEqual({ status: "succeeded" });
    expect(calls).toEqual([
      [
        "aws",
        ["sso", "login", "--profile", "example-sso"],
        { stdio: "inherit", shell: false },
      ],
    ]);
    expect(signals.on).toHaveBeenCalledWith("SIGINT", expect.any(Function));
    expect(signals.listeners.size).toBe(0);
  });

  it("passes unusual profile names as one literal argument", async () => {
    const { spawn, calls } = fakeSpawn((child) => child.emit("close", 0, null));
    await runSsoLogin(
      "name;rm -rf ~",
      spawn as unknown as Parameters<typeof runSsoLogin>[1],
      fakeSignals() as unknown as Parameters<typeof runSsoLogin>[2],
    );
    expect(calls[0]?.[1]).toEqual([
      "sso",
      "login",
      "--profile",
      "name;rm -rf ~",
    ]);
  });

  it.each<[string, (child: Child) => void, SsoLoginResult]>([
    ["SIGINT", (c) => c.emit("close", null, "SIGINT"), { status: "cancelled" }],
    ["exit 130", (c) => c.emit("close", 130, null), { status: "cancelled" }],
    [
      "exit 255",
      (c) => c.emit("close", 255, null),
      { status: "failed", exitCode: 255 },
    ],
    [
      "missing CLI",
      (c) =>
        c.emit(
          "error",
          Object.assign(new Error("spawn aws ENOENT"), { code: "ENOENT" }),
        ),
      { status: "missing-cli" },
    ],
    [
      "spawn failure",
      (c) =>
        c.emit("error", Object.assign(new Error("EACCES"), { code: "EACCES" })),
      { status: "failed", exitCode: null },
    ],
  ])(
    "reports %s and restores the SIGINT handler",
    async (_label, behaviour, expected) => {
      const { result, signals } = await run(behaviour);
      expect(result).toEqual(expected);
      expect(signals.listeners.size).toBe(0);
    },
  );

  it("reports a synchronous spawn exception as a failure", async () => {
    const signals = fakeSignals();
    const result = await runSsoLogin(
      "example-sso",
      (() => {
        throw new Error("boom");
      }) as unknown as Parameters<typeof runSsoLogin>[1],
      signals as unknown as Parameters<typeof runSsoLogin>[2],
    );
    expect(result).toEqual({ status: "failed", exitCode: null });
    expect(signals.listeners.size).toBe(0);
  });
});

function captureAuthError(fn: () => unknown): AuthError {
  try {
    fn();
  } catch (error) {
    if (error instanceof AuthError) return error;
    throw error;
  }
  throw new Error("expected an AuthError");
}

describe("authorizeWrite", () => {
  const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
  const SESSION_EXPIRED = providerError(
    "The SSO session associated with this profile has expired. To refresh this SSO session run aws sso login with the corresponding profile.",
  );

  /** A provider that returns a different snapshot on every call, like a refreshing provider. */
  function rotatingProvider(expiresInMs: number | undefined = 3_600_000) {
    let calls = 0;
    const provider = vi.fn(async () => {
      calls += 1;
      return {
        accessKeyId: `SYNTHETIC-ROTATING-KEY-${calls}`,
        secretAccessKey: "synthetic-value",
        sessionToken: `synthetic-token-${calls}`,
        ...(expiresInMs === undefined
          ? {}
          : { expiration: new Date(NOW + expiresInMs) }),
      };
    });
    return provider as unknown as CredentialProvider & typeof provider;
  }

  function writeDeps(
    identities: (CallerIdentity | Error)[],
    overrides: Partial<AuthDependencies> = {},
  ) {
    const queue = [...identities];
    const signedWith: string[] = [];
    const d: AuthDependencies = {
      createCredentials: vi.fn(() => fakeProvider("SYNTHETIC-RENEWED-KEY")),
      getCallerIdentity: vi.fn(async (_config, credentials) => {
        // Resolve twice: a fixed snapshot must return the same key both times.
        const first = await credentials();
        const second = await credentials();
        signedWith.push(first.accessKeyId, second.accessKeyId);
        const next = queue.shift();
        if (next === undefined) throw new Error("unexpected call");
        if (next instanceof Error) throw next;
        return next;
      }),
      isInteractive: vi.fn(() => true),
      confirmLogin: vi.fn(async () => true),
      runLogin: vi.fn(async (): Promise<SsoLoginResult> => ({
        status: "succeeded",
      })),
      notify: vi.fn(),
      ...overrides,
    };
    return { d, signedWith };
  }

  it("verifies one resolved snapshot and returns a provider fixed to it", async () => {
    const provider = rotatingProvider();
    const { d, signedWith } = writeDeps([IDENTITY]);
    const result = await authorizeWrite(
      syntheticConfig,
      provider,
      d,
      () => NOW,
    );
    expect(provider).toHaveBeenCalledOnce();
    expect(signedWith).toEqual([
      "SYNTHETIC-ROTATING-KEY-1",
      "SYNTHETIC-ROTATING-KEY-1",
    ]);
    expect(result.status).toBe("verified");
    if (result.status !== "verified") return;
    expect(result.identity).toStrictEqual({
      accountId: syntheticConfig.accountId,
      permissionSet: syntheticConfig.permissionSet,
    });
    // The returned provider keeps returning the verified snapshot, even though
    // the original provider would now return different credentials.
    for (let i = 0; i < 3; i += 1) {
      await expect(result.credentials()).resolves.toMatchObject({
        accessKeyId: "SYNTHETIC-ROTATING-KEY-1",
        sessionToken: "synthetic-token-1",
      });
    }
    expect(provider).toHaveBeenCalledOnce();
    expect(d.confirmLogin).not.toHaveBeenCalled();
  });

  it.each([
    ["expires in 4 minutes 59 seconds", MIN_WRITE_VALIDITY_MS - 1000, false],
    ["has already expired", -1000, false],
    ["expires in exactly 5 minutes", MIN_WRITE_VALIDITY_MS, true],
    ["has no expiry", undefined, true],
  ])("when the snapshot %s, allowed=%s", async (_label, expiresIn, allowed) => {
    const { d } = writeDeps([IDENTITY]);
    const attempt = authorizeWrite(
      syntheticConfig,
      rotatingProvider(expiresIn),
      d,
      () => NOW,
    );
    if (allowed) {
      await expect(attempt).resolves.toMatchObject({ status: "verified" });
    } else {
      await expect(attempt).rejects.toMatchObject({
        kind: "session",
        message: expect.stringContaining("expire in less than 5 minutes"),
      });
      expect(d.getCallerIdentity).not.toHaveBeenCalled();
      expect(d.confirmLogin).not.toHaveBeenCalled();
    }
  });

  it("renews an expired SSO session only with consent and reports it as renewed, not verified", async () => {
    const provider = vi.fn(async () => {
      throw SESSION_EXPIRED;
    }) as unknown as CredentialProvider;
    const { d } = writeDeps([IDENTITY]);
    const result = await authorizeWrite(
      syntheticConfig,
      provider,
      d,
      () => NOW,
    );
    expect(d.confirmLogin).toHaveBeenCalledOnce();
    expect(d.runLogin).toHaveBeenCalledWith(syntheticConfig.profile);
    expect(result.status).toBe("renewed");
    if (result.status !== "renewed") return;
    expect(result.session.identity.accountId).toBe(syntheticConfig.accountId);
    expect(result.session.credentials).not.toBe(provider);
  });

  it("stops when renewal is declined", async () => {
    const provider = vi.fn(async () => {
      throw SESSION_EXPIRED;
    }) as unknown as CredentialProvider;
    const { d } = writeDeps([], { confirmLogin: vi.fn(async () => false) });
    await expect(
      authorizeWrite(syntheticConfig, provider, d, () => NOW),
    ).rejects.toMatchObject({ kind: "renewal" });
    expect(d.runLogin).not.toHaveBeenCalled();
    expect(d.getCallerIdentity).not.toHaveBeenCalled();
  });

  it("does not prompt without a terminal", async () => {
    const provider = vi.fn(async () => {
      throw SESSION_EXPIRED;
    }) as unknown as CredentialProvider;
    const { d } = writeDeps([], { isInteractive: vi.fn(() => false) });
    await expect(
      authorizeWrite(syntheticConfig, provider, d, () => NOW),
    ).rejects.toMatchObject({ kind: "session" });
    expect(d.confirmLogin).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a network error",
      Object.assign(new Error("x"), { code: "ECONNRESET" }),
      "network",
    ],
    [
      "an access denial",
      providerError("ForbiddenException: No access"),
      "access-denied",
    ],
    ["an unknown provider error", providerError("Something else"), "unknown"],
  ])(
    "stops on %s while resolving credentials, without offering sign-in",
    async (_label, error, kind) => {
      const provider = vi.fn(async () => {
        throw error;
      }) as unknown as CredentialProvider;
      const { d } = writeDeps([]);
      await expect(
        authorizeWrite(syntheticConfig, provider, d, () => NOW),
      ).rejects.toMatchObject({ kind });
      expect(d.confirmLogin).not.toHaveBeenCalled();
    },
  );

  it("stops without renewing when STS rejects the snapshot", async () => {
    const { d } = writeDeps([
      Object.assign(new Error("x"), { name: "ExpiredToken" }),
    ]);
    await expect(
      authorizeWrite(syntheticConfig, rotatingProvider(), d, () => NOW),
    ).rejects.toMatchObject({ kind: "unknown" });
    expect(d.confirmLogin).not.toHaveBeenCalled();
    expect(d.createCredentials).not.toHaveBeenCalled();
  });

  it("stops when the snapshot belongs to another identity", async () => {
    const { d } = writeDeps([
      {
        account: "333333333333",
        arn: ARN.replace(syntheticConfig.accountId, "333333333333"),
      },
    ]);
    await expect(
      authorizeWrite(syntheticConfig, rotatingProvider(), d, () => NOW),
    ).rejects.toMatchObject({ kind: "identity" });
  });
});
