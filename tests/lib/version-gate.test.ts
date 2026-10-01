import type { ResolvedAgentOSContext } from "../../src/lib/agentos-context.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UPGRADE_GUIDE_URL } from "../../src/lib/constants.js";
import {
  imageVersionRefusal,
  inCliMajor,
  semverMajor,
  tagsForCli,
  serverVersionSkew,
  startServerVersionCheck,
} from "../../src/lib/version-gate.js";

describe("version gate", () => {
  it("semverMajor reads [v]X.Y.Z[-pre] and nothing else", () => {
    expect(semverMajor("v1.2.3")).toBe(1);
    expect(semverMajor("0.0.42")).toBe(0);
    expect(semverMajor("v1.0.0-rc.1")).toBe(1);
    expect(semverMajor("latest")).toBeNull();
    expect(semverMajor("")).toBeNull();
    expect(semverMajor("v1.2")).toBeNull();
  });

  it("compares an image tag's major to the CLI's", () => {
    expect(inCliMajor("v1.4.0", "1.0.0")).toBe(true);
    expect(inCliMajor("v0.0.42", "1.0.0")).toBe(false);
    expect(inCliMajor("v2.0.0", "1.3.1")).toBe(false);
  });

  it("lets non-semver tags pass, except latest (the preview image)", () => {
    expect(inCliMajor("m2-scratch", "1.0.0")).toBe(true);
    expect(inCliMajor("dev-56d9f78", "1.0.0")).toBe(true);
    expect(inCliMajor("latest", "1.0.0")).toBe(false);
    expect(inCliMajor("latest", "0.7.9")).toBe(true);
    expect(imageVersionRefusal("latest", "1.0.0")).toContain("1.x images only");
  });

  it("is inert while the CLI is 0.x or its version is unknown", () => {
    expect(inCliMajor("v1.0.0", "0.7.9")).toBe(true);
    expect(inCliMajor("v0.0.42", "unknown")).toBe(true);
  });

  it("tagsForCli keeps only the CLI's major, in the order given", () => {
    expect(
      tagsForCli(["v2.0.0", "v1.1.0", "v1.0.0", "v0.0.42"], "1.0.0"),
    ).toEqual(["v1.1.0", "v1.0.0"]);
    expect(tagsForCli(["v1.0.0", "v0.0.42"], "0.7.9")).toEqual([
      "v1.0.0",
      "v0.0.42",
    ]);
  });

  it("refuses a tag outside the CLI's major with the cutover guide", () => {
    const refusal = imageVersionRefusal("v0.0.42", "1.0.0");
    expect(refusal).toContain("v0.0.42");
    expect(refusal).toContain("1.x images only");
    expect(refusal).toContain(UPGRADE_GUIDE_URL);
    expect(imageVersionRefusal("v1.0.0", "1.0.0")).toBeNull();
    expect(imageVersionRefusal("", "1.0.0")).toBeNull();
  });

  describe("serverVersionSkew", () => {
    const ctx = (baseUrl: string) => ({ kind: "external", baseUrl, timeout: 30 }) as ResolvedAgentOSContext;

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function stubInfo(body: unknown, status = 200) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(body), { status }),
      );
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    it("names the skew when the server's major differs", async () => {
      const fetchMock = stubInfo({ os_version: "0.0.42" });
      const line = await serverVersionSkew(ctx("http://localhost:18000/"), "default", "1.0.0");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:18000/info");
      expect(line).toContain("default runs Ixora 0.0.42");
      expect(line).toContain("built for 1.x");
      expect(line).toContain(UPGRADE_GUIDE_URL);
    });

    it("is null when the majors match", async () => {
      stubInfo({ os_version: "1.2.0" });
      expect(await serverVersionSkew(ctx("http://localhost:18000"), "default", "1.0.0")).toBeNull();
    });

    it("is null when /info fails or cannot be reached", async () => {
      stubInfo({ detail: "Unauthorized" }, 401);
      expect(await serverVersionSkew(ctx("http://localhost:18000"), "default", "1.0.0")).toBeNull();
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
      expect(await serverVersionSkew(ctx("http://localhost:18000"), "default", "1.0.0")).toBeNull();
    });

    it("sends no request while the CLI is 0.x", async () => {
      const fetchMock = stubInfo({ os_version: "1.0.0" });
      expect(await serverVersionSkew(ctx("http://localhost:18000"), "default", "0.7.9")).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("startServerVersionCheck", () => {
    const ctx = { kind: "external", baseUrl: "http://localhost:18000", timeout: 30 } as ResolvedAgentOSContext;

    let stderr: ReturnType<typeof vi.spyOn>;
    let once: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      // Capture the exit handler instead of registering it with the test process.
      once = vi.spyOn(process, "once").mockImplementation(() => process);
    });

    afterEach(() => {
      stderr.mockRestore();
      once.mockRestore();
      vi.unstubAllGlobals();
    });

    const onExit = (): (() => void) => {
      const call = once.mock.calls.find(([event]) => event === "exit");
      return call?.[1] as () => void;
    };

    it("writes the warning on exit, not before", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ os_version: "0.0.42" }))));
      const finish = startServerVersionCheck(ctx, "default", "1.0.0");
      await finish();
      expect(stderr).not.toHaveBeenCalled();
      onExit()();
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0][0])).toContain("default runs Ixora 0.0.42");
    });

    it("drops a check that has not answered shortly after the command returns", async () => {
      let signal: AbortSignal | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init: RequestInit) => {
          signal = init.signal ?? undefined;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal?.reason));
          });
        }),
      );
      const finish = startServerVersionCheck(ctx, "default", "1.0.0");
      const started = Date.now();
      await finish();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(signal?.aborted).toBe(true);
      expect(once).not.toHaveBeenCalled();
    });
  });
});

describe("serverVersionSkew credential", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the instance credential with GET /info", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ os_version: "1.0.0" })));
    vi.stubGlobal("fetch", fetchMock);
    await serverVersionSkew(
      { kind: "external", baseUrl: "http://localhost:18000", timeout: 30, securityKey: "agno_pat_x" } as ResolvedAgentOSContext,
      "default",
      "1.0.0",
    );
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: "Bearer agno_pat_x" });
  });
});
