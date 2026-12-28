import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  bucketRequestParams,
  ConfigError,
  loadConfig,
  parseConfig,
  parseConfigFile,
  selectBucket,
  resolveConfigPath,
  type AppConfig,
} from "../../src/config.ts";
import { syntheticConfig } from "../fixtures.ts";

describe("resolveConfigPath", () => {
  it("uses an absolute XDG_CONFIG_HOME", () => {
    expect(
      resolveConfigPath({ XDG_CONFIG_HOME: "/xdg" }, "/home/example"),
    ).toBe("/xdg/bb-upload/config.json");
  });

  it.each([undefined, "", "relative/xdg", "./xdg"])(
    "falls back to ~/.config when XDG_CONFIG_HOME is %j",
    (xdg) => {
      const env = xdg === undefined ? {} : { XDG_CONFIG_HOME: xdg };
      expect(resolveConfigPath(env, "/home/example")).toBe(
        "/home/example/.config/bb-upload/config.json",
      );
    },
  );

  it("rejects a relative home directory", () => {
    expect(() => resolveConfigPath({}, "home")).toThrow(ConfigError);
  });
});

describe("parseConfig", () => {
  it("accepts the synthetic configuration", () => {
    expect(parseConfig({ ...syntheticConfig })).toEqual(syntheticConfig);
  });

  it("accepts a bucket owner that differs from the caller account", () => {
    const config = parseConfig({
      ...syntheticConfig,
      expectedBucketOwner: "333333333333",
    });
    expect(config.expectedBucketOwner).toBe("333333333333");
    expect(config.accountId).toBe(syntheticConfig.accountId);
  });

  it.each([null, [], "text", 42, true])(
    "rejects a non-object root %j",
    (value) => {
      expect(() => parseConfig(value)).toThrow(/must be a JSON object/);
    },
  );

  it("reports every missing field", () => {
    const error = captureConfigError(() => parseConfig({}));
    for (const name of Object.keys(syntheticConfig)) {
      expect(error.message).toContain(`${name} is required`);
    }
  });

  it("rejects unknown fields by name without echoing their values", () => {
    const error = captureConfigError(() =>
      parseConfig({
        ...syntheticConfig,
        secretAccessKey: "synthetic-sensitive-value",
      }),
    );
    expect(error.message).toContain('unknown field "secretAccessKey"');
    expect(error.message).not.toContain("synthetic-sensitive-value");
  });

  it("escapes control characters in unknown field names", () => {
    const error = captureConfigError(() =>
      parseConfig({ ...syntheticConfig, "evil\u001b[2J\u202eName": 1 }),
    );
    expect(error.message).not.toContain("\u001b");
    expect(error.message).not.toContain("\u202e");
    expect(error.message).toContain(
      'unknown field "evil\\u{1b}[2J\\u{202e}Name"',
    );
  });

  it("truncates long unknown field names", () => {
    const error = captureConfigError(() =>
      parseConfig({ ...syntheticConfig, ["k".repeat(500)]: 1 }),
    );
    expect(error.message).toContain(`unknown field "${"k".repeat(64)}..."`);
    expect(error.message).not.toContain("k".repeat(65));
  });

  it("accepts a Unicode account display name", () => {
    expect(
      parseConfig({
        ...syntheticConfig,
        accountName: "Exemple compte \u00e9t\u00e9 \u6587\u66f8",
      }).accountName,
    ).toBe("Exemple compte \u00e9t\u00e9 \u6587\u66f8");
  });

  it("rejects non-string values", () => {
    const error = captureConfigError(() =>
      parseConfig({ ...syntheticConfig, accountId: 111111111111 }),
    );
    expect(error.message).toContain("accountId must be a string, not a number");
  });

  it.each<[keyof AppConfig, string]>([
    ["profile", "-starts-with-dash"],
    ["profile", "has space"],
    ["profile", ""],
    ["accountId", "11111111111"],
    ["accountId", "1111111111111"],
    ["accountId", "11111111111a"],
    ["accountName", "   "],
    ["permissionSet", "Has Space"],
    ["permissionSet", "A".repeat(33)],
    ["permissionSet", ""],
    ["region", "US-WEST-2"],
    ["region", "uswest2"],
    ["bucket", "Upper-Case"],
    ["bucket", "ab"],
    ["bucket", "double..dot"],
    ["bucket", "192.168.0.1"],
    ["bucket", "-leading-dash"],
    ["bucket", "example-bucket--x-s3"],
    ["bucket", "example-bucket--table-s3"],
    ["bucket", "example-alias-s3alias"],
    ["bucket", "example-bucket--ol-s3"],
    ["accountName", "Example\u001b[2J account"],
    ["accountName", "Example\u202e account"],
    ["accountName", "Example\u200b"],
    ["accountName", "Line\nbreak"],
    ["expectedBucketOwner", "not-an-account"],
  ])("rejects %s value %j without echoing it", (field, value) => {
    const error = captureConfigError(() =>
      parseConfig({ ...syntheticConfig, [field]: value }),
    );
    expect(error.message).toContain(`${field} must be`);
    if (value.trim().length > 2) expect(error.message).not.toContain(value);
  });

  it("accepts permission set names that contain underscores and symbols", () => {
    for (const permissionSet of [
      "Example_Uploader",
      "Ex+am=p,l.e@-_",
      "A".repeat(32),
    ]) {
      expect(
        parseConfig({ ...syntheticConfig, permissionSet }).permissionSet,
      ).toBe(permissionSet);
    }
  });

  it.each(["us-west-2", "eu-central-1", "us-gov-west-1", "ap-southeast-4"])(
    "accepts region %s",
    (region) => {
      expect(parseConfig({ ...syntheticConfig, region }).region).toBe(region);
    },
  );
});

