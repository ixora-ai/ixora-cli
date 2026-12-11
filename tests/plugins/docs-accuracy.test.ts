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
    ["plugins/use-ixora/skills/build-ixora-agent/references/manifest.md", "`options` refuses"],
  ])("%s names the keys the instance refuses", (page, startsWith) => {
    const line = read(page)
      .split("\n")
      .find((l) => l.startsWith(startsWith));
    expect(line).toBeDefined();
    for (const key of REFUSED) expect(line).toContain(`\`${key}\``);
  });
});

describe("the pages that state what the shipped member role holds", () => {
  // The instance's member template (ixora auth/roles.py MEMBER_V1) holds
  // these scopes and none of ADMIN_ONLY_SCOPES. The handlers narrow some to
  // the caller's own rows or to the owner or an admin, but a page must not say
  // a member lacks the scope.
  const HELD: Record<string, string[]> = {
    agents: ["read", "run", "delete"],
    components: ["read", "write", "delete"],
    evals: ["read", "write", "delete"],
    knowledge: ["read", "write", "delete"],
    learnings: ["read", "write", "delete"],
    metrics: ["read"],
  };

  it.each([
    ["docs/runtime/agents.md", "agents"],
    ["docs/runtime/components.md", "components"],
    ["docs/runtime/evals.md", "evals"],
    ["docs/runtime/knowledge.md", "knowledge"],
    ["docs/runtime/learnings.md", "learnings"],
    ["docs/runtime/metrics.md", "metrics"],
  ])("%s names the %s scopes the member role holds", (page, resource) => {
    const text = read(page);
    const wanted = resource === "components" ? ["delete"] : (HELD[resource] as string[]);
    for (const action of wanted) expect(text).toContain(`\`${resource}:${action}\``);
  });

  it.each([
    ["docs/runtime/learnings.md", [/Admin only\./, /needs an admin\. The member role holds only/]],
    ["docs/runtime/metrics.md", [/Metrics are admin-only/, /Members hold no `metrics` scope/]],
    ["docs/runtime/evals.md", [/Admin only/, /holds no eval scopes/]],
    ["docs/runtime/agents.md", [/Admin only\./, /\*\*Only an admin\*\* can delete/]],
    ["docs/runtime/components.md", [/Admin only\./, /Only an admin can `delete`/]],
    ["docs/runtime/knowledge.md", [/A member who runs `upload`/]],
  ] as [string, RegExp[]][])("%s drops the claims the shipped member role contradicts", (page, stale) => {
    const text = read(page);
    for (const pattern of stale) expect(text).not.toMatch(pattern);
  });

  it("keeps a member's own-data limits on learnings, components, and agents", () => {
    expect(read("docs/runtime/learnings.md")).toContain("A learning with no owner needs an admin.");
    expect(read("docs/runtime/components.md").replace(/\s+/g, " ")).toContain(
      "a member can archive, restore, or delete a version of only a component they own",
    );
    expect(read("docs/runtime/agents.md")).toContain("Only its owner or an admin can archive it.");
  });

  it("marks the same scopes as held in the roles scopes sample", () => {
    // The first matrix is a plain `roles scopes` as a member; a later one is a
    // one-agent role.
    const sample = read("docs/runtime/roles.md").split("RESOURCE")[1]?.split("✓ you hold it")[0] ?? "";
    const rows = new Map(
      sample
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter((cells) => cells.length === 5)
        .map((cells) => [cells[0] as string, cells.slice(1)] as const),
    );
    const COLUMN = { read: 0, write: 1, delete: 2, run: 3 } as const;
    for (const [resource, actions] of Object.entries(HELD)) {
      const cells = rows.get(resource);
      expect(cells, `${resource} row`).toBeDefined();
      for (const action of actions) {
        expect(cells?.[COLUMN[action as keyof typeof COLUMN]], `${resource}:${action}`).toBe("✓");
      }
    }
  });

  it("says a role scoped to one agent lists its agents without a global agents scope", () => {
    expect(read("docs/runtime/roles.md")).toContain(
      "A role with one-agent scopes needs no global `agents` scope: `ixora agents list` shows the agents it can read.",
    );
    expect(read("docs/runtime/agents.md")).toContain("needs no global `agents:read`");
  });
});

describe("agno's /filesystem routes", () => {
  // The instance opens agno's read-only /filesystem routes to every caller who
  // may read agents (ixora#367), so the filesystem_disabled refusal is gone.
  it("is no longer a refusal on the access and audit pages", () => {
    expect(read("docs/runtime/access.md")).not.toContain("filesystem_disabled");
    expect(read("docs/runtime/audit.md")).not.toContain("filesystem_disabled");
  });

  it("says members browse them with agents:read", () => {
    expect(read("docs/runtime/filesystems.md")).toContain("Every member can run these commands (the `agents:read` scope).");
  });
});

