# Live acceptance record

Sanitized results of operator-run live checks. The operator ran every check
in their own terminal against the real AWS account and bucket and reported
only pass/fail results, exit codes and status phrases. No account IDs, bucket
names, profile names, Regions, folder names or session names are recorded
here.

## v2 offline verification (branch `feature/v2`)

Offline checks were run by the assistant; it ran no live AWS check. Live
results are the operator's, in the next section.

| Change                        | Offline result | Operator acceptance        |
| ----------------------------- | -------------- | -------------------------- |
| Read error during upload      | 710 tests pass | Not tested manually        |
| Large file opt-in (200 MiB)   | 728 tests pass | Live 200 MiB test deferred |
| Optional file and path prompt | 743 tests pass | Passed                     |
| Multi-bucket configuration    | 787 tests pass | Passed (dry runs)          |
| Help and usage guide          | 792 tests pass | Passed                     |
| Final regression and review   | 795 tests pass | Passed (13 offline cases)  |
| Escaped path at the prompt    | 825 tests pass | Passed (see below)         |

Manual result before the fix in `825201e`: a literal path pasted with `pbcopy`
passed; a path copied with Option + Command + C arrived backslash-escaped and
was reported as not found.

Operator retest of `825201e`, offline with a fictional configuration and a file
name containing spaces, an apostrophe and an accented character:

| Check                                                                                    | Result        |
| ---------------------------------------------------------------------------------------- | ------------- |
| Path copied with Option + Command + C (arrived escaped): accepted, bucket selector shown | Passed        |
| Literal path copied with `pbcopy`: accepted                                              | Passed        |
| Choosing a fictional bucket: its missing AWS SSO profile is rejected                     | Passed        |
| Temporary files removed                                                                  | Passed        |
| Screenshot file name                                                                     | Not performed |

Not covered by this retest: the upload summary for a pasted path (it needs a
live read-only run), and any AWS request.

### Offline acceptance script

After `pnpm build`, `sh scripts/acceptance-offline.sh` runs 13 cases against
the built CLI with a temporary `HOME` and the fictional example configuration.
Each case checks the exit status and the output. Exit status: 0 all passed, 1 a
case failed, 2 setup failed. Checked on purpose: it exits 1 for a CLI that
crashes, for a stand-in that returns only the expected exit statuses, and for a
build whose default size limit was changed.

## v2 live acceptance (operator-run, reported 2026-12-29)

No names, account identifiers, keys or URLs are recorded here.

| Check                                                                                            | Result                                                                      |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Final offline acceptance script                                                                  | 13/13 passed                                                                |
| Unknown bucket name                                                                              | Rejected, exit 2                                                            |
| Dry run with an explicit destination                                                             | Exit 0                                                                      |
| Path copied from Finder, then interactive folder navigation                                      | Exit 0                                                                      |
| Three configured buckets: same profile and account verified; owner, Region and ListBucket checks | Passed                                                                      |
| Dry runs with the v2 configuration                                                               | Passed, exit 0                                                              |
| Interactive bucket selector                                                                      | Passed                                                                      |
| One approved synthetic upload into the existing sandbox prefix                                   | Exit 0; overview shown; SHA-256 matched; clipboard copy reported successful |

### Deferred, approved by the owner

- Live uploads to the two additional website buckets. Their upload permission
  is **unverified**, and no test folders are to be created in them.
- A live 200 MiB upload.
- Confirmation of the public access and versioning state of the buckets.

## Phase 8: global installation acceptance and approval (2026-12-16, commit `eefc44b`)

Read-only: the installed `bb-upload` command was run by the operator in a new
terminal, from a temporary directory whose name contains spaces, with a
synthetic temporary file. The check ran twice, once with Node.js 22.11.0
active and once with Node.js 26.14.0 active. It made only STS, HeadBucket
and ListObjectsV2 requests; nothing was uploaded.

