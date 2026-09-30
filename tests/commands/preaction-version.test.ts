import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedAgentOSContext } from "../../src/lib/agentos-context.js";

// The root preAction hook starts asking the resolved instance for its version
// (`GET /info`, via startServerVersionCheck) as a runtime command starts; the
// postAction hook finishes the check when the command returns.

let target: ResolvedAgentOSContext;
vi.mock("../../src/lib/agentos-resolver.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/lib/agentos-resolver.js")>();
  return { ...actual, resolveAgentOSTargetOrExit: async () => target };
});

const finish = vi.fn();
const startCheck = vi.fn();
vi.mock("../../src/lib/version-gate.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/lib/version-gate.js")>();
  return { ...actual, startServerVersionCheck: (...a: unknown[]) => startCheck(...a) };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");

describe("preAction server version check", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    finish.mockReset().mockResolvedValue(undefined);
    startCheck.mockReset().mockReturnValue(finish);
    resetClient();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ status: "ok", instantiated_at: new Date().toISOString() }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
  });

  afterEach(() => {
    logSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("checks a stack instance once, finished when the command returns", async () => {
    target = { baseUrl: "http://localhost:18000", timeout: 60, instanceId: "default", kind: "stack" };
    await createProgram().parseAsync(["node", "ixora", "health", "-o", "json"]);
    expect(startCheck).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(startCheck).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://localhost:18000" }),
      "default",
    );
  });

  it("labels a --url target by its URL", async () => {
    target = { baseUrl: "https://acmedev.example.com:8000", timeout: 60 };
    await createProgram().parseAsync(["node", "ixora", "health", "-o", "json"]);
    expect(startCheck).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "https://acmedev.example.com:8000" }),
      "https://acmedev.example.com:8000",
    );
  });

  it("skips a workspace instance, which runs its own AgentOS", async () => {
    target = { baseUrl: "http://localhost:8000", timeout: 60, instanceId: "ws", kind: "workspace" };
    await createProgram().parseAsync(["node", "ixora", "health", "-o", "json"]);
    expect(startCheck).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });
});
