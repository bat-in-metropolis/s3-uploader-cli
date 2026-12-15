# bb-upload

A TypeScript CLI for uploading one local document to Amazon S3. The current release loads machine-local configuration, resolves AWS credentials from an existing IAM Identity Center (SSO) profile, and verifies the signed-in account and permission set with STS GetCallerIdentity. It then reports that upload support is not available yet. File uploads, folder browsing, dry run, clipboard support, and global installation are planned for subsequent phases. The only AWS request the CLI makes is the read-only GetCallerIdentity (plus the SSO credential exchange and token refresh that the SDK performs).

## Run locally

Development targets macOS, Node.js 26.14.0 LTS and pnpm 10.15.1. With nvm loaded, run these commands in the checkout. Each invocation selects the project's pinned Node version for that child process.

```sh
nvm exec 26.14.0 pnpm install --frozen-lockfile
nvm exec 26.14.0 pnpm dev --help
nvm exec 26.14.0 pnpm build
nvm exec 26.14.0 pnpm start --version
```

`pnpm dev` uses Node's native TypeScript support. `pnpm build` compiles ESM with plain `tsc` and marks the macOS executable `dist/cli.js` runnable. Rebuild after editing source to update `pnpm start`. The package bin name is `bb-upload`. Its current development shebang uses the active Node. The later global install will bind the command to the pinned runtime and verify it from an older-Node project.

Help and version exit with 0 and never load configuration or contact AWS. Invalid arguments exit with 2. Every other outcome exits with 1 while upload support is unavailable, including a successful identity check.

## Development checks

Use the pinned runtime for each command, for example `nvm exec 26.14.0 pnpm test`.

| Script                              | Purpose                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `pnpm typecheck`                    | Check source, tests and Vitest configuration under strict TypeScript rules |
| `pnpm test` / `pnpm test:watch`     | Run the offline test suite once or in watch mode                           |
| `pnpm test:coverage`                | Collect V8 coverage                                                        |
| `pnpm lint`                         | Check ESLint rules                                                         |
| `pnpm format` / `pnpm format:check` | Apply or verify Prettier formatting                                        |

`src/cli.ts` parses arguments, then loads configuration (`src/config.ts`) and authenticates (`src/auth.ts`). `runCli` is asynchronous, never rejects, and returns the exit status. Only the executable entry sets the process exit code. Source files import each other with `.ts` specifiers so `node src/cli.ts` runs directly; `tsc` rewrites them to `.js` (`rewriteRelativeImportExtensions`).

Vitest discovers tests only under `test/`, and none of them contact AWS:

- `test/unit/config.test.ts`, `test/unit/auth.test.ts` and `test/unit/cli.test.ts` exercise the modules with injected fakes.
- `test/unit/auth-sdk.test.ts` runs the pinned AWS SDK against a temporary synthetic home directory and in-process HTTP responses. It pins the error classification to the SDK's real messages and checks that ambient credentials and endpoint overrides are ignored.
- `test/workflow/cli-entry.test.ts` runs `node src/cli.ts` as a child process with a synthetic environment.

## Local configuration

The config path is `$XDG_CONFIG_HOME/bb-upload/config.json` when `XDG_CONFIG_HOME` is an absolute path, otherwise `~/.config/bb-upload/config.json`. [config.example.json](config.example.json) shows the seven required fields with fictional values. Validation is strict: every field is required, unknown fields are rejected, and each value is checked against its AWS format (12-digit account IDs, permission set name rules, Region code, S3 bucket name rules, and a profile name that cannot start with `-`). Error messages name the file, field and rule but never repeat configured values or file contents.

The caller account (`accountId`) and the bucket owner (`expectedBucketOwner`) are independent settings, and the owner is never derived from the caller. Every S3 request that supports it will send `ExpectedBucketOwner` (see `bucketRequestParams` in `src/config.ts`). Before relying on a candidate owner, verify it yourself with a read-only request:

```sh
aws s3api head-bucket --bucket <bucket> --expected-bucket-owner <owner-account-id> --profile <profile>
```

A 403 response means the bucket does not belong to that account or the role cannot read it.

Keep actual settings outside the checkout. Account and destination settings identify the intended resources and must never contain credentials.

## AWS authentication

Credentials come only from the configured profile, through the SDK's `fromSSO` provider, passed explicitly to the STS client. Ambient credentials (`AWS_ACCESS_KEY_ID` and similar), `AWS_PROFILE`, and endpoint overrides (`AWS_ENDPOINT_URL*`) do not affect the identity or endpoint. The SDK and the AWS CLI manage their own token caches; bb-upload never reads or edits them.

After GetCallerIdentity succeeds, bb-upload parses the assumed-role ARN strictly and requires:

- the returned account and the account inside the ARN both equal `accountId`;
- the role name equals `AWSReservedSSO_<permissionSet>_<suffix>` exactly, where the suffix is 16 lowercase hexadecimal characters. AWS documents the suffix only as unique; this format comes from its published examples. A different format fails closed.

When the SSO session is missing or expired, and only then, bb-upload asks (default No) whether to run `aws sso login --profile <profile>`. It runs the AWS CLI with separate arguments and no shell, then creates a new credential provider and client and verifies once more. Without a terminal it prints the command instead of prompting. Access denial, network failures, profile problems, identity mismatches, and unrecognised errors stop without offering login. Error output shows AWS error names only, never raw messages or credentials. A successful check prints only the account, permission set and profile; the STS session name (usually your sign-in name) and the role suffix are checked but neither retained nor printed.

## Live-test policy design

The future live runner will require a separate, user-maintained `live-policy.json` in the same machine-local config directory. Its required fields are `accountId`, `permissionSet`, `bucket`, `expectedBucketOwner`, and the approved literal `prefix` ending in a slash. Provision it from independently approved values. Copying the runtime config automatically would let one configuration mistake change both the destination and its guard.

The runner must fail closed when the policy is missing, invalid, or inconsistent with the verified identity, bucket owner, or proposed request. Construct the exact key from the approved prefix and one generated synthetic basename. Recheck equality at the write boundary. Before each write attempt, show the operation, identity, bucket, exact key, synthetic local file and purpose, and wait for explicit approval. Restrict a collision test to the key created successfully by that run. Report retained keys for coordinated cleanup. Ordinary CLI usage has its own destination selection and confirmation.

## Repository hygiene

Use synthetic identifiers in source, fixtures and documentation. Review the entire staged diff and lockfile before committing. Supplement review with a staged credential and private-identifier scan. When available, Gitleaks can scan staged changes with redaction. Its built-in rules look for secrets and still require a separate organization-specific review. See [Gitleaks](https://github.com/gitleaks/gitleaks).
