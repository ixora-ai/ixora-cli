import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The knowledge base commands drive /knowledge-bases through client.request:
//   * `bases` lists built-in and created ones with EMBEDDER, CREATED BY and
//     DOCUMENTS, and their JSON
//   * `create`, `update`, `set-embedder` and `remove` send the right bodies
//   * `get <id>` shows a knowledge base, and falls back to content on a 404
//   * `set-embedder` and `remove` confirm in a terminal, naming the documents
//     and the agents; `--yes` skips it; off a terminal they need `--yes`
//   * `--knowledge-id <slug>` on the content commands becomes agno's id

const requestFn = vi.fn();
const getFn = vi.fn();
const listFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
    knowledge = { get: getFn, list: listFn };
  }
  // The real SDK's signature: (status, message, requestId, headers, {errorId}).
  class APIError extends Error {
    status: number;
    errorId?: string;
    constructor(
      status: number,
      message = "",
      _requestId?: string,
      _headers?: Record<string, string>,
      options?: { errorId?: string },
    ) {
      super(message);
      this.status = status;
      this.errorId = options?.errorId;
    }
  }
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError,
    NotFoundError: StubError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    ConflictError: StubError,
    InternalServerError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

vi.mock("@inquirer/prompts", () => ({
  checkbox: vi.fn(),
  confirm: confirmFn,
  password: vi.fn(),
  input: vi.fn(),
  select: vi.fn(),
}));

