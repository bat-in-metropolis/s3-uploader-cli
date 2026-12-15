# bb-upload

A TypeScript CLI for uploading one local document to Amazon S3. The current release loads machine-local configuration, resolves AWS credentials from an existing IAM Identity Center (SSO) profile, verifies the signed-in account and permission set with STS GetCallerIdentity, verifies the bucket owner and Region with S3 HeadBucket, and lets you choose a destination folder interactively or with `--dest`. It then reports that upload support is not available yet. File validation and upload, object overview, clipboard support, and global installation are planned for subsequent phases.

The CLI is read-only. Its only AWS requests are GetCallerIdentity, HeadBucket and ListObjectsV2 (plus the SSO credential exchange and token refresh that the SDK performs). `test/unit/read-only-guard.test.ts` fails if source code imports any other S3 operation.

## Run locally

Development targets macOS, Node.js 26.14.0 LTS and pnpm 10.15.1. With nvm loaded, run these commands in the checkout. Each invocation selects the project's pinned Node version for that child process.

```sh
nvm exec 26.14.0 pnpm install --frozen-lockfile
nvm exec 26.14.0 pnpm dev --help
nvm exec 26.14.0 pnpm build
nvm exec 26.14.0 pnpm start --version
```

`pnpm dev` uses Node's native TypeScript support. `pnpm build` compiles ESM with plain `tsc` and marks the macOS executable `dist/cli.js` runnable. Rebuild after editing source to update `pnpm start`. The package bin name is `bb-upload`. Its current development shebang uses the active Node. The later global install will bind the command to the pinned runtime and verify it from an older-Node project.

```sh
bb-upload report.pdf                      # choose the folder with arrow keys and Enter
bb-upload report.pdf --dest legal/pdf/    # check a typed destination instead
bb-upload report.pdf --dest /             # the bucket root
```

Help and version exit with 0 and never load configuration or contact AWS. Invalid arguments, an invalid `--dest`, and running without a terminal and without `--dest` exit with 2, before any configuration is read. Every other outcome exits with 1 while upload support is unavailable, including a successful destination choice and a cancelled one.

## Development checks

Use the pinned runtime for each command, for example `nvm exec 26.14.0 pnpm test`.

| Script                              | Purpose                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `pnpm typecheck`                    | Check source, tests and Vitest configuration under strict TypeScript rules |
| `pnpm test` / `pnpm test:watch`     | Run the offline test suite once or in watch mode                           |
| `pnpm test:coverage`                | Collect V8 coverage                                                        |
| `pnpm lint`                         | Check ESLint rules                                                         |
| `pnpm format` / `pnpm format:check` | Apply or verify Prettier formatting                                        |

`src/cli.ts` parses arguments, then loads configuration (`src/config.ts`), authenticates (`src/auth.ts`), verifies the bucket and lists folders (`src/s3.ts`), and selects the destination (`src/destination.ts`). `src/terminal.ts` escapes untrusted text before it is printed. `runCli` is asynchronous, never rejects, and returns the exit status. Only the executable entry sets the process exit code. Source files import each other with `.ts` specifiers so `node src/cli.ts` runs directly; `tsc` rewrites them to `.js` (`rewriteRelativeImportExtensions`).

Vitest discovers tests only under `test/`, and none of them contact AWS:

- `test/unit/config.test.ts`, `auth.test.ts`, `s3.test.ts`, `destination.test.ts`, `terminal.test.ts` and `cli.test.ts` exercise the modules with injected fakes. `test/s3-fake.ts` simulates S3 listing (prefixes, delimiter, pagination) over a synthetic key list. The folder prompt is driven with real key presses through in-memory streams.
- `test/unit/auth-sdk.test.ts` runs the pinned AWS SDK against a temporary synthetic home directory and in-process HTTP responses. It pins the error classification to the SDK's real messages and checks that ambient credentials and endpoint overrides are ignored.
- `test/unit/s3-sdk.test.ts` sends HeadBucket and ListObjectsV2 through the pinned S3 client (real serializer, signer and deserializer) and answers in-process. It checks the signed credentials, endpoint and `x-amz-expected-bucket-owner` header, the Region header on success and error responses, that redirects are not followed, and that one SSO provider signs both STS and S3 requests.
- `test/unit/read-only-guard.test.ts` statically rejects any S3 write operation in `src/`.
- `test/workflow/cli-entry.test.ts` runs `node src/cli.ts` as a child process with a synthetic environment.

## Local configuration

