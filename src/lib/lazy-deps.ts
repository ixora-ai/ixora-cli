/**
 * `@inquirer/prompts` and `execa`, loaded on first call instead of at startup.
 * cli.ts imports every command module up front, and these two packages pull in
 * ~220 files — about 35 ms before any command can send its first request —
 * while most commands never prompt or spawn a process.
 *
 * Each export has the package's own signature. The first call returns a plain
 * promise of the result (every caller awaits it), so a prompt's `cancel()` and
 * execa's subprocess handle are not available through these; later calls go
 * straight to the loaded function.
 */
type Inquirer = typeof import("@inquirer/prompts");
type Execa = typeof import("execa");

function lazy<M, K extends keyof M>(load: () => Promise<M>, name: K): M[K] {
  let fn: ((...a: unknown[]) => unknown) | undefined;
  return ((...args: unknown[]) =>
    fn
      ? fn(...args)
      : load().then((m) => (fn = m[name] as (...a: unknown[]) => unknown)(...args))) as M[K];
}

const inquirer = (): Promise<Inquirer> => import("@inquirer/prompts");
export const input = lazy(inquirer, "input");
export const password = lazy(inquirer, "password");
export const confirm = lazy(inquirer, "confirm");
export const select = lazy(inquirer, "select");
export const checkbox = lazy(inquirer, "checkbox");

export const execa = lazy((): Promise<Execa> => import("execa"), "execa");
