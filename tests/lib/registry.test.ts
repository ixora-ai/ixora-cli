import { describe, it, expect, vi, afterEach } from "vitest";
import {
  fetchImageTags,
  normalizeVersion,
  RegistryAuthError,
} from "../../src/lib/registry.js";

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    headers: new Headers(headers),
  } as unknown as Response;
}

describe("registry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("fetchImageTags", () => {
    it("requests the token anonymously when no auth token is given", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(200, { token: "bearer-tok" }))
        .mockResolvedValueOnce(jsonResponse(200, { tags: ["v1.0.0"] }));
      vi.stubGlobal("fetch", fetchMock);

      const tags = await fetchImageTags("ibmi-agi/ixora-api");
      expect(tags).toEqual(["v1.0.0"]);

      const [, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(
        (tokenInit.headers as Record<string, string>).Authorization,
      ).toBeUndefined();
    });

    it("sends HTTP Basic on the token exchange when an auth token is given", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(200, { token: "bearer-tok" }))
        .mockResolvedValueOnce(jsonResponse(200, { tags: ["v1.0.0"] }));
      vi.stubGlobal("fetch", fetchMock);

      await fetchImageTags("ibmi-agi/ixora-api", "ghp_secret");

      const [, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(
        (tokenInit.headers as Record<string, string>).Authorization,
      ).toMatch(/^Basic /);
      // The tags request still uses the exchanged Bearer token.
      const [, tagsInit] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(
        (tagsInit.headers as Record<string, string>).Authorization,
      ).toBe("Bearer bearer-tok");
    });

    it("throws RegistryAuthError on GHCR's 403 DENIED from the token endpoint", async () => {
      // Real GHCR behavior for a private package: the TOKEN endpoint 403s,
      // both anonymously and with bad credentials — tags/list is never reached.
      const fetchMock = vi.fn().mockResolvedValueOnce(
        jsonResponse(403, {
          errors: [{ code: "DENIED", message: "requested access to the resource is denied" }],
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await expect(fetchImageTags("ibmi-agi/ixora-api")).rejects.toBeInstanceOf(
        RegistryAuthError,
      );
    });

    it("throws a plain error on non-auth registry failures", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValueOnce(jsonResponse(500, {})),
      );
      await expect(fetchImageTags("ibmi-agi/ixora-api")).rejects.toThrow(
        /Failed to get registry token: 500/,
      );
    });

    it("throws RegistryAuthError when the tags/list page returns 401", async () => {
      // Token exchange succeeds, but the tags/list call is rejected — a
      // separate throw site from the token-endpoint denial above.
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(jsonResponse(200, { token: "bearer-tok" }))
          .mockResolvedValueOnce(jsonResponse(401, {})),
      );
      const err = await fetchImageTags("ibmi-agi/ixora-api", "ghp_tok").catch(
        (e) => e,
      );
      expect(err).toBeInstanceOf(RegistryAuthError);
      expect((err as RegistryAuthError).status).toBe(401);
    });

    it("throws RegistryAuthError when the tags/list page returns 403", async () => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(jsonResponse(200, { token: "bearer-tok" }))
          .mockResolvedValueOnce(jsonResponse(403, {})),
      );
      const err = await fetchImageTags("ibmi-agi/ixora-api", "ghp_tok").catch(
        (e) => e,
      );
      expect(err).toBeInstanceOf(RegistryAuthError);
      expect((err as RegistryAuthError).status).toBe(403);
    });
  });

  describe("normalizeVersion", () => {
    it("adds v prefix when missing", () => {
      expect(normalizeVersion("0.0.11")).toBe("v0.0.11");
    });

    it("keeps v prefix when present", () => {
      expect(normalizeVersion("v0.0.11")).toBe("v0.0.11");
    });

    it("trims whitespace", () => {
      expect(normalizeVersion("  v1.0.0  ")).toBe("v1.0.0");
    });

    it("adds v prefix to a bare prerelease version", () => {
      expect(normalizeVersion("1.0.0-rc.1")).toBe("v1.0.0-rc.1");
    });

    it("leaves a dev-<sha7> tag as given", () => {
      expect(normalizeVersion("dev-56d9f78")).toBe("dev-56d9f78");
      expect(normalizeVersion(" dev-56d9f78 ")).toBe("dev-56d9f78");
    });

    it("leaves other non-numeric tags as given", () => {
      expect(normalizeVersion("latest")).toBe("latest");
    });
  });
});
