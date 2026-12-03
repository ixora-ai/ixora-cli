import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Credentials go out over https, or plain http to this machine only, unless
// the user accepts the risk.

let transport: typeof import("../../src/lib/transport.js");
let stderr: string;

beforeEach(async () => {
  // A fresh module per test: the warnings are once per process.
  vi.resetModules();
  transport = await import("../../src/lib/transport.js");
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("assertSecureTransport", () => {
  it.each([
    "https://ixora.example.com",
    "https://10.0.0.5:8000",
    "http://localhost:38000",
    "http://api.localhost:8000",
    "http://127.0.0.1:38000",
    "http://127.10.0.3",
    "http://[::1]:8000",
    "http://host.docker.internal:8000",
  ])("allows %s", (url) => {
    expect(() => transport.assertSecureTransport(url)).not.toThrow();
    expect(stderr).toBe("");
  });

  it.each([
    "http://ixora.example.com",
    "http://10.0.0.5:8000",
    "http://128.0.0.1",
    "http://localhost.example.com",
  ])("refuses %s, naming the override", (url) => {
    expect(() => transport.assertSecureTransport(url)).toThrow(
      /Refusing to send credentials to .* over plain HTTP: use an https:\/\/ URL\..*--allow-insecure-http or set IXORA_ALLOW_INSECURE_HTTP=1/,
    );
  });

  it("refuses other schemes and malformed URLs", () => {
    expect(() => transport.assertSecureTransport("ftp://example.com")).toThrow(/Unsupported URL scheme/);
    expect(() => transport.assertSecureTransport("not a url")).toThrow(/Invalid URL/);
  });

  it("with IXORA_ALLOW_INSECURE_HTTP=1 allows plain http and warns once", () => {
    vi.stubEnv("IXORA_ALLOW_INSECURE_HTTP", "1");
    transport.assertSecureTransport("http://lab.example.com:8000");
    transport.assertSecureTransport("http://lab.example.com:8000");
    expect(stderr).toBe(
      "Warning: Sending credentials to lab.example.com:8000 over plain HTTP (--allow-insecure-http).\n",
    );
  });

  it("warns when certificate checks are off, pointing at NODE_EXTRA_CA_CERTS", () => {
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    transport.assertSecureTransport("https://ixora.example.com");
    expect(stderr).toContain("NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks");
    expect(stderr).toContain("NODE_EXTRA_CA_CERTS");
  });
});

describe("isInsecureRemoteUrl", () => {
  it("is true only for plain http to another host", () => {
    expect(transport.isInsecureRemoteUrl("http://ixora.example.com")).toBe(true);
    expect(transport.isInsecureRemoteUrl("http://localhost:8080")).toBe(false);
    expect(transport.isInsecureRemoteUrl("https://ixora.example.com")).toBe(false);
  });
});
