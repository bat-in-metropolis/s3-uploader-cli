# bb-upload: the basic workflow

This guide explains what happens, step by step, when you type:

```sh
bb-upload ~/Downloads/report.pdf
```

It assumes you have never built a command-line tool. It avoids code. When you
finish, you should be able to explain the whole application out loud. For the
source-level version of the same story, read
[DETAILED-WORKFLOW.md](DETAILED-WORKFLOW.md).

All account numbers, bucket names and folder names in this guide are
fictional placeholders.

The steps below describe the single-bucket flow. v2 adds a file path prompt,
several buckets, a 200 MiB opt-in and `--guide`: see
[V2-CHANGES.md](V2-CHANGES.md).

---

## 1. What bb-upload does, in one paragraph

bb-upload copies **one file** from your Mac to **one place** in Amazon S3 (a
cloud storage service), and it is extremely careful about it. Before uploading
it proves who you are signed in as, proves the storage bucket belongs to the
right company account, shows you exactly where the file will go, and asks you
to confirm. The upload itself is built so that it can **never overwrite** a
file that already exists there. Afterwards it shows details of the stored file
and copies its web address (URL) to your clipboard.

---

## 2. A few words you will see everywhere

| Word                             | Plain meaning                                                                                                                                                           |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Terminal**                     | The window where you type commands.                                                                                                                                     |
| **Shell**                        | The program inside the terminal that reads your command and starts other programs. On your Mac it is `zsh`.                                                             |
| **CLI** (command-line interface) | A program you use by typing commands instead of clicking. bb-upload is a CLI.                                                                                           |
| **Process**                      | A running program. Every command you run becomes a process.                                                                                                             |
| **PATH**                         | A list of folders the shell searches, in order, to find a command by name.                                                                                              |
| **Exit code**                    | A small number a program returns when it finishes. `0` means success. Other numbers describe what went wrong. Scripts use it to decide what to do next.                 |
| **stdout / stderr**              | Two output channels of a program. Normal results go to stdout ("standard output"); problems and warnings go to stderr ("standard error"). Both appear in your terminal. |
| **Node.js**                      | The program that runs JavaScript outside the browser. bb-upload is written in TypeScript, compiled to JavaScript, and run by Node.js.                                   |
| **AWS**                          | Amazon Web Services, Amazon's cloud.                                                                                                                                    |
| **S3, bucket, object, key**      | S3 stores files ("objects") inside named containers ("buckets"). Each object has a **key**: its full name inside the bucket, such as `legal/pdf/report.pdf`.            |
| **Prefix / "folder"**            | S3 has no real folders. A key that contains `/` _looks_ like a path, so `legal/pdf/` is called a prefix and shown as a folder.                                          |
| **AWS account**                  | A separate AWS "space" identified by a 12-digit number. Your company may have many.                                                                                     |
| **Region**                       | The geographic location of AWS servers, such as `us-west-2`.                                                                                                            |
| **SSO** (IAM Identity Center)    | Company single sign-on for AWS. You sign in once in the browser, then tools get short-lived credentials.                                                                |
| **Profile**                      | A named entry in your AWS configuration (`~/.aws/config`) that says which SSO account and role to use.                                                                  |
| **Role / permission set**        | What you are allowed to do in the account. Your SSO "permission set" becomes a role in AWS.                                                                             |
| **Credentials**                  | Temporary secret keys that prove a request comes from you. They expire.                                                                                                 |
| **STS**                          | AWS Security Token Service. bb-upload asks it one question: "who am I signed in as?"                                                                                    |

---

## 3. The big picture

```mermaid
flowchart LR
    User(("You")) --> Terminal["Terminal + zsh shell"]
    Terminal --> Launcher["Global launcher<br/>~/.local/bin/bb-upload"]
    Launcher --> App["bb-upload application<br/>running on Node.js 26"]

    App <--> FS[("Your Mac's files<br/>report.pdf, config.json")]
    App --> AWSCLI["AWS CLI<br/>only for: aws sso login"]
    AWSCLI <--> Browser["Browser sign-in<br/>(company SSO)"]
    App --> SDK["AWS SDK<br/>(library inside the app)"]
    SDK <--> SSO["AWS SSO portal<br/>gives temporary credentials"]
    SDK <--> STS["AWS STS<br/>who am I?"]
    SDK <--> S3[("Amazon S3<br/>the bucket")]
    App --> Clip["macOS clipboard<br/>via pbcopy"]
```

