import { input, select, Separator } from "@inquirer/prompts";
import type { AppConfig, PublicAccess } from "./config.ts";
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

const ACCESS_LABELS: Record<PublicAccess, string> = {
  public: "declared public",
  private: "declared not public",
  unknown: "access unknown",
};

/**
 * Chooses one configured bucket, listed in configuration order, or undefined
 * for Cancel. Bucket names are validated by the configuration, so they are
 * safe to print. Ctrl+C throws InterruptedError.
 */
export async function promptForBucket(
  buckets: readonly AppConfig[],
  context?: Parameters<typeof select>[1],
): Promise<AppConfig | undefined> {
  try {
    const index = await select<number>(
      {
        message: "Select an S3 bucket:",
        choices: [
          ...buckets.map((config, value) => ({
            name: `${config.bucket} (${ACCESS_LABELS[config.publicAccess ?? "unknown"]})`,
            value,
          })),
          new Separator(),
          { name: "Cancel", value: -1 },
        ],
        pageSize: 15,
        loop: false,
      },
      context,
    );
    return buckets[index];
  } catch (error) {
    if (isPromptInterrupt(error)) throw new InterruptedError();
    throw error;
  }
}
