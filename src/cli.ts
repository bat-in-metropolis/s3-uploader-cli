#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import manifest from "../package.json" with { type: "json" };

export function runCli(
  args: readonly string[],
  writeOut = (text: string) => {
    process.stdout.write(text);
  },
  writeErr = (text: string) => {
    process.stderr.write(text);
  },
): number {
  const program = new Command()
    .name("bb-upload")
    .description(
      "S3 file uploader. This foundation release provides help and version information.",
    )
    .version(manifest.version)
    .argument("<file>", "local file to upload (planned)")
    .configureOutput({ writeOut, writeErr })
    .showHelpAfterError()
    .exitOverride();

  try {
    program.parse(args, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : 2;
    throw error;
  }

  writeErr("Upload support is planned for a later release.\n");
  return 1;
}

if (import.meta.main) {
  process.exitCode = runCli(process.argv.slice(2));
}
