/**
 * A reader that closes stdout early (`ixora agents get -o table | head -1`)
 * makes the next write fail with EPIPE, which Node raises as an unhandled
 * 'error' event and a stack trace. The output the reader wanted has already
 * gone, so the CLI exits quietly instead: with the exit code a command has
 * already set, else 0. Any other stdout error is rethrown.
 */
export function exitQuietlyOnEpipe(stream: NodeJS.EventEmitter = process.stdout): void {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") throw err;
    process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
  });
}
