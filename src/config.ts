import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { escapeForTerminal, hasUnsafeTerminalCharacters } from "./terminal.ts";

/** Machine-local settings that identify the intended AWS resources. Never credentials. */
export interface AppConfig {
  readonly profile: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly permissionSet: string;
  readonly region: string;
  readonly bucket: string;
  readonly expectedBucketOwner: string;
}

export interface LoadedConfig {
  readonly path: string;
  readonly config: AppConfig;
}

/** Failures that refer to the configuration file. Messages never include configured values. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export function resolveConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const xdg = env["XDG_CONFIG_HOME"];
  if (xdg && isAbsolute(xdg)) return join(xdg, "bb-upload", "config.json");
  if (!isAbsolute(home)) {
    throw new ConfigError(
      "Cannot locate the configuration file: the home directory is not an absolute path.",
    );
  }
  return join(home, ".config", "bb-upload", "config.json");
}

type FieldCheck = (value: string) => boolean;

const ACCOUNT_ID = /^\d{12}$/;
// Characters accepted as a separate argv element by `aws --profile`; a leading "-" is excluded.
const PROFILE = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,127}$/;
// IAM Identity Center CreatePermissionSet: length 1-32, pattern [\w+=,.@-]+.
const PERMISSION_SET = /^[\w+=,.@-]{1,32}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_LIKE = /^\d+\.\d+\.\d+\.\d+$/;
// Suffixes reserved for directory buckets and access point aliases. bb-upload
// targets general purpose buckets; directory buckets would also make the SDK
// call CreateSession.
const RESERVED_BUCKET_SUFFIXES = [
  "--x-s3",
  "--table-s3",
  "-s3alias",
  "--ol-s3",
];
const MAX_UNKNOWN_FIELD_NAME = 64;

/** True for strings shaped like an AWS Region code, such as us-west-2. */
export function isRegionCode(value: string): boolean {
  return REGION.test(value);
}

const FIELDS = {
  profile: {
    check: (v) => PROFILE.test(v),
    rule: "an AWS CLI profile name (letters, digits, _ . @ + -, not starting with -)",
  },
  accountId: {
    check: (v) => ACCOUNT_ID.test(v),
    rule: "a 12-digit AWS account ID",
  },
  accountName: {
    check: (v) =>
      v.trim().length > 0 && v.length <= 256 && !hasUnsafeTerminalCharacters(v),
    rule: "a non-empty display name of at most 256 characters without control or formatting characters",
  },
  permissionSet: {
    check: (v) => PERMISSION_SET.test(v),
    rule: "an IAM Identity Center permission set name (1-32 characters of letters, digits, _ + = , . @ -)",
  },
  region: {
    check: (v) => REGION.test(v),
    rule: "an AWS Region code such as us-west-2",
  },
  bucket: {
    check: (v) =>
      BUCKET.test(v) &&
      !v.includes("..") &&
      !IPV4_LIKE.test(v) &&
      !RESERVED_BUCKET_SUFFIXES.some((suffix) => v.endsWith(suffix)),
    rule: "a valid general purpose S3 bucket name",
  },
  expectedBucketOwner: {
    check: (v) => ACCOUNT_ID.test(v),
    rule: "the 12-digit account ID that owns the bucket",
  },
} as const satisfies Record<
  keyof AppConfig,
  { check: FieldCheck; rule: string }
>;

const FIELD_NAMES = Object.keys(FIELDS) as (keyof AppConfig)[];

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * Validates parsed JSON against the exact configuration schema.
 * Problems name the field and the rule, never the rejected value.
 */
export function parseConfig(value: unknown): AppConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(
      `The configuration must be a JSON object, not ${describeType(value)}.`,
    );
  }
  const record = value as Record<string, unknown>;
  const problems: string[] = [];

  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(FIELDS, key)) {
      const shown =
        key.length > MAX_UNKNOWN_FIELD_NAME
          ? `${key.slice(0, MAX_UNKNOWN_FIELD_NAME)}...`
          : key;
      problems.push(`unknown field "${escapeForTerminal(shown)}"`);
    }
  }

  const result: Partial<Record<keyof AppConfig, string>> = {};
  for (const name of FIELD_NAMES) {
    const field = record[name];
    if (field === undefined) {
      problems.push(`${name} is required`);
    } else if (typeof field !== "string") {
      problems.push(`${name} must be a string, not ${describeType(field)}`);
    } else if (!FIELDS[name].check(field)) {
      problems.push(`${name} must be ${FIELDS[name].rule}`);
    } else {
      result[name] = field;
    }
  }

  if (problems.length > 0) {
    throw new ConfigError(
      `The configuration is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
  }
  return result as AppConfig;
}

export interface LoadConfigOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly read?: (path: string) => Promise<string>;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export async function loadConfig(
  options: LoadConfigOptions = {},
): Promise<LoadedConfig> {
  const path = resolveConfigPath(options.env, options.home);
  const read = options.read ?? ((p: string) => readFile(p, "utf8"));

  let text: string;
  // The path comes from the environment, so it is escaped for display.
  const shown = escapeForTerminal(path);
  try {
    text = await read(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new ConfigError(
        `Configuration file not found: ${shown}\nCreate it from config.example.json with your own values.`,
      );
    }
    throw new ConfigError(
      `Configuration file could not be read: ${shown} (${errorCode(error) ?? "unknown error"}).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse messages can quote file contents, so they are not repeated here.
    throw new ConfigError(`Configuration file is not valid JSON: ${shown}`);
  }

  try {
    return { path, config: parseConfig(parsed) };
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ConfigError(`${error.message}\nFile: ${shown}`);
    }
    throw error;
  }
}

/**
 * Bucket parameters for every S3 request that supports ExpectedBucketOwner.
 * The owner comes from its own setting and is never derived from the caller account.
 */
export function bucketRequestParams(config: AppConfig): {
  Bucket: string;
  ExpectedBucketOwner: string;
} {
  return {
    Bucket: config.bucket,
    ExpectedBucketOwner: config.expectedBucketOwner,
  };
}
