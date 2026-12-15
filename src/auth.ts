import { spawn as nodeSpawn } from "node:child_process";
import {
  GetCallerIdentityCommand,
  STSClient,
  type GetCallerIdentityCommandOutput,
} from "@aws-sdk/client-sts";
import { fromSSO } from "@aws-sdk/credential-providers";
import type { AppConfig } from "./config.ts";
import { confirmDefaultNo } from "./terminal.ts";

// ---------------------------------------------------------------------------
// Errors

export type AuthErrorKind =
  | "session" // SSO session missing or expired and not renewed
  | "profile" // the AWS CLI profile is missing or not an SSO profile
  | "access-denied"
  | "network"
  | "identity" // signed in, but not as the configured account and permission set
  | "renewal" // `aws sso login` declined, unavailable or unsuccessful
  | "unknown";

/** Failures that stop before any AWS write. Messages never include credentials or raw AWS payloads. */
export class AuthError extends Error {
  override readonly name = "AuthError";
  readonly kind: AuthErrorKind;

  constructor(kind: AuthErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

// ---------------------------------------------------------------------------
// Error classification
//
// The SSO credential provider reports failures as CredentialsProviderError
// (wrapping TokenProviderError messages) with no stable error code, so session
// conditions are recognised by the exact message prefixes emitted by the pinned
// SDK: @aws-sdk/credential-provider-sso 3.974.0 (resolveSSOCredentials.js,
// fromSSO.js, validateSsoProfile.js) and @aws-sdk/token-providers 3.1190.0
// (fromSso.js, validateTokenKey.js, validateTokenExpiry.js). Anything not
// listed falls through to "unknown", which never offers SSO login.

export type AwsErrorClass =
  "session" | "profile" | "access-denied" | "network" | "unknown";

const PROVIDER_ERROR_NAMES = new Set([
  "CredentialsProviderError",
  "TokenProviderError",
]);

const SESSION_MESSAGE_PREFIXES = [
  // Legacy profile: token file missing, unreadable or malformed.
  "The SSO session associated with this profile is invalid.",
  // Legacy profile: token expired.
  "The SSO session associated with this profile has expired.",
  // Either profile style: cached token expired and refresh failed.
  "The SSO token has expired and could not be refreshed.",
  // sso-session profile: token file missing or unreadable.
  "The SSO session token associated with profile=",
  // sso-session profile: token expired and could not be refreshed.
  "Token is expired.",
  // sso-session profile: token lacks fields, including the refresh fields of an expired token.
  "Value not present for '",
  // SSO portal GetRoleCredentials rejected the access token (wrapped as "Name: message").
  "UnauthorizedException: ",
];

const PROFILE_MESSAGE_PATTERNS = [
  /^Profile \S+ was not found\.$/,
  /^Profile \S+ is not configured with SSO credentials\.$/,
  /^Profile is configured with invalid SSO credentials\./,
  /^Conflicting SSO (region|start_url) configurations in profile /,
  /^Sso session '[^']*' (could not be found|is missing required property)/,
];

// Node system error codes surfaced by @smithy/node-http-handler for connectivity failures.
const NETWORK_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
]);
const NETWORK_IN_MESSAGE = new RegExp(
  `^TimeoutError: |\\b(${[...NETWORK_ERROR_CODES].join("|")})\\b`,
);

const ACCESS_DENIED_NAMES = new Set(["AccessDenied", "AccessDeniedException"]);

function stringProperty(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const property = (value as Record<string, unknown>)[key];
  return typeof property === "string" ? property : undefined;
}

export function classifyAwsError(error: unknown): AwsErrorClass {
  const name = stringProperty(error, "name");
  const message = stringProperty(error, "message") ?? "";

  if (name !== undefined && PROVIDER_ERROR_NAMES.has(name)) {
    if (SESSION_MESSAGE_PREFIXES.some((prefix) => message.startsWith(prefix))) {
      return "session";
    }
    if (PROFILE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message)))
      return "profile";
    if (message.startsWith("ForbiddenException: ")) return "access-denied";
    if (NETWORK_IN_MESSAGE.test(message)) return "network";
    return "unknown";
  }

  if (name !== undefined && ACCESS_DENIED_NAMES.has(name))
    return "access-denied";

  const code = stringProperty(error, "code");
  if (
    name === "TimeoutError" ||
    (code !== undefined && NETWORK_ERROR_CODES.has(code))
  ) {
    return "network";
  }
  return "unknown";
}