### What each piece is, and why it is needed

| Technology                                 | What it is                                                                            | Why bb-upload needs it                                                                                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Terminal and zsh**                       | Where you type the command, and the program that starts it.                           | It finds `bb-upload`, expands `~` to your home folder and passes your words to the app.                                                                                   |
| **Global launcher**                        | A tiny generated script in the project folder, linked from `~/.local/bin`.            | It makes `bb-upload` work in any folder and always starts the app with Node.js 26.14.0.                                                                                   |
| **Node.js 26**                             | The JavaScript runtime.                                                               | It runs the compiled application.                                                                                                                                         |
| **Your files**                             | `report.pdf` and the settings file `~/.config/bb-upload/config.json`.                 | The file is what gets uploaded. The settings file says which account, role, bucket and Region are the _right_ ones.                                                       |
| **AWS CLI** (`aws`)                        | Amazon's official command-line tool, installed separately.                            | Used for exactly one thing: `aws sso login`, which opens the browser so you can sign in when your session has expired.                                                    |
| **AWS SDK**                                | Amazon's JavaScript library, built into bb-upload.                                    | Every actual AWS request (STS and S3) goes through it. It turns your SSO sign-in into temporary credentials, signs each request, sends it over HTTPS and reads the reply. |
| **AWS SSO portal**                         | The AWS service behind company sign-in.                                               | Exchanges your sign-in token for temporary credentials. The SDK talks to it automatically.                                                                                |
| **AWS STS**                                | AWS's identity service.                                                               | Answers "which account and role are these credentials for?" so bb-upload can refuse the wrong account.                                                                    |
| **Amazon S3**                              | The storage service.                                                                  | Holds the bucket: bb-upload checks the bucket, lists folders, uploads the file and reads its details back.                                                                |
| **Clipboard (`pbcopy`)**                   | A built-in macOS command that puts text on the clipboard.                             | Copies the uploaded file's URL so you can paste it.                                                                                                                       |
| **Commander** and **Inquirer** (libraries) | Commander reads command-line options. Inquirer draws interactive menus and questions. | Commander understands `--dest`, `--dry-run`, `--help`. Inquirer draws the arrow-key folder menu and the yes/no questions.                                                 |

---

## 4. The complete journey in one picture

```mermaid
flowchart TD
    A["You type: bb-upload ~/Downloads/report.pdf"] --> B["zsh expands ~ and searches PATH"]
    B --> C["Finds ~/.local/bin/bb-upload<br/>a link to the launcher"]
    C --> D["Launcher replaces itself with<br/>Node.js 26 running bb-upload"]
    D --> E["Read the command-line words<br/>file path and options"]
    E --> F{"Options valid and<br/>terminal available?"}
    F -- no --> X2["Explain the problem<br/>exit 2"]
    F -- yes --> G["Check the local file:<br/>exists, regular file, not empty,<br/>at most 100 MiB (200 with a flag), compute SHA-256"]
    G -- problem --> X1["Explain, nothing uploaded<br/>exit 1"]
    G --> H["Load and validate config.json"]
    H -- problem --> X1
    H --> I["Get SSO credentials via the AWS SDK"]
    I -- session expired --> J["Offer: run aws sso login?"]
    J -- you sign in --> I
    J -- no --> X1
    I --> K["Ask STS: who am I?<br/>Check account and permission set"]
    K -- wrong --> X1
    K --> L["Ask S3 about the bucket:<br/>right owner? right Region?"]
    L -- wrong --> X1
    L --> M["Folder menu, one level at a time<br/>(or check the typed --dest folder)"]
    M -- Cancel --> X1
    M --> N["Build the object key:<br/>folder + file name"]
    N --> O["Show the full upload summary"]
    O --> P{"Upload? default No"}
    P -- No --> X1
    P -- Yes --> Q["Re-check identity with fixed credentials,<br/>re-check bucket, file unchanged"]
    Q -- problem --> X1
    Q --> R["One conditional upload:<br/>only if nothing exists at this key"]
    R -- key already exists --> X1b["Refused, nothing overwritten<br/>exit 1"]
    R -- no answer from S3 --> X3["Outcome unknown, check before retrying<br/>exit 3"]
    R -- stored --> S["Print 'Uploaded' and the addresses"]
    S --> T["Read the stored file's details<br/>tied to this exact upload"]
    T --> U["Copy the Object URL to the clipboard"]
    U --> V["Close the file and connections<br/>exit 0"]
```

