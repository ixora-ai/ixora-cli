import { vi } from "vitest";

// No test touches the OS keyring: storing falls back to plaintext and deletes
// are no-ops. They are mocks, so a test can stand in for a keyring
// (`vi.mocked(sealIfAvailable).mockImplementationOnce(…)`, likewise
// `resolveRef`); tests/lib/secrets.test.ts unmocks the module to exercise the
// real store.
vi.mock("../src/lib/secrets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/secrets.js")>();
  return {
    ...actual,
    sealIfAvailable: vi.fn((_account: string, value: string) => value),
    keyringDelete: vi.fn(),
    resolveRef: vi.fn(actual.resolveRef),
  };
});