/** A label that is safe to print: the error's class name, never its message. */
export function safeErrorLabel(error: unknown): string {
  const name = stringProperty(error, "name");
  return name !== undefined && /^[A-Za-z][\w.]{0,63}$/.test(name)
    ? name
    : "Error";
}

// ---------------------------------------------------------------------------
// Identity verification

export interface CallerIdentity {
  readonly account: string;
  readonly arn: string;
}

/** Only what the verification established. Personal session details are not retained. */
export interface VerifiedIdentity {
  readonly accountId: string;
  readonly permissionSet: string;
}

export interface AssumedRoleArn {
  readonly partition: string;
  readonly accountId: string;
  readonly roleName: string;
}

// STS reports assumed roles without their IAM path:
// arn:<partition>:sts::<account>:assumed-role/<role-name>/<session-name>
// The session name (often the user's sign-in name) is format-checked but not captured.
const ASSUMED_ROLE_ARN =
  /^arn:(aws(?:-[a-z]+)*):sts::(\d{12}):assumed-role\/([\w+=,.@-]{1,64})\/[\w+=,.@-]{2,64}$/;

export function parseAssumedRoleArn(arn: string): AssumedRoleArn | undefined {
  const match = ASSUMED_ROLE_ARN.exec(arn);
  if (!match) return undefined;
  const [, partition, accountId, roleName] = match;
  if (!partition || !accountId || !roleName) return undefined;
  return { partition, accountId, roleName };
}

const SSO_ROLE_PREFIX = "AWSReservedSSO_";
// IAM Identity Center appends a unique suffix. AWS documents no format for it;
// every documented example is 16 lowercase hexadecimal characters, and the
// operator confirmed the same shape against the live role (2026-12-15).
const SSO_ROLE_SUFFIX = /^[0-9a-f]{16}$/;

/**
 * True only for the role IAM Identity Center creates for exactly this permission set:
 * AWSReservedSSO_<permissionSet>_<suffix>. The suffix contains no underscore, so the
 * permission set portion is everything between the prefix and the last underscore.
 */
export function isPermissionSetRole(
  roleName: string,
  permissionSet: string,
): boolean {
  const expectedPrefix = `${SSO_ROLE_PREFIX}${permissionSet}_`;
  if (!roleName.startsWith(expectedPrefix)) return false;
  return SSO_ROLE_SUFFIX.test(roleName.slice(expectedPrefix.length));
}

export function verifyIdentity(
  identity: CallerIdentity,
  config: Pick<AppConfig, "accountId" | "permissionSet">,
): VerifiedIdentity {
  const arn = parseAssumedRoleArn(identity.arn);
  if (!arn) {
    throw new AuthError(
      "identity",
      "The signed-in AWS identity is not an assumed role in the expected format. bb-upload stopped.",
    );
  }
  if (
    identity.account !== config.accountId ||
    arn.accountId !== config.accountId
  ) {
    throw new AuthError(
      "identity",
      "The signed-in AWS account does not match accountId in the configuration. bb-upload stopped.",
    );
  }
  if (!isPermissionSetRole(arn.roleName, config.permissionSet)) {
    throw new AuthError(
      "identity",
      "The signed-in role does not belong to the configured permission set. bb-upload stopped.",
    );
  }
  return { accountId: arn.accountId, permissionSet: config.permissionSet };
}

// ---------------------------------------------------------------------------
// AWS clients

/**
 * The only credential source: the configured SSO profile. Passing the profile
 * explicitly keeps AWS_PROFILE from selecting another one, and the SDK manages
 * its own token cache and refresh.
 */
export function createSsoCredentialProvider(profile: string) {
  return fromSSO({
    profile,
    clientConfig: { ignoreConfiguredEndpointUrls: true },
  });
}

