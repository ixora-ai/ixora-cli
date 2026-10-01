import { confirm, password } from "../lib/lazy-deps.js";
import { envGet } from "../lib/env.js";
import {
  GHCR_TOKEN_KEY,
  hasGhcrCredential,
  performRegistration,
} from "../lib/ghcr.js";
import { detectComposeCmd, verifyRuntimeRunning } from "../lib/platform.js";
import { bold, die, info, warn } from "../lib/ui.js";
import { CLI_NAME } from "../lib/constants.js";

interface RegisterOptions {
  runtime?: string;
  withToken?: boolean;
}

async function readStdinToken(): Promise<string> {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

/**
 * Register the registry token: store it (OS keyring when
 * available) and log the container engine in to ghcr.io.
 *
 * The token is never accepted as a positional argument — a shared registry
 * token in shell history is one paste away from a public leak, and GitHub
 * secret-scanning would auto-revoke it for every participant at once.
 */
export async function cmdRegister(opts: RegisterOptions): Promise<void> {
  let composeCmd;
  try {
    composeCmd = await detectComposeCmd(opts.runtime);
    await verifyRuntimeRunning(composeCmd);
  } catch (e: unknown) {
    die((e as Error).message);
  }

  let token: string;
  if (opts.withToken) {
    if (process.stdin.isTTY) {
      // Reading a TTY stdin would block forever waiting for Ctrl-D.
      die(
        `--with-token reads the token from stdin. Pipe it: ${bold(`${CLI_NAME} stack register --with-token < token.txt`)}`,
      );
    }
    token = await readStdinToken();
    if (!token) {
      die(
        `No token on stdin. Usage: ${bold(`${CLI_NAME} stack register --with-token < token.txt`)}`,
      );
    }
  } else if (process.stdin.isTTY) {
    token = (
      await password({
        message: "Registry token:",
        mask: "*",
        validate: (v) => (v.trim() ? true : "Token is required"),
      })
    ).trim();
  } else {
    die(
      `No terminal to prompt for the token. Pipe it instead: ${bold(`${CLI_NAME} stack register --with-token < token.txt`)}`,
    );
  }

  // A ghcr.io login we didn't create may be a personal token with push
  // access — don't silently replace it with the shared read-only one.
  if (hasGhcrCredential() && !envGet(GHCR_TOKEN_KEY)) {
    warn(
      "An existing ghcr.io login was found; registering replaces it for this user.",
    );
    if (!opts.withToken && process.stdin.isTTY) {
      const proceed = await confirm({ message: "Replace it?", default: true });
      if (!proceed) {
        info("Cancelled");
        return;
      }
    }
  }

  await performRegistration(token, composeCmd);
}
