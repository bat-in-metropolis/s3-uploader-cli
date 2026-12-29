#!/bin/sh
# Offline acceptance for bb-upload v2. Run from the repository root after
# `pnpm build`, with the Node version in .nvmrc on PATH. It uses a temporary
# HOME and the fictional config.example.json, so real configuration and AWS
# files are never read.
#
# Exit status: 0 when all cases pass, 1 when any case fails, 2 when the checks
# could not be set up. BB_UPLOAD_CLI tests another CLI file instead of
# dist/cli.js, to show that this script can fail.
set -u

EXPECTED_CASES=13
T=""
FILES="at100.bin over100.bin at200.bin over200.bin"

die() {
  echo "SETUP FAILED: $*" >&2
  exit 2
}

cleanup() {
  [ -n "$T" ] && [ -d "$T" ] || return 0
  for f in $FILES "report file.txt" out err .config/bb-upload/config.json; do
    rm -f "$T/$f"
  done
  rmdir "$T/.config/bb-upload" "$T/.config" "$T" 2>/dev/null ||
    echo "warning: unexpected files left in $T" >&2
}

REPO="$(pwd)"
CLI="${BB_UPLOAD_CLI:-$REPO/dist/cli.js}"
# The cases run from a temporary directory, so both paths must be absolute.
case "$CLI" in /*) ;; *) CLI="$REPO/$CLI" ;; esac
NODE="$(command -v node)" || die "node is not on PATH"
[ -f "$REPO/.nvmrc" ] || die "run from the repository root"
[ "$("$NODE" --version)" = "v$(cat "$REPO/.nvmrc")" ] ||
  die "Node $(cat "$REPO/.nvmrc") is required (see .nvmrc)"
[ -f "$CLI" ] || die "$CLI not found; run pnpm build"
[ -f "$REPO/config.example.json" ] || die "config.example.json not found"
VERSION="$("$NODE" -p 'require(process.argv[1]).version' "$REPO/package.json")" ||
  die "could not read the package version"

T="$(mktemp -d "${TMPDIR:-/tmp}/bb-upload-acceptance.XXXXXX")" ||
  die "could not create a temporary directory"
[ -n "$T" ] && [ -d "$T" ] || die "no temporary directory"
trap cleanup EXIT
trap 'exit 2' HUP INT TERM
T="$(cd "$T" && pwd)" || die "could not resolve the temporary directory"

mkdir -p "$T/.config/bb-upload" || die "could not create the config folder"
cp "$REPO/config.example.json" "$T/.config/bb-upload/config.json" ||
  die "could not copy the configuration"
cd "$T" || die "could not enter the temporary directory"
echo test >"report file.txt" || die "could not create the report file"
make_file() {
  dd if=/dev/zero of="$1" bs=1 count=0 seek="$2" 2>/dev/null ||
    die "could not create $1"
}
make_file at100.bin 104857600
make_file over100.bin 104857601
make_file at200.bin 209715200
make_file over200.bin 209715201

total=0
failed=0
problems=""

# run <expected exit status> [CLI arguments...]
run() {
  expected="$1"
  shift
  total=$((total + 1))
  problems=""
  echo "\$ bb-upload $*"
  env -i HOME="$T" XDG_CONFIG_HOME="$T/.config" PATH="$PATH" \
    AWS_EC2_METADATA_DISABLED=true "$NODE" "$CLI" "$@" </dev/null >out 2>err
  code=$?
  [ "$code" = "$expected" ] ||
    problems="$problems
  exit status $code, expected $expected"
}

# has|lacks <out|err> <literal text>
has() {
  grep -qF -e "$2" "$1" || problems="$problems
  std$1 does not contain: $2"
}
lacks() {
  if grep -qF -e "$2" "$1"; then
    problems="$problems
  std$1 must not contain: $2"
  fi
}
empty() {
  [ ! -s "$1" ] || problems="$problems
  std$1 is not empty"
}

done_case() {
  if [ -z "$problems" ]; then
    echo "PASS"
  else
    failed=$((failed + 1))
    echo "FAIL$problems"
    head -3 err | sed "s|$T|<tmp>|g; s|^|  stderr: |"
  fi
  echo
}

# The run stopped at the fictional SSO profile: the file passed validation and
# the named bucket's own profile was used.
reached_profile() {
  has err "AWS profile example-site is missing or is not configured"
  has err "No file was uploaded."
  lacks err "larger than"
  lacks err "example-sso"
  empty out
}

D="--dest reports/ --dry-run"
B="--bucket example.test"

run 0 --version
[ "$(cat out)" = "$VERSION" ] || problems="$problems
  stdout is not the version $VERSION"
empty err
done_case

run 0 --help
has out "Usage: bb-upload [options] [file]"
for option in "--bucket <name>" "--allow-large-file" "--dest <prefix>" \
  "--dry-run" "--no-copy" "--guide" 'Run "bb-upload --guide"'; do
  has out "$option"
done
lacks out "EXIT CODES"
empty err
done_case

run 0 --guide
for heading in "bb-upload guide" "COPYING A FILE PATH" "INTERACTIVE UPLOAD" \
  "BUCKETS AND DESTINATIONS" "FILE SIZE AND LARGE FILES" "DRY RUN" "SAFETY" \
  "EXIT CODES" "COMMON ERRORS" "104,857,600 bytes" "209,715,200 bytes"; do
  has out "$heading"
done
empty err
done_case

run 2
has err "no file was given and no terminal is available"
empty out
done_case

# shellcheck disable=SC2086 # $D and $B are deliberately split into arguments
{
  run 2 "report file.txt" $D
  has err "Use --bucket <name>"
  has err "example-document-assets, example.test"
  empty out
  done_case

  run 2 "report file.txt" $D --bucket nope
  has err 'unknown bucket "nope"'
  lacks err "AWS profile"
  empty out
  done_case

  run 1 missing.txt $D $B
  has err "File not found:"
  has err "missing.txt"
  lacks err "AWS profile"
  empty out
  done_case

  run 1 at100.bin $D $B
  reached_profile
  done_case

  run 1 over100.bin $D $B
  has err "is 104,857,601 bytes"
  has err "larger than the default limit"
  has err "--allow-large-file"
  lacks err "AWS profile"
  empty out
  done_case

  run 1 over100.bin $D $B --allow-large-file
  reached_profile
  done_case

  run 1 at200.bin $D $B --allow-large-file
  reached_profile
  done_case

  run 1 over200.bin $D $B --allow-large-file
  has err "is 209,715,201 bytes"
  has err "larger than the maximum supported size"
  lacks err "run again with --allow-large-file"
  lacks err "AWS profile"
  empty out
  done_case

  run 1 "report file.txt" $D $B
  reached_profile
  done_case
}

echo "$total cases, $failed failed"
[ "$total" -eq "$EXPECTED_CASES" ] || {
  echo "expected $EXPECTED_CASES cases, ran $total"
  exit 1
}
[ "$failed" -eq 0 ]
