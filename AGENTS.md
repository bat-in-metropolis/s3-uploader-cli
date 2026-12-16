# Engineering instructions

## Purpose and implementation

- Build a small, macOS-first CLI for uploading one explicitly confirmed local file to a user-selected S3 destination. Follow the approved phase boundaries. Obtain approval before advancing to the next phase.
- Use the Node version in `.nvmrc` for project commands, the exact pnpm version in `packageManager`, strict TypeScript, ESM, and plain tsc. Pin direct dependencies and commit the pnpm lockfile. Use pnpm exclusively. Changes to shell configuration, PATH, nvm defaults or existing Node installations require explicit approval.
- Keep argument parsing, file validation, configuration, AWS operations, and output cohesive. Inject external effects through functions when tests need control. Add dependencies as their features land.
- Keep actual configuration outside the checkout at the absolute XDG config base or `~/.config/bb-upload/config.json` (under the `bb-upload` directory in either case). Only synthetic examples belong in Git.

## AWS safety

- Reuse the existing SSO profile through explicit SDK credential resolution. Leave existing profiles and SSO settings alone. Never create permanent access keys or directly inspect, copy or expose credential files or SSO token caches.
- Never place access keys, tokens, credentials, headers containing secrets, or document contents in project files, fixtures, logs, errors, documentation or generated artifacts.
- Verify the expected account and role via STS before writing. Verify the expected bucket owner independently. Use atomic conditional uploads with `IfNoneMatch: "*"`. Display the full destination and require explicit confirmation, defaulting to No.
- Never overwrite, replace or delete existing objects. Never change AWS infrastructure, IAM, bucket settings, ACLs or encryption defaults. Never execute destructive AWS operations. Treat every prefix as part of the real bucket.
- Default tests use synthetic inputs and mocked AWS responses. Keep the live runner outside ordinary test discovery. Automated live writes are permitted only inside the separately approved application testing prefix and only with generated harmless files.
- Any automated live runner must enforce the independent machine-local live policy described in the README. Operator-run live writes follow README 'Live testing', with explicit approval per write. A runner must block mismatched account, permission set, bucket, owner, prefix, or exact generated key, must never infer the allowlist from the runtime destination, and must provide no bypass.
- Before every development write attempt, state the operation, verified account and role, bucket, exact object key, synthetic file and purpose. Wait for explicit approval. For a collision test, use only the object created specifically for that run. Report exact remaining keys privately to the operator. Never delete test objects automatically.

## Git and verification

- Keep actual account IDs, bucket names, permission sets, SSO URLs, company addresses, production keys and internal infrastructure details out of tracked files, fixtures, examples, live scripts, and commit messages. Verify commit metadata is suitable for publication.
- Establish ignore rules before creating local settings. Keep local config, environment files, keys, credential files, logs, build output, and generated machine-specific launchers out of version control. Ignore rules do not protect already-tracked files.
- Before each commit, inspect all staged changes, including newly tracked files and lockfile entries. Scan staged content for credentials and organization-specific identifiers, using redacted output or filenames only. Use Gitleaks if available. Global tool installation requires approval. Never commit a suspected secret.
- Make focused local commits. Do not rewrite history, change remotes, or push without explicit approval.
- Exercise the normal CLI entry point. Run relevant tests, type checking, linting, formatting and build verification before claiming completion. Report actual commands and results, distinguish mocked or offline checks from live tests, and disclose unverified behavior.