---

## 5. Every step, explained simply

### Step 1. How the terminal finds `bb-upload`

When you press Enter, zsh splits your line into words: `bb-upload` and
`~/Downloads/report.pdf`. It replaces `~` with your home folder, so the second
word becomes something like `/Users/you/Downloads/report.pdf`.

`bb-upload` is not a built-in zsh command, so zsh searches the folders listed
in PATH, in order, for a file with that name. Your `.zshrc` already puts
`~/.local/bin` on PATH, and the installation placed `~/.local/bin/bb-upload`
there. That file is a **symbolic link**: a shortcut that points to the real
launcher inside the project folder (`.local/bin/bb-upload`).

> Why a shortcut? The launcher stays inside the project (where Git ignores it),
> and uninstalling only has to delete the shortcut and the launcher.

### Step 2. How the global launcher works

The launcher is a short shell script that `pnpm global:install` generated
for your Mac. It contains two full paths written at installation time:

- the path of the Node.js 26.14.0 program installed by nvm;
- the path of the compiled application, `dist/cli.js`, in the project folder.

It checks that both still exist (if not, it prints how to fix it and exits
with code 127). Then it runs `exec`, which **replaces** the launcher with
Node.js. The launcher does not stay around as a middle-man: Node.js takes over
the same process. That is why your keyboard, Ctrl+C and the exit code behave
exactly as if you had started the app directly.

### Step 3. Why it uses Node 26 even when your terminal uses Node 22

If you type `node` in your terminal, zsh searches PATH and runs the first
`node` it finds. nvm changes PATH when you switch versions, so `node` might be
Node 22 today and Node 24 tomorrow.

The launcher never types `node`. It uses the **full path** to Node 26.14.0, so
PATH is never consulted for Node. It is like calling someone by their full
phone number instead of shouting "whoever is nearest, answer". Your shell's
active Node version stays exactly as it was.

### Step 4. How your command-line words reach the application

The shell hands the program a list of words. The launcher forwards that list
unchanged (it is careful with spaces and quotes). Node.js makes the list
available to the app, and the app hands it to the **Commander** library,
which understands:

- the file argument (asked for if omitted);
- `--dest <folder>`: choose the destination by typing it instead of using the menu;
- `--dry-run`: do every check but do not upload;
- `--no-copy`: do not touch the clipboard;
- `--help` and `--version`.

Before touching any file or the network, the app checks two cheap things: a
typed `--dest` must look valid, and if you need a menu or a confirmation there
must be a real terminal to show it in. Problems here end with exit code 2
("you used the command incorrectly").

### Step 5. How the local file is validated

Still before any network activity, the app checks the file:

1. It turns the path into a full path (it even understands `~/` inside quotes).
2. It refuses things that are not plain files: folders, shortcuts (symbolic
   links), and special files such as devices.
3. It opens the file **read-only and keeps it open** for the whole run.
4. It refuses empty files, files larger than 100 MiB unless you add
   `--allow-large-file`, and anything larger than 200 MiB.
5. It reads the whole file once and computes a **SHA-256 fingerprint**: a short
   code that changes completely if even one byte of the file changes.
6. It guesses the content type from the extension (`.pdf` becomes
   `application/pdf`).
7. It checks the file name is usable as the last part of an S3 key (no `/`, no
   invisible characters, no leading or trailing spaces).

