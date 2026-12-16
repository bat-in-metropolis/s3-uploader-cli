import { confirm } from "@inquirer/prompts";

/**
 * The user pressed Ctrl+C before anything was uploaded. bb-upload stops with
 * exit status 130 (128 + SIGINT), the shell convention for an interrupt.
 */
export class InterruptedError extends Error {
  constructor(message = "Cancelled with Ctrl+C.") {
    super(message);
    this.name = "InterruptedError";
  }
}

/** True for the error @inquirer/prompts raises when Ctrl+C closes a prompt. */
export function isPromptInterrupt(error: unknown): boolean {
  return error instanceof Error && error.name === "ExitPromptError";
}

/**
 * Asks a yes/no question that defaults to No. Ctrl+C throws InterruptedError.
 * Used before running aws sso login and before uploading.
 */
export async function confirmDefaultNo(
  message: string,
  context?: Parameters<typeof confirm>[1],
): Promise<boolean> {
  try {
    return await confirm({ message, default: false }, context);
  } catch (error) {
    if (isPromptInterrupt(error)) throw new InterruptedError();
    throw error;
  }
}

/**
 * Code point ranges that can move the cursor, rewrite or hide terminal output,
 * or reorder text: C0/C1 controls (including ESC), DEL, and invisible or
 * bidirectional formatting characters. Kept numeric so the source stays ASCII.
 */
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f], // C0 controls, including ESC
  [0x007f, 0x009f], // DEL and C1 controls
  [0x00ad, 0x00ad], // soft hyphen
  [0x034f, 0x034f], // combining grapheme joiner
  [0x061c, 0x061c], // Arabic letter mark
  [0x115f, 0x1160], // Hangul choseong and jungseong fillers
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200b, 0x200f], // zero-width characters, LRM, RLM
  [0x2028, 0x202e], // line/paragraph separators, bidi embeddings and overrides
  [0x2060, 0x2069], // word joiner, invisible operators, bidi isolates
  [0x3164, 0x3164], // Hangul filler
  [0xfeff, 0xfeff], // byte order mark
  [0xffa0, 0xffa0], // halfwidth Hangul filler
  [0xe0000, 0xe007f], // tag characters
];

function isUnsafe(codePoint: number): boolean {
  return UNSAFE_RANGES.some(
    ([low, high]) => codePoint >= low && codePoint <= high,
  );
}

export function hasUnsafeTerminalCharacters(value: string): boolean {
  for (const character of value) {
    if (isUnsafe(character.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

/**
 * Makes an untrusted value (an S3 key, a config field name) safe to print by
 * replacing unsafe characters with visible \u{...} escapes. Display only:
 * raw values are kept separately for requests.
 */
export function escapeForTerminal(value: string): string {
  let result = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    result += isUnsafe(codePoint)
      ? `\\u{${codePoint.toString(16)}}`
      : character;
  }
  return result;
}