describe("the agents list samples", () => {
  // `agents list` prints ID, RUNS AS, MODEL, APPROVALS and STATE in a terminal; NAME and
  // DESCRIPTION appear only under -o wide (src/agentos/agents.ts).
  it.each(["docs/runtime/access.md", "docs/output-formats.md"])("%s shows the RUNS AS layout", (rel) => {
    const lines = read(rel).split("\n");
    const at = lines.findIndex((l) => l.startsWith("$ ixora agents list"));
    expect(at, "an `agents list` sample").toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]?.trim().split(/\s{2,}/)).toEqual(["ID", "RUNS AS", "MODEL", "APPROVALS", "STATE"]);
  });
});

describe("the orders-portal role", () => {
  // A role reaches one agent only with both :read (list, get) and :run, so every
  // sample that defines the role grants both (roles.md and access.md agree).
  const roles = read("docs/runtime/roles.md");
  const BOTH = ["agents:order-holds:read", "agents:order-holds:run"];

  it("is created with read and run in every sample", () => {
    const creates = [
      ...roles.split("\n"),
      ...read("docs/runtime/access.md").split("\n"),
    ].filter((l) => l.includes("ixora roles create orders-portal"));
    expect(creates.length).toBeGreaterThanOrEqual(3);
    for (const line of creates) for (const scope of BOTH) expect(line).toContain(`--scope ${scope}`);
  });

  it("shows both scopes under Per resource and counts two in the roles list", () => {
    expect(roles).toContain(`Per resource: ${BOTH.join(", ")}`);
    const row = roles.split("\n").find((l) => l.trim().startsWith("orders-portal ")) ?? "";
    expect(row.trim().split(/\s{2,}/)[1]).toBe("2");
  });
});

describe("the build-ixora-agent skill's manifest keys", () => {
  // The CLI rejects any other top-level key with MANIFEST_KEYS, so the skill's
  // list must be that set.
  it("lists exactly the keys the CLI accepts", async () => {
    const { MANIFEST_KEYS } = await import("../../src/lib/agent-manifest.js");
    const page = read("plugins/use-ixora/skills/build-ixora-agent/references/manifest.md");
    const listed = /The valid top-level keys are `([^`]+)`/.exec(page)?.[1]?.split(", ") ?? [];
    expect(listed).toEqual([...MANIFEST_KEYS].filter((key) => key !== "$schema"));
  });
});

describe("the company page's refusals", () => {
  const page = read("docs/runtime/company.md");

  // A 4xx refusal that carries an error_id prints its detail alone
  // (src/lib/agentos-errors.ts), so the page quotes that sentence.
  it("quotes what the CLI prints for someone else's record", () => {
    expect(page).not.toContain("exits `1` with `403 not_owner`");
    expect(page).toContain("`Error: Only this Task's owner or an admin may change it.`");
  });

  // src/agentos/company.ts has no routines cancel or restore command.
  it("lists only Routine commands the CLI has", () => {
    const row = page.split("\n").find((line) => line.endsWith("| They own the Routine |")) ?? "";
    expect(row).not.toMatch(/cancel|restore/);
  });
});

describe("the company page's scope table", () => {
  const rows = read("docs/runtime/company.md").split("\n");
  const row = (command: string): string => rows.find((line) => line.startsWith(`| \`${command}\` |`)) ?? "";

  // `tasks context add` reads the Task (GET /company/tasks/{id}, tasks:read)
  // before it posts, for every reference kind.
  it("names tasks:read for tasks context add", () => {
    expect(row("tasks context add")).toBe("| `tasks context add` | `tasks:read`, `tasks:write` and `wiki:read` |");
  });

  it("names only tasks:write for tasks context remove", () => {
    expect(row("tasks context remove")).toBe("| `tasks context remove` | `tasks:write` |");
  });
});

// The instance writes a read-only session setting only on postgres, mysql and
// sqlite (ixora toolbox/render.py SESSION_READ_ONLY), and every Toolbox type
// takes a connection override and runs on explore through the tools its
// prebuilt file has (connections/explore_toolbox.py).
describe("the runtime pages on Toolbox types other than postgres, mysql and sqlite", () => {
  it("agents.md does not list four types as if they were every type", () => {
    const page = read("docs/runtime/agents.md");
    expect(page).not.toContain("(`ibmi`, `postgres`, `mysql`, `sqlite`)");
    expect(page).not.toMatch(/On a Toolbox source\s*\(`postgres`, `mysql`, `sqlite`\)/);
  });

  it("explore.md has an other-types column", () => {
    expect(read("docs/runtime/explore.md")).toContain("| Command | postgres | mysql | sqlite | other types |");
  });

  it("no page says read_only is a session default on every Toolbox type", () => {
    expect(read("docs/runtime/connections.md")).not.toContain(
      "On a Toolbox type, Ixora does not check statements, so `access: read_only` is a session default",
    );
    expect(read("docs/runtime/explore.md")).not.toContain("On a `read_only` connection the session starts read-only");
  });
});
