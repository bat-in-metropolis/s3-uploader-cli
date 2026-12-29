import {
  formatSize,
  MAX_LARGE_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES,
} from "./local-file.ts";

/**
 * The text of `bb-upload --guide`. The options section is the same help that
 * commander generates, so options are defined in one place only. Examples use
 * fictional names.
 */
export function formatGuide(optionsHelp: string): string {
  return `bb-upload guide

Uploads one local file to a configured Amazon S3 bucket, after checking who you
are signed in as and which bucket you are writing to.

COPYING A FILE PATH IN FINDER
  Select the file and press Option + Command + C to copy its absolute path.
  Paste it at the "Enter file path" prompt, without adding quotes. If the paste
  shows backslashes (My\\ File.pdf), that works too: the text is used as it is
  first, and unescaped only if no file exists under it.
  On the command line, quote a path that contains spaces.

INTERACTIVE UPLOAD
  Run bb-upload with no argument, then:
    1. Enter the file path. The file is checked before anything else.
    2. Choose a bucket (with a multi-bucket configuration).
    3. Sign in if asked, then choose a destination folder with the arrow keys.
    4. Read the upload summary and confirm. The default answer is No.
  After the upload you see the object details, and the Object URL is copied to
  the clipboard. Ctrl+C before the upload is sent cancels it. During the
  transfer, the first Ctrl+C waits for S3's answer; a second stops waiting, and
  the outcome is then unknown (exit 3).

BUCKETS AND DESTINATIONS
  Only buckets in your configuration file can be used
  (~/.config/bb-upload/config.json, or under XDG_CONFIG_HOME).
  --bucket <name> must match a configured name exactly. Each bucket has its own
  profile, account, permission set, owner and Region.
  --dest <prefix> names a folder instead of browsing; "/" is the bucket root.
  A folder that does not exist yet (nothing is visible under it), or one that
  cannot be listed, needs an extra confirmation. The object is named as you
  typed or pasted the file name, including its case.
  Without a terminal, only a dry run works, and it needs the file, --dest and,
  with a multi-bucket configuration, --bucket.

EXAMPLES
  bb-upload
  bb-upload report.pdf
  bb-upload "~/Documents/Quarterly Report.pdf"
  bb-upload report.pdf --bucket example-public-assets
  bb-upload report.pdf --bucket example-public-assets --dest legal/
  bb-upload video.mp4 --allow-large-file
  bb-upload report.pdf --dry-run
  bb-upload report.pdf --no-copy

FILE SIZE AND LARGE FILES
  Up to ${formatSize(MAX_UPLOAD_BYTES)}: accepted.
  Over that, up to ${formatSize(MAX_LARGE_UPLOAD_BYTES)}: add --allow-large-file.
  Larger: always refused. Empty files and symbolic links are refused too.
  A large file is sent in a single request with no resume, and the transfer
  prints no progress. Uploads near the limit have not been verified against
  Amazon S3 yet.

DRY RUN
  --dry-run runs every read-only check and shows the summary, then stops. It
  sends no upload request. It cannot test whether you are allowed to upload.

SAFETY
  - Your account and permission set are verified, and the bucket's owner and
    Region, before anything is listed or written.
  - S3 refuses the upload if an object currently exists at the key. This does
    not cover a key whose current version is a delete marker; in a bucket with
    versioning suspended, that can permanently replace an older version.
  - Nothing is ever deleted, and no access or bucket setting is changed.
  - bb-upload does not check who can read an object. The public access shown is
    what your configuration declares. An upload to a public bucket may be
    readable by anyone at once, and bb-upload cannot take it back.
  - .html, .svg and .js files can run script on a website that serves them.
  - The copied Object URL is the S3 address, not a website or CDN address.
  - The upload is attempted once. It is never retried automatically.

EXIT CODES
  0    Uploaded, dry run completed, help, guide or version
  1    Nothing was uploaded: a file, configuration, identity or bucket problem,
       an answer of No, Cancel, or a refusal by S3
  2    Wrong usage: bad arguments or --dest, unknown or missing --bucket, or
       no terminal when one is needed (including no file argument without one)
  3    Outcome unknown. Check the key before trying again
  130  Cancelled with Ctrl+C before the upload was sent

COMMON ERRORS
  "larger than the default limit"    Add --allow-large-file.
  "File not found"                   Check the path; remove any added quotes.
  "Configuration file not found"     Create it from config.example.json.
  "SSO session ... expired"          Answer Yes to sign in, or run
                                     aws sso login --profile <profile>.
  "unknown bucket"                   Use one of the names listed in the error.
  "already exists at this key"       Choose another folder or rename the file.
  Exit 3                             Look for the printed key, size and
                                     SHA-256 in S3 before uploading again.

OPTIONS
${optionsHelp}`;
}
