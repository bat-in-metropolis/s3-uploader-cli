# bb-upload

A TypeScript CLI for uploading one local document to Amazon S3. The foundation release supports help and version output. File uploads, AWS authentication, folder browsing, dry run, clipboard support, and global installation are planned for subsequent phases. The executable currently makes no AWS requests.

## Run locally

Development targets macOS, Node.js 26.14.0 LTS and pnpm 10.15.1. With nvm loaded, run these commands in the checkout. Each invocation selects the project's pinned Node version for that child process.

```sh
nvm exec 26.14.0 pnpm install --frozen-lockfile
nvm exec 26.14.0 pnpm dev --help
nvm exec 26.14.0 pnpm build
nvm exec 26.14.0 pnpm start --version
```

`pnpm dev` uses Node's native TypeScript support. `pnpm build` compiles ESM with plain `tsc` and marks the macOS executable `dist/cli.js` runnable. Rebuild after editing source to update `pnpm start`. The package bin name is `bb-upload`. Its current development shebang uses the active Node. The later global install will bind the command to the pinned runtime and verify it from an older-Node project.

Help and version exit with 0, invalid arguments with 2, and a file argument with 1 while upload support is unavailable.

## Development checks

Use the pinned runtime for each command, for example `nvm exec 26.14.0 pnpm test`.

| Script                              | Purpose                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `pnpm typecheck`                    | Check source, tests and Vitest configuration under strict TypeScript rules |
| `pnpm test` / `pnpm test:watch`     | Run the offline test suite once or in watch mode                           |
| `pnpm test:coverage`                | Collect V8 coverage                                                        |
| `pnpm lint`                         | Check ESLint rules                                                         |
| `pnpm format` / `pnpm format:check` | Apply or verify Prettier formatting                                        |

`src/cli.ts` parses arguments, directs output to stdout or stderr, and returns an exit status. Only the executable entry sets the process exit code. Tests in `test/unit/` invoke the same parser with captured output. Later workflow tests will mock the AWS SDK. Vitest discovers tests only under `test/`.

## Planned local configuration

The planned config path is `$XDG_CONFIG_HOME/bb-upload/config.json` when the XDG base is absolute, otherwise `~/.config/bb-upload/config.json`. The foundation does not load this file. [config.example.json](config.example.json) illustrates the settings using fictional values. The caller account and expected bucket owner are independent. Verify a candidate owner using read-only HeadBucket with ExpectedBucketOwner before live use.

Keep actual settings outside the checkout. The planned credential source is the existing IAM Identity Center profile via the SDK's explicit `fromSSO` provider. The AWS CLI handles interactive SSO login. Account and destination settings identify the intended resources and must never contain credentials.

## Live-test policy design

The future live runner will require a separate, user-maintained `live-policy.json` in the same machine-local config directory. Its required fields are `accountId`, `permissionSet`, `bucket`, `expectedBucketOwner`, and the approved literal `prefix` ending in a slash. Provision it from independently approved values. Copying the runtime config automatically would let one configuration mistake change both the destination and its guard.

The runner must fail closed when the policy is missing, invalid, or inconsistent with the verified identity, bucket owner, or proposed request. Construct the exact key from the approved prefix and one generated synthetic basename. Recheck equality at the write boundary. Before each write attempt, show the operation, identity, bucket, exact key, synthetic local file and purpose, and wait for explicit approval. Restrict a collision test to the key created successfully by that run. Report retained keys for coordinated cleanup. Ordinary CLI usage has its own destination selection and confirmation.

## Repository hygiene

Use synthetic identifiers in source, fixtures and documentation. Review the entire staged diff and lockfile before committing. Supplement review with a staged credential and private-identifier scan. When available, Gitleaks can scan staged changes with redaction. Its built-in rules look for secrets and still require a separate organization-specific review. See [Gitleaks](https://github.com/gitleaks/gitleaks).
