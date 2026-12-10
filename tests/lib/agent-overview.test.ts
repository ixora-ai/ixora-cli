import { describe, it, expect } from "vitest";
import {
  findAttention,
  overviewRow,
  runsAs,
  unusedConnections,
} from "../../src/lib/agent-overview.js";
import type { AgentRuntime } from "../../src/lib/agent-runtime.js";
import type { SourceView } from "../../src/lib/agent-sources.js";
import type { ConnectionView } from "../../src/lib/connection-document.js";

// The per-agent overview `ixora status` and `ixora agents list` print: who an
// agent runs as (its sources' connections), its state, and what needs attention.

/** A source on the connection `connection`, or with none (a caller who may not read it sees the name only). */
function source(name: string, connection: string | null): SourceView {
  return {
    name,
    type: "ibmi",
    engine: "ibmi",
    access: "read_only",
    connection: connection
      ? { id: connection, name: connection, scope: "instance", owner: "admin", agent_owned: false }
      : null,
    document: null,
    secrets: null,
    state: "ready",
    processes: 0,
    tools: [],
  } as SourceView;
}

function runtime(id: string, sources: SourceView[], extra: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id,
    name: null,
    source: "manifest",
    version: 1,
    source_ref: null,
    source_commit: null,
    dirty: null,
    runnable: true,
    sources,
    model: { id: "anthropic:claude-sonnet-4-6", rule: "default" },
    approval: { mode: "confirm", rule: "default" },
    schedules: [],
    ...extra,
  };
}

const SVC = "svc@acmedev";

describe("runsAs", () => {
  it("names the one source's connection, or - for an agent without sources", () => {
    expect(runsAs(runtime("a", [source("system", SVC)]))).toBe("svc@acmedev");
    expect(runsAs(runtime("a", []))).toBe("-");
  });

  it("names each source when there are several", () => {
    const rt = runtime("a", [source("system", SVC), source("shop", null)]);
    expect(runsAs(rt)).toBe("system: svc@acmedev, shop: no connection");
  });
});

describe("overviewRow", () => {
  it("counts schedules in the state", () => {
    const rt = runtime("a", [source("system", SVC)], {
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
  const base = { providers: null };
  const stuck = (id: string, source: AgentRuntime["source"] = "manifest") =>
    runtime(id, [], { source, runnable: false });

  it("groups manifest agents with the same problem and names the apply that fixes them", () => {
    expect(findAttention({ ...base, runtimes: [stuck("a"), stuck("b"), runtime("c", [source("system", SVC)])] })).toEqual([
      {
        subject: "a, b",
        problem: "not runnable: its manifest needs an apply, or a source's connection is gone or its owner disabled",
        fix: "ixora agents apply <manifest> --connection <source>=<name>",
      },
    ]);
  });

  it("names the examples apply of ibmi-agent for a code agent and the conversion for a Studio agent", () => {
    expect(findAttention({ ...base, runtimes: [stuck("jobs", "code"), stuck("helper", "stored")] })).toEqual([
      {
        subject: "jobs",
        problem: "not runnable: the built-in agent ibmi-agent is not applied",
        fix: "an admin applies it from the Ixora repository: ixora agents apply examples/ibmi-agents/ibmi-agent --connection system=<connection>",
      },
      {
        subject: "helper",
        problem: "not runnable: it uses IBM i tools without a sources: block",
        fix: "write it as an ixora/v3 manifest and apply it: ixora agents apply <manifest>",
      },
    ]);
  });

  it("flags a model whose provider has no key, once per model", () => {
    const items = findAttention({
      ...base,
      providers: [{ name: "anthropic", active: true, has_key: false }],
      runtimes: [runtime("a", [source("system", SVC)]), runtime("b", [source("system", SVC)])],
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
    const ollama = runtime("a", [source("system", SVC)], {
      model: { id: "ollama:llama3", rule: "default" },
    });
    expect(findAttention({ ...base, runtimes: [ollama], providers: [] })).toEqual([]);
    expect(findAttention({ ...base, runtimes: [runtime("b", [source("system", SVC)])] })).toEqual([]);
  });
});

describe("unusedConnections", () => {
  /** The `/connections` view of a connection: only the fields unusedConnections reads matter. */
  const view = (name: string, extra: Partial<ConnectionView>): ConnectionView =>
    ({ id: name, name, type: "ibmi", scope: "personal", owner: "devuser", agent: null, used_by: [], ...extra }) as ConnectionView;

  it("lists the owner's connections no agent uses, leaving out agent-owned and others' ones", () => {
    const list = [
      view("a@acmedev", { used_by: ["x"] }),
      view("b@acmedev", {}),
      view("sales.shop", { agent: "sales" }),
      view("c@acmedev", { owner: "admin" }),
    ];
    expect(unusedConnections(list, "devuser")).toEqual(["b@acmedev"]);
  });
});
