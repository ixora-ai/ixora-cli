import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exitQuietlyOnEpipe } from "../../src/lib/stdout-epipe.js";

const HELPER = fileURLToPath(new URL("../../src/lib/stdout-epipe.ts", import.meta.url));

function epipe(): NodeJS.ErrnoException {
  return Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
}

describe("exitQuietlyOnEpipe", () => {
  const saved = process.exitCode;
  afterEach(() => {
    process.exitCode = saved;
    vi.restoreAllMocks();
  });

  it("exits 0 on EPIPE", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const stream = new EventEmitter();
    exitQuietlyOnEpipe(stream);
    process.exitCode = undefined;
    stream.emit("error", epipe());
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("keeps the exit code a command already set", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const stream = new EventEmitter();
    exitQuietlyOnEpipe(stream);
    process.exitCode = 4;
    stream.emit("error", epipe());
    expect(exit).toHaveBeenCalledWith(4);
  });

  it("keeps an exit code a command set as a string", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const stream = new EventEmitter();
    exitQuietlyOnEpipe(stream);
    process.exitCode = "4";
    stream.emit("error", epipe());
    expect(exit).toHaveBeenCalledWith(4);
  });

  it("rethrows any other stdout error", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const stream = new EventEmitter();
    exitQuietlyOnEpipe(stream);
    const other = Object.assign(new Error("write EIO"), { code: "EIO" });
    expect(() => stream.emit("error", other)).toThrow("write EIO");
    expect(exit).not.toHaveBeenCalled();
  });
});

/**
 * A child that writes a table line by line to a pipe whose reader closes
 * after the first chunk, as `| head -1` does.
 */
function pipeIntoHead(install: boolean): Promise<{ code: number | null; stderr: string }> {
  const script = `
    ${install ? `const { exitQuietlyOnEpipe } = await import(${JSON.stringify(HELPER)}); exitQuietlyOnEpipe();` : ""}
    for (let i = 0; i < 5000; i++) {
      process.stdout.write("ID   postgres-sales   Sales Analyst   row " + i + "\\n");
      await new Promise((r) => setImmediate(r));
    }
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.stdout.once("data", () => child.stdout.destroy());
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

describe("table output piped into a reader that closes early", () => {
  it("exits 0 with nothing on stderr", async () => {
    const { code, stderr } = await pipeIntoHead(true);
    expect(stderr).toBe("");
    expect(code).toBe(0);
  }, 30_000);

  it("crashes with EPIPE without the handler (control)", async () => {
    const { code, stderr } = await pipeIntoHead(false);
    expect(code).not.toBe(0);
    expect(stderr).toContain("EPIPE");
  }, 30_000);
});