The config path is `$XDG_CONFIG_HOME/bb-upload/config.json` when `XDG_CONFIG_HOME` is an absolute path, otherwise `~/.config/bb-upload/config.json`. [config.example.json](config.example.json) shows the seven required fields with fictional values. Validation is strict: every field is required, unknown fields are rejected, and each value is checked against its AWS format (12-digit account IDs, permission set name rules, Region code, general purpose S3 bucket name rules, and a profile name that cannot start with `-`). Bucket names with the suffixes reserved for directory buckets and access point aliases (`--x-s3`, `--table-s3`, `-s3alias`, `--ol-s3`) are rejected. `accountName` is printed, so it may not contain control or invisible formatting characters. Error messages name the file, field and rule but never repeat configured values or file contents; unknown field names are escaped and truncated to 64 characters.

The caller account (`accountId`) and the bucket owner (`expectedBucketOwner`) are independent settings, and the owner is never derived from the caller. Every S3 request sends `ExpectedBucketOwner` (see `bucketRequestParams` in `src/config.ts`), so S3 refuses the request if another account owns the bucket. Before relying on a candidate owner, verify it yourself with a read-only request:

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

## Bucket and destination

S3 requests use the credential provider instance that passed STS verification (`authenticate` returns it), so they are signed with the same cached role credentials. The S3 client sets the Region and profile explicitly, ignores `AWS_ENDPOINT_URL*`, and does not follow Region redirects.

Before any listing, HeadBucket checks the bucket with `ExpectedBucketOwner`. S3 reports the bucket's Region in the `x-amz-bucket-region` response header, on success and on most errors, so bb-upload compares it with `region` without needing GetBucketLocation. A different Region, a missing Region header, a 403 (the owner does not match or the role may not access the bucket), or a 404 stops the run. The configured Region is never changed automatically.

Folder navigation lists one level at a time with ListObjectsV2, `Delimiter` `/` and the current folder as `Prefix`. S3 returns the next level's folders as `CommonPrefixes` and the objects at this level as `Contents`; nothing deeper is fetched. A level is read in pages of up to 1,000 entries, following the continuation token until new folders appear, at most five pages at a time; **Load more...** fetches the next pages. Folders reported on several pages are shown once. An object whose key equals the folder prefix (a folder marker) makes an empty folder visible. Prefixes are kept exactly as S3 returns them (spaces, case and Unicode); only their display is escaped.

Typed `--dest` values follow rules defined in Phase 4: `/` means the bucket root; otherwise the value must not be empty or start with `/`, a missing trailing `/` is added, and empty, `.` or `..` folder names, folder names with leading or trailing whitespace, `\`, control or formatting characters, and prefixes over 1,023 UTF-8 bytes are rejected. Nothing is case-folded, trimmed or Unicode-normalized. Folders chosen by navigation already exist in S3 and are used as returned.

A destination is reported as an existing folder (something is visible under it, or it is the root), a new or empty folder (nothing visible), or unverified (listing it is not permitted). A failed listing never counts as "does not exist": network and other operational failures stop the run. The upload phase will ask for confirmation before using a new or unverified prefix.

## Known gaps before release

- Ctrl+C exits with status 1 (treated as cancel) in the SSO prompt and the folder prompt. Consistent interrupt handling (for example status 130) is tracked for completion before the final release.
- Listing does not request `EncodingType=url`, so an object key containing characters that XML 1.0 cannot represent may make a listing fail. The run then stops with an error; nothing is guessed.
- The Identity Center role suffix format (16 lowercase hexadecimal characters) is inferred from AWS's published examples and was confirmed once against a real role on 2026-12-15 without revealing it. AWS documents the suffix only as unique; if the format changes, verification fails closed.

## Acceptance record

Sanitized results of operator-run live checks are kept in [docs/acceptance.md](docs/acceptance.md).

## Live-test policy design

The future live runner will require a separate, user-maintained `live-policy.json` in the same machine-local config directory. Its required fields are `accountId`, `permissionSet`, `bucket`, `expectedBucketOwner`, and the approved literal `prefix` ending in a slash. Provision it from independently approved values. Copying the runtime config automatically would let one configuration mistake change both the destination and its guard.

The runner must fail closed when the policy is missing, invalid, or inconsistent with the verified identity, bucket owner, or proposed request. Construct the exact key from the approved prefix and one generated synthetic basename. Recheck equality at the write boundary. Before each write attempt, show the operation, identity, bucket, exact key, synthetic local file and purpose, and wait for explicit approval. Restrict a collision test to the key created successfully by that run. Report retained keys for coordinated cleanup. Ordinary CLI usage has its own destination selection and confirmation.

## Repository hygiene

Use synthetic identifiers in source, fixtures and documentation. Review the entire staged diff and lockfile before committing. Supplement review with a staged credential and private-identifier scan. When available, Gitleaks can scan staged changes with redaction. Its built-in rules look for secrets and still require a separate organization-specific review. See [Gitleaks](https://github.com/gitleaks/gitleaks).