/**
 * The configured SSO profile's credential provider. Read-only clients reuse
 * the instance that passed identity verification (same profile and role; the
 * SDK may refresh its credentials). The upload is signed with one fixed,
 * separately verified snapshot instead: see authorizeWrite.
 */
export type CredentialProvider = ReturnType<typeof createSsoCredentialProvider>;

/**
 * Explicit credentials replace the SDK default chain, so ambient keys such as
 * AWS_ACCESS_KEY_ID are never consulted. Region and profile are explicit, and
 * configured endpoint overrides (AWS_ENDPOINT_URL*) are ignored.
 */
export function createStsClient(
  config: Pick<AppConfig, "profile" | "region">,
  credentials: CredentialProvider,
): STSClient {
  return new STSClient({
    region: config.region,
    profile: config.profile,
    credentials,
    ignoreConfiguredEndpointUrls: true,
  });
}

export interface StsLike {
  send(
    command: GetCallerIdentityCommand,
  ): Promise<GetCallerIdentityCommandOutput>;
  destroy(): void;
}

/** Calls GetCallerIdentity with the given provider through a short-lived STS client. */
export async function fetchCallerIdentity(
  config: Pick<AppConfig, "profile" | "region">,
  credentials: CredentialProvider,
  makeClient: (
    config: Pick<AppConfig, "profile" | "region">,
    credentials: CredentialProvider,
  ) => StsLike = createStsClient,
): Promise<CallerIdentity> {
  const client = makeClient(config, credentials);
  try {
    const output = await client.send(new GetCallerIdentityCommand({}));
    if (!output.Account || !output.Arn) {
      throw new AuthError(
        "identity",
        "AWS STS returned an incomplete caller identity.",
      );
    }
    return { account: output.Account, arn: output.Arn };
  } finally {
    client.destroy();
  }
}

// ---------------------------------------------------------------------------
// SSO login

export type SsoLoginResult =
  | { readonly status: "succeeded" }
  | { readonly status: "cancelled" }
  | { readonly status: "missing-cli" }
  | { readonly status: "failed"; readonly exitCode: number | null };

type SpawnLike = (
  command: string,
  args: readonly string[],
  options: { stdio: "inherit"; shell: false },
) => {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "close",
    listener: (code: number | null, signal: string | null) => void,
  ): unknown;
};

/**
 * Runs `aws sso login --profile <profile>` with separate arguments and no shell.
 * While it runs, Ctrl-C reaches the AWS CLI (same process group) and this process
 * ignores it, so cancellation is reported instead of killing bb-upload.
 */
export function runSsoLogin(
  profile: string,
  spawn: SpawnLike = nodeSpawn,
  signals: Pick<NodeJS.Process, "on" | "off"> = process,
): Promise<SsoLoginResult> {
  return new Promise((resolve) => {
    const ignoreInterrupt = () => {};
    signals.on("SIGINT", ignoreInterrupt);
    const finish = (result: SsoLoginResult) => {
      signals.off("SIGINT", ignoreInterrupt);
      resolve(result);
    };

    let child: ReturnType<SpawnLike>;
    try {
      child = spawn("aws", ["sso", "login", "--profile", profile], {
        stdio: "inherit",
        shell: false,
      });
    } catch {
      finish({ status: "failed", exitCode: null });
      return;
    }
    child.once("error", (error) => {
      const code = stringProperty(error, "code");
      finish(
        code === "ENOENT"
          ? { status: "missing-cli" }
          : { status: "failed", exitCode: null },
      );
    });
    child.once("close", (code, signal) => {
      if (code === 0) finish({ status: "succeeded" });
      else if (signal === "SIGINT" || signal === "SIGTERM" || code === 130) {
        finish({ status: "cancelled" });
      } else finish({ status: "failed", exitCode: code });
    });
  });
}

/** Asks before running the AWS CLI. Defaults to No; Ctrl-C counts as No. */
export function confirmSsoLogin(
  message: string,
  context?: Parameters<typeof confirmDefaultNo>[1],
): Promise<boolean> {
  return confirmDefaultNo(message, context);
}