Keeping the file open matters: later, the upload reads from that same open
file, so even if someone swaps the file on disk, a different file cannot be
sent by accident. The app also checks again just before uploading that the
file was not modified, moved or replaced.

### Step 6. How configuration is loaded

The app reads `~/.config/bb-upload/config.json` (or the same file under
`$XDG_CONFIG_HOME` if you set that). It lives **outside** the project so real
company values never end up in Git. The single-bucket form has exactly seven
fields (the multi-bucket form is in [V2-CHANGES.md](V2-CHANGES.md)):

```json
{
  "profile": "example-sso",
  "accountId": "111111111111",
  "accountName": "Example account",
  "permissionSet": "ExampleUploader",
  "region": "us-west-2",
  "bucket": "example-document-assets",
  "expectedBucketOwner": "222222222222"
}
```

Every field is required and checked (for example, account IDs must be exactly
12 digits). Unknown fields are refused, so a typo cannot be silently ignored.
The file contains **no passwords or keys**: it only describes which account,
role and bucket are the correct ones.

### Step 7. How AWS sign-in (SSO) works

Your company uses AWS IAM Identity Center (SSO). The pieces work together like
this:

- When the AWS CLI was set up, your `~/.aws/config` received a **profile** (for
  example `example-sso`) that names the SSO portal, the account and the role.
- `aws sso login` opens your browser. After you approve, the AWS CLI saves a
  sign-in **token** in a cache folder on your Mac.
- When bb-upload needs to talk to AWS, the **AWS SDK** reads that profile and
  token itself and exchanges the token, at the AWS SSO portal, for short-lived
  **credentials**.

bb-upload never opens these files and never prints credentials. It just tells
the SDK "use this profile, and only this profile", so stray settings such as
`AWS_PROFILE` or access keys in your environment cannot change who you act as.

If the token has expired, bb-upload notices, explains it, and asks (default
**No**) whether to run `aws sso login` for you. If you agree and sign in, it
starts again with fresh credentials.

### Step 8. How the account, role, bucket owner and Region are verified

**Who am I?** The app asks STS. STS answers with the account number and the
role name the credentials belong to. bb-upload requires:

- the account equals `accountId` from your config;
- the role is exactly the one SSO creates for your permission set
  (`AWSReservedSSO_<permission set>_<random suffix>`).

If you are signed into the wrong account or role, it stops here.

**Is this the right bucket?** The app sends S3 a "head bucket" request, a
lightweight check that downloads nothing. The request carries the **expected
owner** account number. S3 itself refuses the request if the bucket belongs to
any other account, so a look-alike bucket in someone else's account can never
be used. The reply also says which Region the bucket lives in, and it must
match `region` in the config.

### Step 9. How S3 folders are fetched and displayed

S3 stores keys like `legal/pdf/report.pdf` in one flat list. To show
"folders", bb-upload asks S3 to list keys **one level at a time**, grouping
everything after the next `/`. S3 returns those groups ("common prefixes"),
which the app shows as folders.

The menu (drawn by Inquirer) lets you move with arrow keys:

- **Use this folder**: choose the current level;
- **.. Parent folder**: go up;
- **Cancel**: stop without uploading;
- a list of subfolders to open;
- **Load more...** when a level has more entries than one listing page holds.

S3 returns at most 1,000 entries per answer, so large levels are fetched page
by page, and only when needed.

If you typed `--dest legal/pdf/` instead, there is no menu. The app makes one
small listing to tell you whether that folder already has something in it,
looks new or empty, or could not be checked because listing it is not allowed.

### Step 10. How the destination becomes an S3 object key

The key is simply **folder + file name**, unchanged:

```
legal/pdf/   +   report.pdf   =   legal/pdf/report.pdf
```

