import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentOSClient } from "@ibm/agentos-sdk";
import {
  loadManifest,
  ManifestError,
  passwordVariable,
  scaffoldAgent,
  secretReferences,
  SOURCE_TYPES,
  validateManifest,
  type AgentManifest,
} from "../../src/lib/agent-manifest.js";
import {
  callParams,
  collectSourceTrust,
  resolvePins,
  resolveSecrets,
  rowCells,
  applySourceRows,
  collectConnectionMap,
  grantsReminders,
  lendLines,
  remapSources,
  sourceRows,
} from "../../src/lib/agent-sources.js";
import { resolveRef } from "../../src/lib/secrets.js";

// ixora/v3 on the client: key sets by apiVersion, the `${NAME}` values apply
// sends, the IBM i certificate pins, `agents call` parameters, the starters.

const FP = "ab".repeat(32);

function v3(patch: Record<string, unknown> = {}): AgentManifest {
  return {
    apiVersion: "ixora/v3",
    kind: "Agent",
    id: "sales",
    name: "Sales",
    sources: {
      shop: { type: "postgres", host: "pg", port: 5432, database: "shop", user: "ro", password: "${SHOP_PASSWORD}" },
    },
    ...patch,
  };
}

describe("validateManifest (ixora/v3)", () => {
  it("accepts the top-level keys and refuses the removed v2 ones", () => {
    expect(() =>
      validateManifest(
        v3({
          tools: { top: { type: "postgres-sql", source: "shop", description: "d", statement: "SELECT 1" } },
          tool_files: ["tools/extra.yaml"],
          prebuilt: ["shop", { source: "shop", toolsets: ["monitor"], exclude: ["execute_sql"], confirm: [] }],
          toolkits: ["web"],
        }),
      ),
    ).not.toThrow();
    expect(() => validateManifest(v3({ profiles: {} }))).toThrow(/Unknown field\(s\) in manifest: profiles/);
  });

  it("refuses a bad source name, a source without a type, a bad tool name", () => {
    expect(() => validateManifest(v3({ sources: { Shop: { type: "postgres" } } }))).toThrow(/Source name 'Shop'/);
    expect(() => validateManifest(v3({ sources: { shop: { host: "x" } } }))).toThrow(/must be a mapping with a type/);
    expect(() => validateManifest(v3({ tools: { "1bad": {} } }))).toThrow(/Tool name '1bad'/);
  });

  it("refuses a prebuilt entry with an unknown key or a non-list", () => {
    expect(() => validateManifest(v3({ prebuilt: [{ source: "shop", sets: ["data"] }] }))).toThrow(
      /Unknown field\(s\) in prebuilt entry: sets/,
    );
    expect(() => validateManifest(v3({ prebuilt: [{ source: "shop", exclude: "execute_sql" }] }))).toThrow(
      /exclude must be a list/,
    );
    expect(() => validateManifest(v3({ prebuilt: [{ toolsets: ["data"] }] }))).toThrow(/source name or \{source/);
  });
});

describe("secretReferences / resolveSecrets", () => {
  it("collects every ${NAME} in source string values, nested ones included, never in tools", () => {
    const refs = secretReferences(
      v3({
        sources: {
          shop: { type: "postgres", password: "${SHOP_PASSWORD}", queryParams: { app: "x-${APP_TAG}" } },
          prod: { type: "ibmi", host: "${PROD_HOST}", password: "${SHOP_PASSWORD}" },
        },
        tools: { t: { type: "postgres-sql", source: "shop", statement: "SELECT '${NOT_A_SECRET}'" } },
      }),
    );
    expect([...refs.entries()]).toEqual([
      ["SHOP_PASSWORD", ["shop", "prod"]],
      ["APP_TAG", ["shop"]],
      ["PROD_HOST", ["prod"]],
    ]);
  });

  it("reads the environment, resolves a ref+ value, and asks only for what is missing", async () => {
    vi.mocked(resolveRef).mockImplementationOnce(() => "from-keyring");
    const prompt = vi.fn(async () => "typed");
    const values = await resolveSecrets(
      v3({ sources: { shop: { type: "postgres", password: "${A}", user: "${B}", host: "${C}" } } }),
      { env: { A: "plain", B: "ref+keyring://ixora/b", C: "" }, interactive: true, prompt },
    );
    expect(values).toEqual({ A: "plain", B: "from-keyring", C: "typed" });
    // An empty value counts as unset (Toolbox treats it as missing).
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]?.[0]).toBe("C (source shop):");
  });

  it("without a terminal, names every missing reference in one error", async () => {
    const prompt = vi.fn();
    await expect(
      resolveSecrets(v3({ sources: { shop: { type: "postgres", password: "${A}", user: "${B}" } } }), {
        env: {},
        interactive: false,
        prompt,
      }),
    ).rejects.toThrow(/export them[\s\S]*A \(source shop\)[\s\S]*B \(source shop\)/);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("a ref that fails names the variable, not the value", async () => {
    vi.mocked(resolveRef).mockImplementationOnce(() => {
      throw new Error("the command exited 1; run it yourself to see why");
    });
    await expect(
      resolveSecrets(v3(), { env: { SHOP_PASSWORD: "ref+cmd://false" }, interactive: false, prompt: vi.fn() }),
    ).rejects.toThrow(/Could not resolve SHOP_PASSWORD from its ref: the command exited 1/);
  });
});

describe("resolvePins", () => {
  const cert = {
    fingerprint: `sha256:${FP}`,
    subject: "CN=ibmi",
    issuer: "CN=ibmi",
    not_after: "2099-01-01T00:00:00Z",
    self_signed: true,
  };
  let calls: string[];
  let sources: unknown[];
  let client: AgentOSClient;
  beforeEach(() => {
    calls = [];
    sources = [];
    client = {
      request: vi.fn(async (method: string, path: string) => {
        calls.push(`${method} ${path}`);
        if (path === "/connections/probe") return cert;
        if (path.endsWith("/sources")) return sources;
        throw new Error(`unexpected ${method} ${path}`);
      }),
    } as unknown as AgentOSClient;
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => vi.restoreAllMocks());

  const ibmi = (doc: Record<string, unknown> = {}) =>
    v3({ sources: { prod: { type: "ibmi", host: "${PROD_HOST}", user: "SVC", password: "${P}", ...doc } } });

  it("a manifest fingerprint is the pin: nothing is probed", async () => {
    const pins = await resolvePins(client, ibmi({ fingerprint: `SHA256:${FP.toUpperCase()}` }), { PROD_HOST: "h" });
    expect(pins).toEqual({ prod: `sha256:${FP}` });
    expect(calls).toEqual([]);
  });

  it("--trust probes the substituted host and must match", async () => {
    const pins = await resolvePins(client, ibmi(), { PROD_HOST: "ibmi.example.com" }, { trust: { prod: FP } });
    expect(pins).toEqual({ prod: `sha256:${FP}` });
    expect(calls).toEqual(["GET /agents/sales/sources", "POST /connections/probe"]);
    await expect(
      resolvePins(client, ibmi(), { PROD_HOST: "h" }, { trust: { prod: "cd".repeat(32) } }),
    ).rejects.toThrow(/not the one passed with --trust/);
  });

  // The agent-owned connection's document is the source as the manifest
  // wrote it: a `${NAME}` host stays text there.
  const OWN = { id: "c1", name: "sales.prod", scope: "personal", owner: "devuser", agent_owned: true };
  const stored = (document: unknown, connection: Record<string, unknown> = OWN) => [
    { name: "prod", type: "ibmi", engine: "ibmi", connection, document },
  ];
  const literal = () => ibmi({ host: "ibmi.example.com" });

  it("skips the probe when the agent-owned connection already points at the same host and port", async () => {
    sources = stored({ type: "ibmi", host: "ibmi.example.com", port: 8076 });
    expect(await resolvePins(client, literal(), {})).toEqual({});
    expect(calls).toEqual(["GET /agents/sales/sources"]);
    // --trust on the same endpoint is sent as given, with no probe.
    expect(await resolvePins(client, literal(), {}, { trust: { prod: FP } })).toEqual({ prod: `sha256:${FP}` });
    expect(calls).not.toContain("POST /connections/probe");
  });

  it("probes when only the case or a trailing dot of the host differs, as the server treats that as moved", async () => {
    for (const host of ["IBMI.example.com", "ibmi.example.com."]) {
      calls.length = 0;
      sources = stored({ host, port: 8076 });
      await resolvePins(client, literal(), {}, { yes: true });
      expect(calls).toContain("POST /connections/probe");
    }
  });

  it("probes a ${NAME} host: the stored document keeps the reference, not the value it had", async () => {
    sources = stored({ host: "${PROD_HOST}", port: 8076 });
    expect(await resolvePins(client, ibmi(), { PROD_HOST: "ibmi.example.com" }, { yes: true })).toEqual({
      prod: `sha256:${FP}`,
    });
    expect(calls).toEqual(["GET /agents/sales/sources", "POST /connections/probe"]);
  });

  it("probes when the document is hidden, the port moved, or the source runs on a stored connection today", async () => {
    const cases: Array<[unknown, Record<string, unknown>]> = [
      [null, OWN],
      [{ host: "ibmi.example.com", port: 9471 }, OWN],
      [{ host: "ibmi.example.com", port: 8076 }, { ...OWN, name: "prod_ro", agent_owned: false }],
    ];
    for (const [document, connection] of cases) {
      calls = [];
      sources = stored(document, connection);
      expect(await resolvePins(client, literal(), {}, { yes: true })).toEqual({ prod: `sha256:${FP}` });
      expect(calls).toContain("POST /connections/probe");
    }
  });

  it("a named ibmi source needs no pin: nothing is read or probed, and --trust for it is refused", async () => {
    const named = v3({ sources: { prod: { type: "ibmi", connection: "prod_ro" } } });
    expect(await resolvePins(client, named, {})).toEqual({});
    expect(calls).toEqual([]);
    await expect(resolvePins(client, named, {}, { trust: { prod: FP } })).rejects.toThrow(/not an inline ibmi source/);
  });

  it("probes a moved source and trusts it with --yes; without a terminal it names the --trust value", async () => {
    sources = stored({ host: "old", port: 8076 });
    expect(await resolvePins(client, ibmi(), { PROD_HOST: "new" }, { yes: true })).toEqual({ prod: `sha256:${FP}` });
    await expect(resolvePins(client, ibmi(), { PROD_HOST: "new" }, { interactive: false })).rejects.toThrow(
      `pass --trust prod=sha256:${FP}`,
    );
  });

  it("refuses --trust for a name that is not an ibmi source", async () => {
    await expect(resolvePins(client, v3(), {}, { trust: { shop: FP } })).rejects.toThrow(ManifestError);
  });

  it("parses --trust <source>=<fingerprint>", () => {
    expect(collectSourceTrust(`prod=sha256:${FP}`)).toEqual({ prod: FP });
    expect(() => collectSourceTrust("prod")).toThrow(/<source>=sha256/);
    expect(() => collectSourceTrust("prod=sha256:zz")).toThrow(/SHA-256/);
  });
});

describe("agents call parameters", () => {
  it("types -p values that read as JSON, keeps the rest as strings, and lays them over --params", () => {
    expect(callParams('{"city": "10", "limit": 1}', { limit: "5", name: "Oslo", zip: "02134", on: "true" })).toEqual({
      city: "10",
      limit: 5,
      name: "Oslo",
      zip: "02134",
      on: true,
    });
    expect(() => callParams("[1]")).toThrow(/JSON object/);
    expect(() => callParams("{")).toThrow(/JSON object/);
  });

  it("rowCells: the union of keys in first-seen order, nested values as JSON", () => {
    expect(rowCells([{ a: 1 }, { b: { x: 1 }, a: 2 }])).toEqual({
      keys: ["a", "b"],
      rows: [
        { a: 1, b: undefined },
        { a: 2, b: '{"x":1}' },
      ],
    });
  });
});

describe("named sources and the apply report", () => {
  const SHARED = { id: "c1", name: "shop_ro", scope: "instance" as const, owner: "admin", agent_owned: false };
  const MINE = { id: "c2", name: "shop_rw", scope: "personal" as const, owner: "devuser", agent_owned: false };
  const OWN = { id: "c3", name: "sales.support", scope: "personal" as const, owner: "devuser", agent_owned: true };

  it("parses --connection <source>=<name>", () => {
    expect(collectConnectionMap("shop=my_shop", { crm: "crm_ro" })).toEqual({ crm: "crm_ro", shop: "my_shop" });
    for (const bad of ["shop", "=x", "shop="]) expect(() => collectConnectionMap(bad)).toThrow(/<source>=<connection>/);
  });

  it("a remapped source asks for no ${NAME}: it becomes {type, connection}", () => {
    const remapped = remapSources(v3(), { shop: "my_shop" });
    expect(remapped.sources).toEqual({ shop: { type: "postgres", connection: "my_shop" } });
    expect([...secretReferences(remapped).keys()]).toEqual([]);
    expect(remapSources(v3(), {})).toEqual(v3());
    expect(() => remapSources(v3(), { nope: "my_shop" })).toThrow("The manifest has no source nope. Its sources: shop.");
  });

  it("the sources table names the connection, its scope, access and what enforces it", () => {
    const rows = applySourceRows([
      { name: "shop", type: "postgres", engine: "toolbox", status: "created", connection: SHARED, access: "read_only", enforced_by: "grants", tools: [] },
      { name: "shop_rw", type: "postgres", engine: "toolbox", status: "unchanged", connection: MINE, access: "read_write", enforced_by: "grants", tools: [] },
      { name: "support", type: "mysql", engine: "toolbox", status: "new", connection: null, access: "read_only", enforced_by: "grants", tools: [] },
      { name: "prod", type: "ibmi", engine: "ibmi", status: "removed", connection: null, access: null, enforced_by: "statement_gate", tools: [] },
    ]);
    expect(rows).toEqual([
      { name: "shop", type: "postgres", connection: "shop_ro", scope: "instance", access: "read_only", enforced_by: "grants", status: "created" },
      { name: "shop_rw", type: "postgres", connection: "shop_rw", scope: "personal: devuser", access: "read_write", enforced_by: "grants", status: "unchanged" },
      { name: "support", type: "mysql", connection: "(inline)", scope: "-", access: "read_only", enforced_by: "grants", status: "new" },
      { name: "prod", type: "ibmi", connection: "-", scope: "-", access: "-", enforced_by: "statement gate", status: "removed" },
    ]);
  });

  it("lends read as done on apply and as would-be on diff; only new sources get the grants reminder", () => {
    const lend = { source: "shop_rw", connection: "shop_rw", connection_id: "c2", type: "postgres", runners: "every member with agents:sales:run" };
    expect(lendLines([lend], "sales", "apply")).toEqual([
      "Lent your connection shop_rw (source shop_rw) to every member with agents:sales:run.",
    ]);
    expect(lendLines([lend], "sales", "diff")).toEqual(["Would lend your connection shop_rw to everyone who may run sales."]);
    expect(
      grantsReminders([
        { name: "shop", type: "postgres", engine: "toolbox", status: "created", connection: SHARED, access: "read_only", enforced_by: "grants", tools: [] },
        { name: "support", type: "mysql", engine: "toolbox", status: "created", connection: OWN, access: "read_only", enforced_by: "grants", tools: [] },
        { name: "shop_rw", type: "postgres", engine: "toolbox", status: "unchanged", connection: MINE, access: "read_write", enforced_by: "grants", tools: [] },
      ]),
    ).toEqual([
      "Give shop_ro only the grants this agent's tools need.",
      "Give sales.support only the grants this agent's tools need.",
    ]);
  });

  it("agents sources rows: an agent-owned connection reads as scope agent; an error shows as the detail", () => {
    expect(
      sourceRows([
        { name: "support", type: "mysql", engine: "toolbox", access: "read_only", connection: OWN, document: null, secrets: null, state: "error", processes: 0, tools: [{ name: "t" }], error: "boom" },
      ]),
    ).toEqual([
      { name: "support", type: "mysql", connection: "sales.support", scope: "agent", access: "read_only", state: "error", tools: ["t"], ok: undefined, detail: "boom" },
    ]);
  });
});

describe("agents init --source-type starters", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ixora-v3-init-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each(SOURCE_TYPES)("the %s starter loads as a valid v3 manifest", (type) => {
    const root = join(dir, type);
    for (const [rel, text] of Object.entries(scaffoldAgent({ id: "order-desk", type }))) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    const loaded = loadManifest(root);
    expect(loaded.manifest.apiVersion).toBe("ixora/v3");
    expect(Object.keys(loaded.files)).toEqual(["instructions.md"]);
    const source = loaded.manifest.sources?.main;
    expect(source?.type).toBe(type);
    const tools = loaded.manifest.tools as unknown as Record<string, Record<string, unknown>>;
    const [tool] = Object.values(tools);
    expect(tool?.source).toBe("main");
    expect(String(tool?.type)).toBe(`${type}-sql`);
    const refs = [...secretReferences(loaded.manifest).keys()];
    // SQLite has no password: its starter names a file instead.
    expect(refs).toEqual(type === "sqlite" ? [] : ["ORDER_DESK_PASSWORD"]);
    expect(loaded.manifest.prebuilt).toEqual(
      type === "sqlite"
        ? [{ source: "main", exclude: ["execute_sql"] }]
        : type === "ibmi"
          ? [{ source: "main", toolsets: ["sql", "discovery", "cl"] }]
          : ["main"],
    );
  });

  it("tool_files are read into the bundle under their normalized key; an escape is refused", () => {
    const root = join(dir, "tf");
    mkdirSync(join(root, "tools"), { recursive: true });
    writeFileSync(join(root, "tools", "extra.yaml"), "tools: {}\n");
    writeFileSync(
      join(root, "agent.yaml"),
      "apiVersion: ixora/v3\nkind: Agent\nid: tf\nname: TF\ntool_files: [./tools/extra.yaml]\n",
    );
    const loaded = loadManifest(root);
    expect(loaded.manifest.tool_files).toEqual(["tools/extra.yaml"]);
    expect(loaded.files).toEqual({ "tools/extra.yaml": "tools: {}\n" });
    writeFileSync(
      join(root, "agent.yaml"),
      "apiVersion: ixora/v3\nkind: Agent\nid: tf\nname: TF\ntool_files: [../x.yaml]\n",
    );
    expect(() => loadManifest(root)).toThrow(/tool_files must be a relative path inside/);
  });

  it("derives a valid variable name from any id", () => {
    expect(passwordVariable("sales-analyst")).toBe("SALES_ANALYST_PASSWORD");
    expect(passwordVariable("2fa-bot")).toBe("AGENT_2FA_BOT_PASSWORD");
  });
});
