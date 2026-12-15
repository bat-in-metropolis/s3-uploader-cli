# Live acceptance record

Sanitized results of operator-run live checks. The operator ran every check
in their own terminal against the real AWS account and bucket and reported
only pass/fail results, exit codes and status phrases. No account IDs, bucket
names, profile names, Regions, folder names or session names are recorded
here.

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
