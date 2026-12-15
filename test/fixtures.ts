import type { AppConfig } from "../src/config.ts";

/** Fictional values only. Mirrors config.example.json. */
export const syntheticConfig: AppConfig = {
  profile: "example-sso",
  accountId: "111111111111",
  accountName: "Example account",
  permissionSet: "ExampleUploader",
  region: "us-west-2",
  bucket: "example-document-assets",
  expectedBucketOwner: "222222222222",
};
