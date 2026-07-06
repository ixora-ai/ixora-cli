import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RemoteServerUnavailableError } from "@worksofadam/agentos-sdk";
import { handleError } from "../../src/lib/agentos-errors.js";

// Regression: a 503 from AgentOS carries an actionable backend detail (e.g.
// "`croniter` not installed ...") in err.message. handleError must surface it
// rather than masking every 503 as a generic "Server unavailable. Is the
// system running?" — which is doubly misleading because a 503 means the server
// *responded* (a truly-down server surfaces as a connection error instead).

describe("handleError — RemoteServerUnavailableError (503)", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const savedExitCode = process.exitCode;

  beforeEach(() => {
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
  });

  const stderr = () =>
    stderrSpy.mock.calls.map((c) => String(c[0])).join("");

  it("surfaces the backend detail instead of the generic outage message", () => {
    const err = new RemoteServerUnavailableError(
      "`croniter` not installed. Please install it using `pip install agno[scheduler]`",
    );

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Server unavailable:");
    expect(out).toContain("croniter"); // the real, actionable detail is shown
    expect(out).not.toMatch(/Is the instance running/); // not masked
    expect(process.exitCode).toBe(2);
  });

  it("falls back to the 'is it running?' hint when the 503 has no detail", () => {
    const err = new RemoteServerUnavailableError("");

    expect(() => handleError(err)).toThrow("__exit__");

    const out = stderr();
    expect(out).toContain("Is the instance running?");
    expect(process.exitCode).toBe(2);
  });
});

// Connection-error hints must match what the user is targeting: `ixora stack
// status` only diagnoses stack instances, so external/workspace targets get
// their own hint instead of a misleading stack-diagnostics suggestion.
describe("handleError — connection errors branch the hint on instanceKind", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const savedExitCode = process.exitCode;

  beforeEach(() => {
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
  });

  const stderr = () =>
    stderrSpy.mock.calls.map((c) => String(c[0])).join("");

  const connRefused = () => {
    const err = new Error("connect ECONNREFUSED 127.0.0.1:8001");
    (err as NodeJS.ErrnoException).code = "ECONNREFUSED";
    return err;
  };

  it("suggests `ixora stack status` for a stack instance", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://localhost:18000",
        instanceKind: "stack",
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).toContain("is the instance running?");
    expect(out).toContain("ixora stack status");
    expect(process.exitCode).toBe(2);
  });

  it("does not suggest `ixora stack status` for an external instance", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://localhost:8001",
        instanceKind: "external",
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).not.toContain("ixora stack status");
    expect(out).toContain("external");
    expect(out).toContain("curl http://localhost:8001/health");
    expect(process.exitCode).toBe(2);
  });

  it("points workspace instances at `ixora workspace up`", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://localhost:8000",
        instanceKind: "workspace",
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).not.toContain("ixora stack status");
    expect(out).toContain("ixora workspace up");
    expect(process.exitCode).toBe(2);
  });

  it("keeps the curl hint for a --url override regardless of kind", () => {
    expect(() =>
      handleError(connRefused(), {
        url: "http://example.com:9999",
        viaOverrideUrl: true,
      }),
    ).toThrow("__exit__");
    const out = stderr();
    expect(out).not.toContain("ixora stack status");
    expect(out).toContain("curl http://example.com:9999/health");
    expect(process.exitCode).toBe(2);
  });
});
