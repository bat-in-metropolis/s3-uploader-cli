import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import {
  confirmDefaultNo,
  escapeForTerminal,
  hasUnsafeTerminalCharacters,
  InterruptedError,
} from "../../src/terminal.ts";

describe("terminal escaping", () => {
  it.each([
    ["\u0000", "\\u{0}"],
    ["\u0007", "\\u{7}"],
    ["\t", "\\u{9}"],
    ["\n", "\\u{a}"],
    ["\r", "\\u{d}"],
    ["\u001b", "\\u{1b}"],
    ["\u007f", "\\u{7f}"],
    ["\u009b", "\\u{9b}"],
    ["­", "\\u{ad}"],
    ["؜", "\\u{61c}"],
    ["​", "\\u{200b}"],
    ["‏", "\\u{200f}"],
    [" ", "\\u{2028}"],
    ["‮", "\\u{202e}"],
    ["⁦", "\\u{2066}"],
    ["﻿", "\\u{feff}"],
    ["\u034f", "\\u{34f}"],
    ["\u115f", "\\u{115f}"],
    ["\u3164", "\\u{3164}"],
    ["\uffa0", "\\u{ffa0}"],
    ["\u{e0041}", "\\u{e0041}"],
    ["\u{e007f}", "\\u{e007f}"],
  ])("escapes %j", (character, escaped) => {
    expect(hasUnsafeTerminalCharacters(`a${character}b`)).toBe(true);
    expect(escapeForTerminal(`a${character}b`)).toBe(`a${escaped}b`);
  });

  it.each([
    "Q1 Reports/",
    "Résumés/",
    "文書/",
    "Case-Sensitive/",
    "emoji 📄/",
    "symbols !@#$%^&*()[]{}+=~`'\",;<>?|/",
  ])("leaves %j unchanged", (value) => {
    expect(hasUnsafeTerminalCharacters(value)).toBe(false);
    expect(escapeForTerminal(value)).toBe(value);
  });

  it("neutralizes an ANSI clear-screen sequence", () => {
    const shown = escapeForTerminal("x\u001b[2J\u001b]0;title\u0007y");
    expect(shown).toBe("x\\u{1b}[2J\\u{1b}]0;title\\u{7}y");
    expect(hasUnsafeTerminalCharacters(shown)).toBe(false);
  });
});

describe("confirmDefaultNo (real confirm prompt)", () => {
  function answer(keys: string): Promise<boolean> {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const result = confirmDefaultNo("Upload?", { input, output });
    setTimeout(() => input.write(keys), 20);
    return result;
  }

  it.each([
    ["Enter", "\r", false],
    ["y", "y\r", true],
    ["n", "n\r", false],
  ])("%s answers %s", async (_label, keys, expected) => {
    await expect(answer(keys)).resolves.toBe(expected);
  });

  it("turns Ctrl+C into InterruptedError instead of No", async () => {
    await expect(answer("\u0003")).rejects.toBeInstanceOf(InterruptedError);
  });
});