// ---------------------------------------------------------------------------
// Authentication workflow

export interface AuthDependencies {
  readonly createCredentials: (profile: string) => CredentialProvider;
  readonly getCallerIdentity: (
    config: AppConfig,
    credentials: CredentialProvider,
  ) => Promise<CallerIdentity>;
  readonly isInteractive: () => boolean;
  readonly confirmLogin: (message: string) => Promise<boolean>;
  readonly runLogin: (profile: string) => Promise<SsoLoginResult>;
  readonly notify: (text: string) => void;
}

export const defaultAuthDependencies: AuthDependencies = {
  createCredentials: createSsoCredentialProvider,
  getCallerIdentity: (config, credentials) =>
    fetchCallerIdentity(config, credentials),
  isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  confirmLogin: confirmSsoLogin,
  runLogin: (profile) => runSsoLogin(profile),
  notify: (text) => {
    process.stderr.write(text);
  },
};

function loginCommand(profile: string): string {
  return `aws sso login --profile ${profile}`;
}

function toAuthError(
  error: unknown,
  config: AppConfig,
  afterRenewal: boolean,
): AuthError {
  if (error instanceof AuthError) return error;
  const label = safeErrorLabel(error);
  switch (classifyAwsError(error)) {
    case "session":
      return new AuthError(
        "session",
        afterRenewal
          ? `The SSO session for profile ${config.profile} is still not valid after signing in. bb-upload stopped.`
          : `The SSO session for profile ${config.profile} is missing or expired. Run: ${loginCommand(config.profile)}`,
      );
    case "profile":
      return new AuthError(
        "profile",
        `AWS profile ${config.profile} is missing or is not configured for IAM Identity Center (SSO). Check your AWS CLI configuration.`,
      );
    case "access-denied":
      return new AuthError(
        "access-denied",
        `AWS denied access while verifying the identity for profile ${config.profile} (${label}). bb-upload stopped.`,
      );
    case "network":
      return new AuthError(
        "network",
        `Could not reach AWS while verifying the identity (${label}). Check your network connection and try again.`,
      );
    case "unknown":
      return new AuthError(
        "unknown",
        `AWS identity verification failed with an unrecognised error (${label}). bb-upload stopped without retrying.`,
      );
  }
}

async function renewSession(
  config: AppConfig,
  deps: AuthDependencies,
): Promise<void> {
  const command = loginCommand(config.profile);
  if (!deps.isInteractive()) {
    throw new AuthError(
      "session",
      `The SSO session for profile ${config.profile} is missing or expired. Run: ${command}`,
    );
  }
  deps.notify(
    `The SSO session for profile ${config.profile} is missing or expired.\n`,
  );
  if (!(await deps.confirmLogin(`Run "${command}" now?`))) {
    throw new AuthError(
      "renewal",
      `SSO sign-in was declined. Run "${command}" when ready.`,
    );
  }
  const result = await deps.runLogin(config.profile);
  switch (result.status) {
    case "succeeded":
      return;
    case "cancelled":
      throw new AuthError(
        "renewal",
        "SSO sign-in was cancelled. bb-upload stopped.",
      );
    case "missing-cli":
      throw new AuthError(
        "renewal",
        "The AWS CLI (aws) was not found on PATH. Install AWS CLI v2 to sign in with SSO.",
      );
    case "failed":
      throw new AuthError(
        "renewal",
        `"${command}" did not complete successfully${result.exitCode === null ? "" : ` (exit code ${result.exitCode})`}. bb-upload stopped.`,
      );
  }
}

export interface AuthenticatedSession {
  readonly identity: VerifiedIdentity;
  /** The provider instance whose credentials passed verification. Reuse it for every read-only AWS client. */
  readonly credentials: CredentialProvider;
}