| Check                                                           | Node 22.11.0 active | Node 26.14.0 active |
| --------------------------------------------------------------- | ------------------- | ------------------- |
| `bb-upload` resolves to `~/.local/bin/bb-upload`                | Pass                | Pass                |
| Runs outside the checkout, paths with spaces                    | Pass                | Pass                |
| AWS identity and bucket verification                            | Pass                | Pass                |
| M1: explicit destination (approved sandbox prefix), `--dry-run` | Exit 0              | Exit 0              |
| M2: interactive folder selection, then Ctrl+C                   | Exit 130            | Exit 130            |
| "Cancelled with Ctrl+C. No file was uploaded." shown            | Pass                | Pass                |
| Active shell Node version unchanged afterwards                  | Pass                | Pass                |
| Local cleanup (`rm` then `rmdir`)                               | Pass                | Pass                |

Offline checks before this (run by the assistant, no AWS requests): install
from a Node 22 shell; `--version`, `--help`, missing file, folder, empty file,
invalid `--dest`, unknown option and no-terminal cases with Node 26.14.0,
22.11.0, 24.23.0 and Homebrew 22.23.1 active, all with the expected exit
statuses; a dry run with no configuration stopping before AWS; uninstall,
reinstall and relink. Phase 8 and its five decisions were approved after
these checks, completing the project.

## Phase 7: Ctrl+C acceptance and approval (2026-12-16, commit `0cf7982`)

Read-only: an interactive `--dry-run` of a synthetic temporary file, run with
the pinned Node binary directly. It made only STS, HeadBucket and
ListObjectsV2 requests; nothing was uploaded.

| Check                                                                               | Result |
| ----------------------------------------------------------------------------------- | ------ |
| Interactive folder selector shown                                                   | Pass   |
| Ctrl+C at the folder selector prints "Cancelled with Ctrl+C. No file was uploaded." | Pass   |
| Exit status                                                                         | 130    |
| Local cleanup of the synthetic file (`rm` then `rmdir`)                             | Pass   |

Phase 7 and its five decisions were approved after this check.

## Phases 5 and 6: live acceptance and approval (2026-12-16, commit `5d33135`)

One operator-run upload of a new synthetic text file to a new, uniquely named
key under the approved sandbox prefix, followed by a collision attempt with
the same file and key. Nothing was deleted, and no folder marker was created.
Phases 5 and 6 were approved after these results.

| Check                                                               | Result                                  |
| ------------------------------------------------------------------- | --------------------------------------- |
| Node 26.14.0 and build                                              | Pass                                    |
| Expired SSO session detected; interactive sign-in                   | Pass                                    |
| Identity, bucket owner and Region verification                      | Pass                                    |
| Conditional upload (A1)                                             | Pass, exit 0                            |
| Object overview                                                     | Complete, no permission warning         |
| Stored size, content type, last modified, storage class, encryption | Shown                                   |
| SHA-256 shown by bb-upload                                          | Matches the local file                  |
| A2: clipboard compared immediately after the run                    | Exact Object URL                        |
| A3: independent HeadObject (AWS CLI) and SHA-256                    | Exit 0; exact match                     |
| A4: object snapshot (ETag, last modified, version ID)               | Exit 0                                  |
| C1: second upload of the same file to the same key                  | Rejected: object already exists; exit 1 |
| C2: object after the collision attempt                              | Unchanged                               |
| C3: clipboard after the collision attempt                           | Unchanged                               |

The earlier inconclusive clipboard comparison (below) did not reproduce when
the comparison ran in the same command block as the upload. No clipboard
change was needed.

## Phase 6: first live upload (2026-12-16, commit `ce26047`)

One operator-run upload of a synthetic text file to a new, uniquely named key
under the approved sandbox prefix. The object was not deleted or modified
afterwards.

| Check                                                        | Result                                           |
| ------------------------------------------------------------ | ------------------------------------------------ |
| Identity, bucket owner and Region verification               | Pass                                             |
| Upload to a new prefix (conditional PutObject)               | Pass, exit 0                                     |
| Object confirmed independently in the AWS console            | Pass                                             |
| Object URL, S3 URI, ARN, ETag and version ID shown           | Correct                                          |
| HeadObject for the specific version                          | HTTP 403 AccessDenied                            |
| Ordinary HeadObject, with and without checksum mode          | Pass                                             |
| HeadObject with `If-Match` (uploaded ETag) and checksum mode | Pass; version ID equals the PutObject version ID |
| Local SHA-256 compared with S3 `ChecksumSHA256`              | Exact match                                      |
| Clipboard copy                                               | Reported copied; independent comparison failed   |

