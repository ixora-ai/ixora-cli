import { describe, it, expect } from "vitest";
import {
  findAttention,
  overviewRow,
  runsAs,
  unusedConnections,
} from "../../src/lib/agent-overview.js";
import type { AgentRuntime, BindingRow, Connection } from "../../src/lib/agent-runtime.js";
import type { ConnectionView } from "../../src/lib/connection-document.js";

// The per-agent overview `ixora status` and `ixora agents list` print: who an
// agent runs as for the caller, its state, and what needs attention.

function conn(name: string, extra: Partial<Connection> = {}): Connection {
  return {
    id: name,
    owner: "admin",
    name,
    host: "acmedev.example.com",
    port: 8076,
    user: name.split("@")[0]?.toUpperCase() ?? "",
    system_name: "ACMEDEV",
    release: null,
    special_authorities: [],
    group_profile: null,
    options: {},
    tls_fingerprint: "",
    credential_version: 1,
    created_at: "",
    updated_at: "",
    last_checked_at: null,
    last_used_at: null,
    is_default: false,
    ...extra,
  };
}

function slot(name: string, bound: Connection | null, fallback: Connection | null = null): BindingRow {
  const effective = bound
    ? { connection: bound, via: "binding" as const }
    : fallback
      ? { connection: fallback, via: "default" as const }
      : null;
  return { slot: name, description: null, requires: {}, connection: bound, allow_override: false, effective };
}

function runtime(id: string, profiles: BindingRow[], extra: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id,
    name: null,
    source: "manifest",
    version: 1,
    source_ref: null,
    source_commit: null,
    dirty: null,
    profiles,
    unbound: profiles.filter((p) => !p.connection).map((p) => p.slot),
    runnable: profiles.every((p) => p.effective),
    schedulable: profiles.every((p) => p.connection),
    can_bind: false,
    override_ignored: false,
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    approval: { mode: "confirm", rule: "default" },
    schedules: [],
    ...extra,
  };
}

const DEVUSER = conn("devuser@acmedev");
const SVC = conn("svc@acmedev");

describe("runsAs", () => {
  it("names the binding, the caller's default, no connection, or no IBM i", () => {
    expect(runsAs(runtime("a", [slot("default", SVC)]))).toBe("svc@acmedev");
    expect(runsAs(runtime("a", [slot("default", null, DEVUSER)]))).toBe("devuser@acmedev (your default)");
    expect(runsAs(runtime("a", [slot("default", null)]))).toBe("no connection");
    expect(runsAs(runtime("a", []))).toBe("no IBM i");
  });

  it("names each slot when there are several", () => {
    const rt = runtime("a", [slot("inspect", SVC), slot("release", null)]);
    expect(runsAs(rt)).toBe("inspect: svc@acmedev, release: no connection");
  });
});

describe("overviewRow", () => {
  it("counts schedules in the state", () => {
    const rt = runtime("a", [slot("default", SVC)], {
      schedules: [{ id: "s", name: "s", cron: "* * * * *", enabled: true }],
    });
    expect(overviewRow({ id: "a", name: "A" }, rt)).toMatchObject({
      runs_as: "svc@acmedev",
      approval: "confirm",
      state: "ready · 1 schedule",
      runnable: true,
    });
  });

  it("falls back to the listed model with no runtime view", () => {
    expect(overviewRow({ id: "a", name: "A", model: { model: "gpt-4o" } }, null)).toMatchObject({
      runs_as: "-",
      model: "gpt-4o",
      state: "-",
      runnable: null,
    });
  });
});

describe("findAttention", () => {
  const base = { me: { default_connection: null }, connections: [] as Connection[], providers: null };

  it("groups agents with the same problem, and tells a member to add a connection", () => {
    const items = findAttention({
      ...base,
      runtimes: [runtime("a", [slot("default", null)]), runtime("b", [slot("default", null)])],
    });
    expect(items).toEqual([
      { subject: "a, b", problem: "not runnable: no connection to run as", fix: "ixora connections add" },
    ]);
  });

  it("tells a member with connections but no default to set one", () => {
    const [item] = findAttention({
      ...base,
      connections: [DEVUSER],
      runtimes: [runtime("a", [slot("default", null)])],
    });
    expect(item?.fix).toBe("ixora connections default <name>");
  });

  it("gives the bind line to the agent's owner or an admin", () => {
    const [item] = findAttention({
      ...base,
      runtimes: [runtime("a", [slot("default", null)], { can_bind: true })],
    });
    expect(item?.fix).toBe("ixora agents bind a <connection>");
  });

  it("flags schedules an unbound profile keeps from running, even when the caller can run it", () => {
    const rt = runtime("a", [slot("default", null, DEVUSER)], {
      can_bind: true,
      schedules: [{ id: "s", name: "s", cron: "* * * * *", enabled: true }],
    });
    expect(findAttention({ ...base, runtimes: [rt] })).toEqual([
      {
        subject: "a",
        problem: "1 schedule cannot run: schedules need every profile bound",
        fix: "ixora agents bind a <connection>",
      },
    ]);
  });

  it("flags a model whose provider has no key, once per model", () => {
    const items = findAttention({
      ...base,
      providers: [{ name: "anthropic", active: true, has_key: false }],
      runtimes: [runtime("a", [slot("default", SVC)]), runtime("b", [slot("default", SVC)])],
    });
    expect(items).toEqual([
      {
        subject: "anthropic:claude-sonnet-4-6",
        problem: "provider anthropic has no key (used by a, b)",
        fix: "ixora models providers add anthropic",
      },
    ]);
  });

  it("skips providers when the caller may not read them, and keyless providers", () => {
    const ollama = runtime("a", [slot("default", SVC)], {
      model: { id: "ollama:llama3", rule: "default" },
    });
    expect(findAttention({ ...base, runtimes: [ollama], providers: [] })).toEqual([]);
    expect(findAttention({ ...base, runtimes: [runtime("b", [slot("default", SVC)])] })).toEqual([]);
  });
});

describe("unusedConnections", () => {
  /** The `/connections` view of a connection: only the fields unusedConnections reads matter. */
  const view = (name: string, extra: Partial<ConnectionView>): ConnectionView =>
    ({ id: name, name, type: "ibmi", scope: "personal", is_default: false, used_by: [], ...extra }) as ConnectionView;

  it("lists connections no agent uses that are not the default", () => {
    const list = [
      view("a@acmedev", { is_default: true }),
      view("b@acmedev", { used_by: ["x"] }),
      view("c@acmedev", {}),
    ];
    expect(unusedConnections(list)).toEqual(["c@acmedev"]);
  });
});