const { APIError } = await import("@worksofadam/agentos-sdk");
const { createProgram } = await import("../../src/cli.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const AGNO_ID = "63e9cf5f-7722-1926-1944-df321b87893d";

const SALES = {
  id: "sales-docs",
  name: "Sales Docs",
  description: "Product sheets",
  embedder: "ollama:nomic-embed-text",
  dimensions: 768,
  table_name: "kb_0123456789ab",
  builtin: false,
  knowledge_id: AGNO_ID,
  created_by: "devuser",
  created_at: "2026-12-02T10:00:00Z",
  updated_at: "2026-12-02T10:00:00Z",
  available: true,
  documents: 3,
  agents: ["sales-helper"],
};
const USER_KB = {
  ...SALES,
  id: "user-knowledge",
  name: "User Knowledge",
  description: "",
  table_name: "user_knowledge",
  builtin: true,
  knowledge_id: "90d16932-cf61-2b9b-cc41-447661071e4c",
  created_by: null,
  created_at: null,
  updated_at: null,
  documents: 0,
  agents: [],
};

describe("knowledge bases", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let ttyDesc: PropertyDescriptor | undefined;
  let errTtyDesc: PropertyDescriptor | undefined;

  const stdout = () => outSpy.mock.calls.map((c) => String(c[0])).join("");
  const stderr = () => errSpy.mock.calls.map((c) => String(c[0])).join("").replace(/\x1b\[[0-9;]*m/g, "");

  async function run(...args: string[]): Promise<void> {
    try {
      await createProgram().parseAsync(["node", "ixora", "knowledge", ...args, ...BASE]);
    } catch (err) {
      if (!(err instanceof Error && err.message === "__exit__")) throw err;
    }
  }

  function setTTY(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
    Object.defineProperty(process.stderr, "isTTY", { value, configurable: true });
    if (value) process.env.IXORA_NO_IDENTITY = "1";
  }

  /** Answer requests by method and path, from `routes` keyed `METHOD /path`. */
  function serve(routes: Record<string, unknown>): void {
    requestFn.mockImplementation(async (method: string, path: string) => {
      const key = `${method} ${path}`;
      if (!(key in routes)) throw new Error(`unrouted ${key}`);
      const answer = routes[key];
      if (answer instanceof Error) throw answer;
      return answer;
    });
  }

  const sent = (method: string) =>
    requestFn.mock.calls.filter((c) => c[0] === method).map((c) => [c[1], c[2]?.body]);

  beforeEach(() => {
    vi.clearAllMocks();
    requestFn.mockReset();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    errTtyDesc = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    setTTY(false);
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (errTtyDesc) Object.defineProperty(process.stderr, "isTTY", errTtyDesc);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
    delete process.env.IXORA_NO_IDENTITY;
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  describe("bases", () => {
    it("lists every knowledge base with its embedder, creator and documents", async () => {
      serve({ "GET /knowledge-bases": [USER_KB, SALES, { ...SALES, id: "old", available: false }] });

      await run("bases", "-o", "table");

      const out = stdout();
      expect(out).toMatch(/EMBEDDER/);
      expect(out).toMatch(/CREATED BY/);
      expect(out).toMatch(/DOCUMENTS/);
      expect(out).toMatch(/user-knowledge.*\(built-in\)/);
      expect(out).toMatch(/sales-docs.*ollama:nomic-embed-text.*devuser/);
      expect(out).toMatch(/old.*\(unavailable\)/);
    });

    it("-o json emits the raw knowledge bases in the list envelope", async () => {
      serve({ "GET /knowledge-bases": [USER_KB, SALES] });

      await run("bases", "-o", "json");

      expect(stdout()).not.toMatch(/\x1b\[/);
      expect(JSON.parse(stdout())).toEqual({ data: [USER_KB, SALES] });
    });

    it("--json <fields> projects them", async () => {
      serve({ "GET /knowledge-bases": [USER_KB, SALES] });

      await run("bases", "--json", "id,embedder");

      expect(JSON.parse(stdout())).toEqual([
        { id: "user-knowledge", embedder: "ollama:nomic-embed-text" },
        { id: "sales-docs", embedder: "ollama:nomic-embed-text" },
      ]);
    });
  });

  describe("create", () => {
    it("sends the name, embedder and description, and prints the new knowledge base", async () => {
      serve({ "POST /knowledge-bases": { ...SALES, agents: [] } });

      await run("create", "Sales Docs", "--embedder", "gpu-box:nomic-embed-text", "--description", "Sheets", "-o", "json");

      expect(sent("POST")).toEqual([
        ["/knowledge-bases", { name: "Sales Docs", embedder: "gpu-box:nomic-embed-text", description: "Sheets" }],
      ]);
      expect(JSON.parse(stdout()).id).toBe("sales-docs");
    });

    it("sends only the name when no option is given, and hints at the upload", async () => {
      serve({ "POST /knowledge-bases": { ...SALES, agents: [] } });

      await run("create", "Sales Docs", "-o", "table");

      expect(sent("POST")).toEqual([["/knowledge-bases", { name: "Sales Docs" }]]);
      expect(stderr()).toMatch(/ixora knowledge upload <file> --knowledge-id sales-docs/);
    });
  });

  describe("get", () => {
    it("shows a knowledge base by id: embedder, documents and agents", async () => {
      serve({ "GET /knowledge-bases/sales-docs": SALES });

      await run("get", "sales-docs", "-o", "table");

      expect(getFn).not.toHaveBeenCalled();
      expect(stdout()).toMatch(/ollama:nomic-embed-text/);
      expect(stdout()).toMatch(/sales-helper/);
    });

    it("falls back to content when no knowledge base has that id", async () => {
      serve({ "GET /knowledge-bases/abc123": new APIError(404, "not found") });
      getFn.mockResolvedValueOnce({ id: "abc123", name: "sheet.pdf", status: "completed" });

      await run("get", "abc123", "-o", "json");

      expect(getFn).toHaveBeenCalledWith("abc123", { dbId: undefined, knowledgeId: undefined });
      expect(JSON.parse(stdout()).name).toBe("sheet.pdf");
    });

    it("treats the id as content when --knowledge-id is given, and resolves that to agno's id", async () => {
      serve({ "GET /knowledge-bases/sales-docs": SALES });
      getFn.mockResolvedValueOnce({ id: "abc123", name: "sheet.pdf" });

      await run("get", "abc123", "--knowledge-id", "sales-docs", "-o", "json");

      expect(sent("GET")).toEqual([["/knowledge-bases/sales-docs", undefined]]);
      expect(getFn).toHaveBeenCalledWith("abc123", { dbId: undefined, knowledgeId: AGNO_ID });
    });
  });

  it("list --knowledge-id <slug> asks agno for agno's id", async () => {
    serve({ "GET /knowledge-bases/sales-docs": SALES });
    listFn.mockResolvedValueOnce({ data: [], meta: {} });

    await run("list", "--knowledge-id", "sales-docs", "-o", "json");

    expect(listFn).toHaveBeenCalledWith(expect.objectContaining({ knowledgeId: AGNO_ID }));
  });

  it("an agno id needs no lookup", async () => {
    listFn.mockResolvedValueOnce({ data: [], meta: {} });

    await run("list", "--knowledge-id", AGNO_ID, "-o", "json");

    expect(requestFn).not.toHaveBeenCalled();
    expect(listFn).toHaveBeenCalledWith(expect.objectContaining({ knowledgeId: AGNO_ID }));
  });

  describe("update", () => {
    it("sends the new name and description", async () => {
      serve({ "PATCH /knowledge-bases/sales-docs": { ...SALES, name: "Sales" } });

      await run("update", "sales-docs", "--name", "Sales", "--description", "Price lists", "-o", "json");

      expect(sent("PATCH")).toEqual([["/knowledge-bases/sales-docs", { name: "Sales", description: "Price lists" }]]);
      expect(JSON.parse(stdout()).name).toBe("Sales");
    });

    it("refuses with nothing to change", async () => {
      await run("update", "sales-docs");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/Nothing to update. Pass --name or --description./);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("set-embedder", () => {
    const routes = {
      "GET /knowledge-bases/sales-docs": SALES,
      "POST /knowledge-bases/sales-docs/embedder": { ...SALES, embedder: "gpu-box:nomic-embed-text", reembedded: 7 },
    };

    it("confirms in a terminal, naming the documents and the agents", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(true);
      serve(routes);

      await run("set-embedder", "sales-docs", "gpu-box:nomic-embed-text", "-o", "table");

      const message = String(confirmFn.mock.calls[0]?.[0]?.message);
      expect(message).toMatch(/3 documents/);
      expect(message).toMatch(/replacing ollama:nomic-embed-text/);
      expect(message).toMatch(/sales-helper/);
      expect(sent("POST")).toEqual([
        ["/knowledge-bases/sales-docs/embedder", { embedder: "gpu-box:nomic-embed-text" }],
      ]);
      expect(stderr()).toMatch(/Re-embedded 7 chunks of sales-docs with gpu-box:nomic-embed-text/);
    });

    it("sends nothing when the confirmation is declined", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(false);
      serve(routes);

      await run("set-embedder", "sales-docs", "gpu-box:nomic-embed-text", "-o", "table");

      expect(sent("POST")).toEqual([]);
      expect(stderr()).toBe("Nothing changed.\n");
    });

    it("--yes skips the confirmation and prints the result as JSON", async () => {
      serve(routes);

      await run("set-embedder", "sales-docs", "gpu-box:nomic-embed-text", "--yes", "-o", "json");

      expect(confirmFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toMatchObject({ embedder: "gpu-box:nomic-embed-text", reembedded: 7 });
    });

    it("off a terminal needs --yes, and sends nothing without it", async () => {
      serve(routes);

      await run("set-embedder", "sales-docs", "gpu-box:nomic-embed-text");

      expect(sent("POST")).toEqual([]);
      expect(stderr()).toMatch(/No terminal to confirm in. Pass --yes to re-embed without a prompt./);
      expect(process.exitCode).toBe(1);
    });

    it("needs the embedder", async () => {
      await run("set-embedder", "sales-docs");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/provider:model/);
      expect(process.exitCode).toBe(1);
    });
  });

  describe("remove", () => {
    const routes = {
      "GET /knowledge-bases/sales-docs": SALES,
      "DELETE /knowledge-bases/sales-docs": { id: "sales-docs", removed: true, agents: ["sales-helper"] },
    };

    it("confirms in a terminal, then warns about the agents that use it", async () => {
      setTTY(true);
      confirmFn.mockResolvedValueOnce(true);
      serve(routes);

      await run("remove", "sales-docs", "-o", "table");

      const message = String(confirmFn.mock.calls[0]?.[0]?.message);
      expect(message).toMatch(/3 documents/);
      expect(message).toMatch(/cannot be undone/);
      expect(message).toMatch(/sales-helper/);
      expect(sent("DELETE")).toEqual([["/knowledge-bases/sales-docs", undefined]]);
      expect(stderr()).toMatch(/Removed knowledge base sales-docs/);
      expect(stderr()).toMatch(/These agents name it and find it missing on their next run: sales-helper/);
    });

    it("--yes skips the confirmation and prints the result as JSON", async () => {
      serve(routes);

      await run("remove", "sales-docs", "--yes", "-o", "json");

      expect(confirmFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toEqual({ id: "sales-docs", removed: true, agents: ["sales-helper"] });
    });

    it("off a terminal needs --yes, and sends nothing without it", async () => {
      serve(routes);

      await run("remove", "sales-docs");

      expect(sent("DELETE")).toEqual([]);
      expect(stderr()).toMatch(/No terminal to confirm in. Pass --yes to remove without a prompt./);
      expect(process.exitCode).toBe(1);
    });

    it("off a terminal with no id names the list command", async () => {
      await run("remove", "--yes");

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toMatch(/ixora knowledge bases/);
      expect(process.exitCode).toBe(1);
    });
  });
});