Nothing is silently rewritten: no lower-casing, no trimming, no Unicode
changes. If the folder or name would make a bad key (empty folder names, `..`,
invisible characters, or a key longer than S3's limit of 1,024 bytes), the app
refuses instead of guessing.

### Step 11. How the upload confirmation works

The app prints a complete **upload summary**: account, permission set, bucket
and owner, Region, local file, size, content type, destination and its
status, the exact key, and the future Object URL.

Then it asks questions that **default to No** (pressing Enter means No):

- if the folder looked new/empty or could not be checked, an extra question
  asks whether to use it anyway;
- the final question: "Upload to s3://...? S3 refuses the upload if an object
  currently exists at this key."

### Step 12. Last checks right before the upload

Time passes while you read the summary, so after you say Yes the app checks
again:

1. It takes **one fixed copy** of the current credentials (a "snapshot") that
   still has at least five minutes left, and asks STS again who that exact
   copy belongs to. The upload will be signed with this same copy, so nothing
   can change between "verified" and "used".
2. It creates a separate S3 connection for the write that is allowed exactly
   **one attempt** (no automatic retry).
3. It checks the bucket owner and Region again with that connection.
4. It checks the local file was not modified, moved or replaced.

If the SSO session expired while you were reading and you sign in again, the
summary is shown again and you must confirm again.

### Step 13. How the file is uploaded

The app sends **one** request ("PutObject") that streams the file from the
already-open file. The request includes the size, the content type, and the
SHA-256 fingerprint from step 5. S3 recalculates the fingerprint of what it
received and **refuses** the upload if it does not match, so a file that
changed in the middle of the upload is never stored.

There is no automatic retry. If S3 does not answer clearly (the network drops,
a timeout, a server error), the app cannot know whether the file was stored,
so it says exactly that and exits with code 3. Retrying blindly could hide
what really happened.

### Step 14. How duplicate uploads are prevented

The upload request carries a condition: **"only store this if no object
currently exists at this key"** (HTTP header `If-None-Match: *`). S3 checks the
condition and stores the file in one indivisible step.

Why not "check first, then upload"? Because someone could upload to the same
key in the gap between the check and the upload. With the condition, S3 does
the check and the write together, so there is no gap. If the key is taken, S3
answers "precondition failed", nothing is overwritten, and the app exits
with code 1.

> Limitation: in some bucket versioning setups, a key whose current version is
> a "delete marker" counts as empty. This is documented in the README.

### Step 15. How the uploaded object's details are retrieved

As soon as S3 confirms the upload, the app prints **"Uploaded"** with the S3
URI, Object URL, ARN, ETag and version ID. Success is shown first, before any
further network request, so a slow follow-up can never hide it.

Then it sends a read-only "head object" request (details only, no download)
that is **tied to this exact upload**: by version ID if S3 gave one,
otherwise by the upload's ETag (a fingerprint S3 assigns). If your role is not
allowed to ask for a specific version, the app tries once more by ETag and
accepts the answer only if it reports the same version ID. It shows size,
type, last-modified time, storage class, encryption and whether S3's SHA-256
matches your local file.

If this step fails, you get a warning, but the upload already succeeded and
the exit code stays 0.

### Step 16. How the URL is created and copied

The Object URL is built from the bucket, Region and key, with special
characters encoded, for example:

```
https://example-document-assets.s3.us-west-2.amazonaws.com/legal/pdf/report.pdf
```

The URL **identifies** the object. Who can read it depends on the bucket,
which bb-upload does not check.

The app then runs macOS's `/usr/bin/pbcopy` and feeds it the URL, so it lands
on your clipboard. `--no-copy` skips this. If copying fails, you see a note
and the exit code stays 0.

### Step 17. How the application finishes

The app closes the file, closes its network connections, and reports an exit
code. Because the launcher used `exec`, there is no wrapper in between: your
shell receives Node's exit code directly (see it with `echo $?`).

| Exit code | Meaning                                                                  |
| --------- | ------------------------------------------------------------------------ |
| 0         | Uploaded, dry run finished, or help/version shown                        |
| 1         | Nothing was uploaded (a check failed, you said No, or S3 refused)        |
| 2         | The command was used incorrectly (bad option, bad `--dest`, no terminal) |
| 3         | The upload outcome is unknown: check the key before trying again         |
| 130       | You pressed Ctrl+C before anything was sent                              |
| 127       | The launcher could not find Node.js 26.14.0 or the built app (reinstall) |

---

## 6. Short workflows for special situations

### Dry run (`--dry-run`)

Everything happens except the upload.

```mermaid
flowchart LR
    A["bb-upload report.pdf --dry-run"] --> B["Check file, config"]
    B --> C["Verify identity with STS"]
    C --> D["Verify bucket owner and Region"]
    D --> E["Choose folder or check --dest"]
    E --> F["Show upload summary"]
    F --> G["'Dry run: the read-only checks passed'<br/>exit 0, nothing sent"]
```

A dry run cannot prove S3 would _accept_ the upload (for example, your role
might lack upload permission), and it says so.

### Expired SSO session

```mermaid
flowchart TD
    A["Ask STS who am I"] --> B{"SDK says the SSO<br/>session expired?"}
    B -- no --> C["Continue"]
    B -- yes --> D{"Running in a terminal?"}
    D -- no --> E["Print the aws sso login command<br/>exit 1"]
    D -- yes --> F{"Run aws sso login now?<br/>default No"}
    F -- No --> G["Stop, exit 1"]
    F -- Yes --> H["AWS CLI opens the browser,<br/>you approve"]
    H -- succeeded --> I["New credentials, ask STS again"]
    H -- Ctrl+C --> J["Stop, exit 130"]
    H -- failed --> G
    I --> C
```

Sign-in is offered once per check. If the session expires after you have
confirmed the upload, the same thing happens, and then you confirm again.

### Duplicate upload (the key already exists)

```mermaid
flowchart LR
    A["Upload with<br/>If-None-Match: *"] --> B{"Object already<br/>at this key?"}
    B -- yes --> C["S3: 412 Precondition Failed<br/>nothing written"]
    C --> D["'An object already exists at this key.<br/>Nothing was overwritten or uploaded.'<br/>exit 1"]
    B -- no --> E["Stored, exit 0"]
```

### Cancellation

```mermaid
flowchart TD
    A{"When did you cancel?"} --> B["In a question or the folder menu<br/>(or during aws sso login)"]
    A --> C["Answered No or chose Cancel"]
    A --> D["During the upload request"]
    A --> E["After the upload succeeded"]
    B --> B1["'Cancelled with Ctrl+C. No file was uploaded.'<br/>exit 130"]
    C --> C1["'Upload cancelled' or 'Destination selection cancelled'<br/>exit 1"]
    D --> D1["1st Ctrl+C: keeps waiting for S3's answer<br/>2nd Ctrl+C: stops waiting, outcome unknown, exit 3"]
    E --> E1["Skips the remaining read-only steps,<br/>result stands, exit 0"]
```

Why does Ctrl+C during the upload not stop immediately? Because once the
request is on its way, only S3's answer tells us whether the file was stored.
Quitting silently would leave you not knowing. The first Ctrl+C therefore
waits; the second gives up waiting but still prints "outcome unknown" with the
details you need to check.

One edge case: if you press Ctrl+C while the app is busy talking to AWS
_before_ any question is on screen, Node.js stops immediately (your shell
still shows 130), without the friendly message. Nothing has been uploaded at
that point.

---

## 7. Explaining it in one minute

"bb-upload is a Node.js command-line tool. A tiny launcher in `~/.local/bin`
always starts it with Node 26, whatever Node my shell uses. It first validates
my local file and keeps it open, computing a SHA-256 fingerprint. It reads a
config file outside the repo that names the right account, role, bucket and
Region. Using the AWS SDK and my SSO profile, it asks STS who I am and checks
the account and role, then asks S3 whether the bucket is owned by the expected
account and is in the expected Region. I pick a folder from an arrow-key menu
built from S3 listings, it builds the key from folder plus file name, shows a
summary, and asks me to confirm with a default of No. Then it re-verifies
everything with a fixed copy of my credentials and sends one upload that S3
accepts only if nothing exists at that key and only if the bytes match the
fingerprint. It never retries; an unclear answer is reported as 'unknown'. On
success it prints the addresses, reads the stored file's details tied to that
exact upload, and copies the URL to my clipboard with pbcopy. The exit code
tells scripts what happened: 0, 1, 2, 3 or 130."
