import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Two connections the mocked SDK returns from list().
const CONNS = [
  {
    id: "11111111-1111-1111-1111-111111111111",
    name: "prod",
    host: "prod.box",
    port: 8076,
    ibmi_user: "QPROD",
    is_default: true,
    is_active: true,
  },
  {
    id: "22222222-2222-2222-2222-222222222222",
    name: "dev",
    host: "dev.box",
    port: 8076,
    ibmi_user: "QDEV",
    is_default: false,
    is_active: true,
  },
];

// Hoisted so the vi.mock factory (hoisted to the top) can reference stable fns
// and capture the AgentOSClient constructor options (to assert on headers).
const m = vi.hoisted(() => ({
  ctorOpts: [] as Array<Record<string, unknown>>,
  list: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  del: vi.fn(),
  setDefault: vi.fn(),
  test: vi.fn(),
}));

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    auth = {
      connections: {
        list: m.list,
        create: m.create,
        get: m.get,
        update: m.update,
        delete: m.del,
        setDefault: m.setDefault,
        test: m.test,
      },
    };
    constructor(opts: Record<string, unknown>) {
      m.ctorOpts.push(opts);
    }
  }
  class APIError extends Error {
    status: number;
    constructor(status: number) {
      super("api error");
      this.status = status;
    }
  }
  return { AgentOSClient, APIError };
});

const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import(
  "../../src/lib/agentos-context.js"
);

async function run(...argv: string[]): Promise<void> {
  const program = createProgram();
  // --url short-circuits system resolution so no configured stack is needed.
  await program.parseAsync(["node", "ixora", ...argv, "--url", "http://test"]);
}

describe("ixora connections", () => {
  let stdout: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetClient();
    clearAgentOSContext();
    m.ctorOpts.length = 0;
    for (const fn of [
      m.list,
      m.create,
      m.get,
      m.update,
      m.del,
      m.setDefault,
      m.test,
    ]) {
      fn.mockReset();
    }
    m.list.mockResolvedValue(CONNS);
    process.exitCode = 0;
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    stdout.mockRestore();
    stderr.mockRestore();
    process.exitCode = 0;
  });

  it("list --json id emits the projected flat array", async () => {
    await run("connections", "list", "--json", "id");
    const out = stdout.mock.calls.map((c) => String(c[0])).join("");
    expect(out).toBe(
      `${JSON.stringify([{ id: CONNS[0].id }, { id: CONNS[1].id }], null, 2)}\n`,
    );
  });

  it("add creates with parsed args (default port + isDefault)", async () => {
    m.create.mockResolvedValue({ id: "new", name: "stage" });
    await run(
      "connections",
      "add",
      "stage",
      "--host",
      "stage.box",
      "--user",
      "QSTAGE",
      "--password",
      "pw",
      "--default",
    );
    expect(m.create).toHaveBeenCalledWith({
      name: "stage",
      host: "stage.box",
      port: 8076,
      user: "QSTAGE",
      password: "pw",
      isDefault: true,
    });
  });

  it("add without --host errors and exits 1", async () => {
    await run("connections", "add", "stage", "--user", "u", "--password", "p");
    expect(m.create).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("show resolves a name to its id", async () => {
    m.get.mockResolvedValue(CONNS[1]);
    await run("connections", "show", "dev");
    expect(m.get).toHaveBeenCalledWith(CONNS[1].id);
  });

  it("show with an unknown name errors and exits 1", async () => {
    await run("connections", "show", "nope");
    expect(m.get).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("update with no fields errors and exits 1", async () => {
    await run("connections", "update", CONNS[0].id);
    expect(m.update).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("test success leaves exit code 0", async () => {
    m.test.mockResolvedValue({ success: true, message: "ok" });
    await run("connections", "test", CONNS[0].id);
    expect(m.test).toHaveBeenCalledWith(CONNS[0].id);
    expect(process.exitCode).toBe(0);
  });

  it("test failure sets a non-zero exit code (semantic)", async () => {
    m.test.mockResolvedValue({ success: false, message: "bad creds" });
    await run("connections", "test", CONNS[0].id);
    expect(process.exitCode).toBe(1);
  });

  it("--connection sets the X-System-Connection header on the client", async () => {
    await run("connections", "list", "--connection", "prod");
    const opts = m.ctorOpts.at(-1);
    expect(opts?.headers).toEqual({ "X-System-Connection": "prod" });
  });

  it("no --connection => no header is sent", async () => {
    await run("connections", "list");
    const opts = m.ctorOpts.at(-1);
    expect(opts?.headers).toBeUndefined();
  });
});