/** Creates a provider for the profile and verifies the identity it signs in as. */
async function verifyNewProvider(
  config: AppConfig,
  deps: AuthDependencies,
  afterRenewal: boolean,
): Promise<AuthenticatedSession> {
  const credentials = deps.createCredentials(config.profile);
  let identity: CallerIdentity;
  try {
    identity = await deps.getCallerIdentity(config, credentials);
  } catch (error) {
    throw toAuthError(error, config, afterRenewal);
  }
  return { identity: verifyIdentity(identity, config), credentials };
}

/**
 * Resolves credentials from the configured SSO profile, renews a missing or
 * expired session once with the user's consent, and verifies the account and
 * permission set. Any other failure stops without retrying. Returns the
 * verified identity together with the provider that produced it.
 */
export async function authenticate(
  config: AppConfig,
  deps: AuthDependencies = defaultAuthDependencies,
): Promise<AuthenticatedSession> {
  const credentials = deps.createCredentials(config.profile);
  let identity: CallerIdentity;
  try {
    identity = await deps.getCallerIdentity(config, credentials);
  } catch (error) {
    if (error instanceof AuthError || classifyAwsError(error) !== "session") {
      throw toAuthError(error, config, false);
    }
    await renewSession(config, deps);
    // A provider caches failures briefly, so the renewed session gets a new one.
    return verifyNewProvider(config, deps, true);
  }
  return { identity: verifyIdentity(identity, config), credentials };
}

// ---------------------------------------------------------------------------
// Write authorization

/** Credentials used for an upload must remain valid at least this long after verification. */
export const MIN_WRITE_VALIDITY_MS = 5 * 60 * 1000;

/** One resolved set of credentials (key ID, secret, session token, expiry). */
export type CredentialSnapshot = Awaited<ReturnType<CredentialProvider>>;

/**
 * A provider that always returns the same, already resolved credentials and
 * never refreshes. A client built with it signs every request with exactly
 * those credentials.
 */
export function fixedCredentials(
  snapshot: CredentialSnapshot,
): CredentialProvider {
  return async () => snapshot;
}

export type WriteAuthorization =
  | {
      /** These exact credentials passed STS verification: sign the write with them. */
      readonly status: "verified";
      readonly identity: VerifiedIdentity;
      readonly credentials: CredentialProvider;
    }
  | {
      /** The SSO session was renewed with the user's consent: confirm the upload again. */
      readonly status: "renewed";
      readonly session: AuthenticatedSession;
    };

/**
 * Called after the user confirms an upload. Resolves the verified provider
 * once, verifies that snapshot with STS, and returns a provider fixed to it,
 * so the write is signed with exactly the credentials STS just accepted and
 * the SDK cannot refresh them in between.
 *
 * - Credentials that expire within MIN_WRITE_VALIDITY_MS are refused: run
 *   bb-upload again.
 * - A missing or expired SSO session is renewed only with consent, and the
 *   result is "renewed": the caller must ask for confirmation again before
 *   any write. A renewed session never proceeds with the earlier confirmation.
 * - Every other failure stops.
 */
export async function authorizeWrite(
  config: AppConfig,
  provider: CredentialProvider,
  deps: AuthDependencies = defaultAuthDependencies,
  now: () => number = Date.now,
): Promise<WriteAuthorization> {
  let snapshot: CredentialSnapshot;
  try {
    snapshot = await provider();
  } catch (error) {
    if (error instanceof AuthError || classifyAwsError(error) !== "session") {
      throw toAuthError(error, config, false);
    }
    await renewSession(config, deps);
    return {
      status: "renewed",
      session: await verifyNewProvider(config, deps, true),
    };
  }
  if (
    snapshot.expiration !== undefined &&
    snapshot.expiration.getTime() - now() < MIN_WRITE_VALIDITY_MS
  ) {
    throw new AuthError(
      "session",
      `The AWS credentials for profile ${config.profile} expire in less than 5 minutes, which is too soon to start an upload. Run bb-upload again.`,
    );
  }
  const pinned = fixedCredentials(snapshot);
  let identity: CallerIdentity;
  try {
    identity = await deps.getCallerIdentity(config, pinned);
  } catch (error) {
    throw toAuthError(error, config, false);
  }
  return {
    status: "verified",
    identity: verifyIdentity(identity, config),
    credentials: pinned,
  };
}
