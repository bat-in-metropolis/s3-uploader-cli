import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { escapeForTerminal, hasUnsafeTerminalCharacters } from "./terminal.ts";

/** What the operator says about who can read a bucket. Never verified. */
export const PUBLIC_ACCESS_VALUES = ["public", "private", "unknown"] as const;
export type PublicAccess = (typeof PUBLIC_ACCESS_VALUES)[number];

/** Machine-local settings that identify the intended AWS resources. Never credentials. */
export interface AppConfig {
  readonly profile: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly permissionSet: string;
  readonly region: string;
  readonly bucket: string;
  readonly expectedBucketOwner: string;
  /** Declared in v2 entries only; absent for a v1 file, which means unknown. */
  readonly publicAccess?: PublicAccess;
}

/** The seven fields that every bucket needs, in both formats. */
type RequiredField = Exclude<keyof AppConfig, "publicAccess">;

export interface ParsedConfig {
  /** "v1" is the single flat object; "v2" lists buckets with `version: 2`. */
  readonly format: "v1" | "v2";
  /** In file order. Never empty. */
  readonly buckets: readonly [AppConfig, ...AppConfig[]];
}

export interface LoadedConfig extends ParsedConfig {
  readonly path: string;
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
} as const satisfies Record<RequiredField, { check: FieldCheck; rule: string }>;

const FIELD_NAMES = Object.keys(FIELDS) as RequiredField[];

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shownFieldName(key: string): string {
  return escapeForTerminal(
    key.length > MAX_UNKNOWN_FIELD_NAME
      ? `${key.slice(0, MAX_UNKNOWN_FIELD_NAME)}...`
      : key,
  );
}

function invalid(problems: readonly string[]): ConfigError {
  return new ConfigError(
    `The configuration is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
  );
}

/**
 * Checks one bucket's settings and collects every problem, each prefixed with
 * where it is. Problems name the field and the rule, never the rejected value.
 */
function checkBucket(
  record: Record<string, unknown>,
  where: string,
  withPublicAccess: boolean,
  problems: string[],
): AppConfig {
  for (const key of Object.keys(record)) {
    const known =
      Object.hasOwn(FIELDS, key) ||
      (withPublicAccess && key === "publicAccess");
    if (!known) {
      problems.push(`${where}unknown field "${shownFieldName(key)}"`);
    }
  }

  const result: Partial<Record<RequiredField, string>> = {};
  for (const name of FIELD_NAMES) {
    const field = record[name];
    if (field === undefined) {
      problems.push(`${where}${name} is required`);
    } else if (typeof field !== "string") {
      problems.push(
        `${where}${name} must be a string, not ${describeType(field)}`,
      );
    } else if (!FIELDS[name].check(field)) {
      problems.push(`${where}${name} must be ${FIELDS[name].rule}`);
    } else {
      result[name] = field;
    }
  }
  if (!withPublicAccess) return result as AppConfig;

  const publicAccess = PUBLIC_ACCESS_VALUES.find(
    (value) => value === record["publicAccess"],
  );
  if (publicAccess === undefined) {
    problems.push(
      record["publicAccess"] === undefined
        ? `${where}publicAccess is required`
        : `${where}publicAccess must be "public", "private" or "unknown"`,
    );
    return result as AppConfig;
  }
  return { ...(result as AppConfig), publicAccess };
}

/** Validates the flat single-bucket (v1) configuration against its exact schema. */
export function parseConfig(value: unknown): AppConfig {
  if (!isRecord(value)) {
    throw new ConfigError(
      `The configuration must be a JSON object, not ${describeType(value)}.`,
    );
  }
  const problems: string[] = [];
  const config = checkBucket(value, "", false, problems);
  if (problems.length > 0) throw invalid(problems);
  return config;
}

/** The multi-bucket (v2) format. Every entry is complete: nothing is shared or defaulted. */
function parseBucketList(record: Record<string, unknown>): ParsedConfig {
  const problems: string[] = [];
  for (const key of Object.keys(record)) {
    if (key !== "version" && key !== "buckets") {
      problems.push(`unknown field "${shownFieldName(key)}"`);
    }
  }
  if (record["version"] !== 2) problems.push("version must be the number 2");

  const list = record["buckets"];
  if (!Array.isArray(list) || list.length === 0) {
    problems.push("buckets must be a non-empty array");
    throw invalid(problems);
  }
  const buckets: AppConfig[] = [];
  const seen = new Set<string>();
  list.forEach((entry: unknown, index) => {
    const where = `buckets[${index}]`;
    if (!isRecord(entry)) {
      problems.push(`${where} must be an object, not ${describeType(entry)}`);
      return;
    }
    const config = checkBucket(entry, `${where}.`, true, problems);
    if (config.bucket !== undefined && seen.has(config.bucket)) {
      problems.push(`${where}.bucket repeats an earlier entry`);
    }
    seen.add(config.bucket);
    buckets.push(config);
  });
  if (problems.length > 0) throw invalid(problems);
  return {
    format: "v2",
    buckets: buckets as [AppConfig, ...AppConfig[]],
  };
}

/** Accepts either format. A file with `version` or `buckets` is read as v2. */
export function parseConfigFile(value: unknown): ParsedConfig {
  if (
    isRecord(value) &&
    (Object.hasOwn(value, "version") || Object.hasOwn(value, "buckets"))
  ) {
    return parseBucketList(value);
  }
  return { format: "v1", buckets: [parseConfig(value)] };
}

export type BucketSelection =
  | { readonly status: "selected"; readonly config: AppConfig }
  /** Several buckets may be meant: the operator has to choose. */
  | { readonly status: "ask" }
  /** The requested name is not configured. */
  | { readonly status: "unknown" };

/**
 * A requested name must match exactly. Without one, a v1 file means its single
 * bucket; a v2 file always asks, even when it lists only one. There is no
 * fallback to another bucket or profile.
 */
export function selectBucket(
  loaded: ParsedConfig,
  requested: string | undefined,
): BucketSelection {
  if (requested !== undefined) {
    const config = loaded.buckets.find((entry) => entry.bucket === requested);
    return config === undefined
      ? { status: "unknown" }
      : { status: "selected", config };
  }
  return loaded.format === "v1"
    ? { status: "selected", config: loaded.buckets[0] }
    : { status: "ask" };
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
    return { path, ...parseConfigFile(parsed) };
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