The clipboard comparison was run as a separate command after the upload, and
other commands were copied in between, so the result is inconclusive and not
treated as a defect. A combined upload-and-compare check is the next step.
The denied version-specific HeadObject led to a single `If-Match` fallback
(after `ce26047`); the collision test ran in the next session (above).

## Phases 5 and 6: read-only acceptance (2026-12-16)

No upload had been performed with bb-upload at the time of these checks.

| Check                                                                                           | Result                                 |
| ----------------------------------------------------------------------------------------------- | -------------------------------------- |
| Phase 5 R1-R4 (no terminal; dry runs to the approved test folder, a new subfolder, interactive) | Pass                                   |
| Phase 6 P1 (`--help` lists `--no-copy`)                                                         | Pass                                   |
| Phase 6 P2 (dry run shows the Object URL; no overview; clipboard not used)                      | Pass                                   |
| SSO authentication and STS identity verification                                                | Pass                                   |
| Bucket owner and Region verification                                                            | Pass                                   |
| Node 26.14.0                                                                                    | Verified                               |
| GetBucketVersioning (AWS CLI and console)                                                       | AccessDenied: versioning state unknown |
| Basic HeadObject access (AWS CLI)                                                               | Pass                                   |

Only one visible current object exists under the sandbox prefix (an existing
README). Version-specific HeadObject and checksum retrieval are not yet
verified.

## Phase 3: AWS authentication and configuration (2026-12-15)

All checks were read-only (STS GetCallerIdentity, S3 HeadBucket).

| Check                                               | Result                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------ |
| Configured SSO profile exists                       | Pass                                                                           |
| SSO login                                           | Pass                                                                           |
| Identity Center role suffix format                  | Pass: 16 characters, lowercase hexadecimal (value not recorded)                |
| Account matches `accountId`                         | Pass                                                                           |
| Role matches `permissionSet`                        | Pass                                                                           |
| HeadBucket with `--expected-bucket-owner` (AWS CLI) | Pass: exit 0, bucket owner confirmed                                           |
| Bucket Region via GetBucketLocation                 | Not permitted for the role (exit 254); deferred to Phase 4 HeadBucket metadata |
| CLI verifies identity                               | Pass: identity verified, exit 1 (upload not yet implemented at the time)       |
| Wrong `permissionSet` refused                       | Pass: refused, exit 1                                                          |
| Wrong `accountId` refused                           | Pass: refused, exit 1                                                          |

## Phase 4: S3 folder navigation and destination selection (2026-12-15)

All checks were read-only (STS GetCallerIdentity, S3 HeadBucket and
ListObjectsV2), against commit `2dd4e7a`. Wrong-owner and wrong-Region checks
used temporary configuration copies under a temporary `XDG_CONFIG_HOME`. The
operator confirmed that each replacement was applied, that the temporary
files were removed, and that the real configuration was not modified.

| Check                           | Mode               | Result                                            |
| ------------------------------- | ------------------ | ------------------------------------------------- |
| Interactive folder navigation   | interactive        | Pass                                              |
| Nonexistent prefix              | `--dest`           | Pass                                              |
| G1: wrong `expectedBucketOwner` | `--dest /`         | Pass: bucket access denied, stopped, exit 1       |
| G2: wrong `expectedBucketOwner` | `--dest <folder>/` | Pass: bucket access denied, stopped, exit 1       |
| G3: wrong `expectedBucketOwner` | interactive        | Pass: bucket access denied, stopped, exit 1       |
| F1: wrong `region`              | `--dest /`         | Pass: Region mismatch identified, stopped, exit 1 |
| F2: wrong `region`              | `--dest <folder>/` | Pass: Region mismatch identified, stopped, exit 1 |
| F3: wrong `region`              | interactive        | Pass: Region mismatch identified, stopped, exit 1 |

In all six G and F runs, no "Verified bucket" message and no folder prompt
appeared. A successful navigation run also confirmed that the real bucket
returns its Region in the HeadBucket response, which the Region check relies on.

Phase 4 was approved after independent source review of commit `2dd4e7a`.
