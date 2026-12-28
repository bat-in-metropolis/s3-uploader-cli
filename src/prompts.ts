import { input } from "@inquirer/prompts";
import { InterruptedError, isPromptInterrupt } from "./terminal.ts";

export const FILE_PATH_TIP =
  "Tip: Select a file in Finder and press Option + Command + C to copy its absolute path.\n";

/**
 * Asks for the file when no argument was given. The answer is returned exactly
 * as typed or pasted: nothing is unquoted, unescaped or trimmed, because
 * spaces and quotes can be part of a file name. Ctrl+C throws InterruptedError.
 */
export async function promptForFilePath(
  context?: Parameters<typeof input>[1],
): Promise<string> {
  try {
    return await input({ message: "Enter file path:" }, context);
  } catch (error) {
    if (isPromptInterrupt(error)) throw new InterruptedError();
    throw error;
  }
}