describe("loadConfig", () => {
  const options = { env: {}, home: "/home/example" };
  const path = "/home/example/.config/bb-upload/config.json";

  it("reads and validates the resolved file", async () => {
    const reads: string[] = [];
    const loaded = await loadConfig({
      ...options,
      read: async (p) => {
        reads.push(p);
        return JSON.stringify(syntheticConfig);
      },
    });
    expect(reads).toEqual([path]);
    expect(loaded).toEqual({
      path,
      format: "v1",
      buckets: [syntheticConfig],
    });
  });

  it("explains a missing file", async () => {
    const error = await loadConfig({
      ...options,
      read: () =>
        Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(
      `Configuration file not found: ${path}`,
    );
  });

  it("escapes a configuration path with terminal control characters", async () => {
    const error = await loadConfig({
      env: { XDG_CONFIG_HOME: "/tmp/x\u001b[2Jy" },
      home: "/home/example",
      read: () =>
        Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    }).catch((e: unknown) => e);
    expect((error as Error).message).toContain(
      "Configuration file not found: /tmp/x\\u{1b}[2Jy/bb-upload/config.json",
    );
    expect((error as Error).message).not.toContain("\u001b");
  });

  it("reports other read failures by code only", async () => {
    const error = await loadConfig({
      ...options,
      read: () =>
        Promise.reject(
          Object.assign(new Error("raw detail"), { code: "EACCES" }),
        ),
    }).catch((e: unknown) => e);
    expect((error as Error).message).toBe(
      `Configuration file could not be read: ${path} (EACCES).`,
    );
  });

  it("does not quote file contents when JSON is invalid", async () => {
    const error = await loadConfig({
      ...options,
      read: async () => '{"profile": "synthetic-sensitive-value",',
    }).catch((e: unknown) => e);
    expect((error as Error).message).toBe(
      `Configuration file is not valid JSON: ${path}`,
    );
  });

  it("names the file when validation fails", async () => {
    const error = await loadConfig({
      ...options,
      read: async () =>
        JSON.stringify({ ...syntheticConfig, region: "nowhere" }),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("region must be");
    expect((error as Error).message).toContain(`File: ${path}`);
    expect((error as Error).message).not.toContain("nowhere");
  });
});

describe("bucketRequestParams", () => {
  it("uses the configured owner, never the caller account", () => {
    const config = { ...syntheticConfig, expectedBucketOwner: "333333333333" };
    expect(bucketRequestParams(config)).toEqual({
      Bucket: syntheticConfig.bucket,
      ExpectedBucketOwner: "333333333333",
    });
  });
});

function captureConfigError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("expected a ConfigError");
}

describe("multi-bucket (v2) configuration", () => {
  const first = { ...syntheticConfig, publicAccess: "public" };
  const second = {
    profile: "example-site",
    accountId: "333333333333",
    accountName: "Example site",
    permissionSet: "ExampleSitePublisher",
    region: "ap-south-1",
    bucket: "example.test",
    expectedBucketOwner: "333333333333",
    publicAccess: "unknown",
  };
  const file = { version: 2, buckets: [first, second] };

  it("keeps every entry complete and in file order", () => {
    expect(parseConfigFile(file)).toEqual({
      format: "v2",
      buckets: [first, second],
    });
  });

  it("reads a flat file as v1, with one bucket and no access declaration", () => {
    const parsed = parseConfigFile({ ...syntheticConfig });
    expect(parsed).toEqual({ format: "v1", buckets: [syntheticConfig] });
    expect(parsed.buckets[0]).not.toHaveProperty("publicAccess");
  });

  it("still rejects publicAccess in a v1 file", () => {
    expect(() => parseConfigFile(first)).toThrow(
      /unknown field "publicAccess"/,
    );
  });

  it.each([
    [{ version: 1, buckets: [first] }, "version must be the number 2"],
    [{ version: "2", buckets: [first] }, "version must be the number 2"],
    [{ buckets: [first] }, "version must be the number 2"],
    [{ version: 2 }, "buckets must be a non-empty array"],
    [{ version: 2, buckets: [] }, "buckets must be a non-empty array"],
    [{ version: 2, buckets: first }, "buckets must be a non-empty array"],
    [{ version: 2, buckets: ["x"] }, "buckets[0] must be an object"],
    [{ ...file, region: "us-west-2" }, 'unknown field "region"'],
    [
      { ...syntheticConfig, buckets: [first], version: 2 },
      'unknown field "bucket"',
    ],
    [
      { version: 2, buckets: [first, { ...second, bucket: first.bucket }] },
      "buckets[1].bucket repeats an earlier entry",
    ],
    [
      { version: 2, buckets: [{ ...first, publicAccess: undefined }] },
      "buckets[0].publicAccess is required",
    ],
    [
      { version: 2, buckets: [{ ...first, publicAccess: true }] },
      'buckets[0].publicAccess must be "public", "private" or "unknown"',
    ],
    [
      { version: 2, buckets: [first, { ...second, extra: 1 }] },
      'buckets[1].unknown field "extra"',
    ],
  ])("rejects %j", (value, message) => {
    expect(() => parseConfigFile(value)).toThrow(message);
  });

  it("does not inherit a missing field from another bucket", () => {
    const incomplete = { ...second, region: undefined };
    expect(() =>
      parseConfigFile({ version: 2, buckets: [first, incomplete] }),
    ).toThrow("buckets[1].region is required");
  });

  it("never repeats configured values in an error", () => {
    const error = captureConfigError(() =>
      parseConfigFile({
        version: 2,
        buckets: [
          { ...first, accountId: "secret-looking", bucket: "BAD_NAME" },
        ],
      }),
    );
    expect(error.message).toContain("buckets[0].accountId");
    expect(error.message).not.toMatch(/secret-looking|BAD_NAME/);
  });

  describe("selectBucket", () => {
    const v2 = parseConfigFile(file);
    const v2One = parseConfigFile({ version: 2, buckets: [first] });
    const v1 = parseConfigFile({ ...syntheticConfig });

    it("returns exactly the named bucket's own settings", () => {
      expect(selectBucket(v2, "example.test")).toEqual({
        status: "selected",
        config: second,
      });
    });

    it.each(["", "EXAMPLE.TEST", "example", "example.test "])(
      "does not match %j or fall back",
      (name) => {
        expect(selectBucket(v2, name)).toEqual({ status: "unknown" });
        expect(selectBucket(v1, name)).toEqual({ status: "unknown" });
      },
    );

    it("asks for a v2 file, even with one bucket, and never for v1", () => {
      expect(selectBucket(v2, undefined)).toEqual({ status: "ask" });
      expect(selectBucket(v2One, undefined)).toEqual({ status: "ask" });
      expect(selectBucket(v1, undefined)).toEqual({
        status: "selected",
        config: syntheticConfig,
      });
    });
  });

  it("accepts config.example.json", async () => {
    const example = await readFile(
      new URL("../../config.example.json", import.meta.url),
      "utf8",
    );
    const parsed = parseConfigFile(JSON.parse(example));
    expect(parsed.format).toBe("v2");
  });
});
