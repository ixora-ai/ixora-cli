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

  // The instance records a service account only when agno verified its token
  // (ixora auth/decisions.py), so a bad token writes no row.
  it("lists an unknown, revoked, or expired service-account token as not recorded", () => {
    expect(notRecorded).toContain(
      "requests with no valid credential (no credential, a person's expired or invalid access token, or an unknown, revoked, or expired service-account token)",
    );
  });

  it("says a caller without a valid credential cannot grow the trail", () => {
    expect(notRecorded).toContain("A caller without a valid credential cannot grow the trail.");
  });

  it("never says a bad service-account token is recorded as denied", () => {
    expect(page).not.toMatch(/recorded as denied/);
    expect(page).not.toMatch(/no actor/);
  });
});

describe("the MCP page's mcp-client role", () => {
  const page = read("docs/runtime/mcp.md");
  const recipe = /ixora roles create mcp-client \\\n([\s\S]*?)ixora mcp add/.exec(page)?.[1] ?? "";
  const granted = [...recipe.matchAll(/--scope (\S+)/g)].map((m) => m[1] as string);
  const table = page.slice(page.indexOf("| Tool | Scopes it needs |")).split("\n\n")[0] ?? "";
  const needed = [...table.matchAll(/`([a-z_]+:[a-z]+)`/g)].map((m) => m[1] as string);

  it("holds every scope the tool table names", () => {
    expect(granted.length).toBeGreaterThan(0);
    expect(needed).toEqual(expect.arrayContaining(["config:read", "agents:run", "teams:run", "workflows:run", "sessions:read"]));
    for (const scope of needed) expect(granted).toContain(scope);
  });

  it("reads each kind it runs, since get_agentos_config lists only what the account can read", () => {
    for (const scope of granted.filter((s) => s.endsWith(":run"))) {
      expect(granted).toContain(scope.replace(/:run$/, ":read"));
    }
  });

  it("reports the recipe's scope count in the sample output", () => {
    expect(page).toContain(`(role mcp-client, ${granted.length} scopes)`);
  });

  it("gives a one-agent role the agent's :read and :run, and the config tool's :read", () => {
    const bullet = page.split("\n").find((line) => line.startsWith("- A role scoped to one agent")) ?? "";
    for (const scope of ["config:read", "agents:order-holds:read", "agents:order-holds:run"]) {
      expect(bullet).toContain(`\`${scope}\``);
    }
  });

  it("says get_agentos_config lists what the account can read", () => {
    expect(page).toContain("lists the agents, teams, and workflows the account can read, with their ids");
    expect(page).not.toMatch(/workflows the account can run/);
    expect(page).not.toMatch(/needed only to poll/);
  });
});

describe("the access page's privileged_scopes refusal", () => {
  const line =
    read("docs/runtime/access.md")
      .split("\n")
      .find((l) => l.includes("grants privileged scope(s)")) ?? "";

  it("lists the member role's first privileged scopes, sorted as the instance sorts them", () => {
    // The instance's member template holds agents:read, run and delete but not
    // agents:write, so its sorted privileged scopes begin with these three.
    expect(/scope\(s\): (.+), … \(400 privileged_scopes\)$/.exec(line)?.[1]).toBe(
      "agents:delete, approvals:write, components:delete",
    );
  });
});

describe("the pages that list what an instance with authentication off refuses", () => {
  // Only the /auth/roles tree is refused there. `roles scopes` without --role
  // reads GET /auth/scopes, which any caller may (see tests/agentos/roles.test.ts).
  it.each(["docs/runtime/access.md", "docs/troubleshooting.md"])("%s excepts a plain roles scopes", (page) => {
    const refused = read(page)
      .split("\n")
      .find((line) => line.includes("`logout`") && line.includes("`mcp add`"));
    expect(refused).toContain("`roles` (except a plain `roles scopes`)");
  });
});

describe("the manifest pages' options refusals", () => {
  // The instance refuses these keys in `options` (ixora runtime/agents.py
  // REFUSED_CONFIG_KEYS) because no stored agent carries them.
  const REFUSED = ["filesystem", "offload_tool_results", "save_response_to_file"];

  it.each([
    ["docs/runtime/agents.md", "| `options` |"],
    ["plugins/use-ixora/skills/build-ibmi-agent/references/manifest.md", "`options` refuses"],
  ])("%s names the keys the instance refuses", (page, startsWith) => {
    const line = read(page)
      .split("\n")
      .find((l) => l.startsWith(startsWith));
    expect(line).toBeDefined();
    for (const key of REFUSED) expect(line).toContain(`\`${key}\``);
  });
});
