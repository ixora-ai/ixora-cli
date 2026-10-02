import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Statements the docs make about what the instance does, pinned where a page
// once said otherwise. The instance is not available to these tests, so each
// check holds the page to the behavior the instance's own tests establish.
const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("the audit page", () => {
  const page = read("docs/runtime/audit.md");
  const notRecorded = page.split("\n").find((line) => line.startsWith("Not recorded:")) ?? "";

  it("says a bad service-account token is recorded as denied, with no actor", () => {
    expect(notRecorded).toContain(
      "A service-account token that is invalid, revoked, or expired is recorded as denied, with no actor (`-` in `ACTOR`).",
    );
  });

  it("names the 429 throttle that bounds those rows", () => {
    expect(notRecorded).toContain("`429` after 20 failed tokens a minute from one address, and a `429` is not recorded.");
  });

  it("never says a caller without a valid credential cannot grow the trail", () => {
    expect(page).not.toMatch(/cannot grow the trail/);
  });
});
