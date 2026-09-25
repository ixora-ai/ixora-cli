import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ixora toolkits` drives the instance's /toolkits routes through
// client.request. Asserts:
//   * add/update: the request body, header values from a masked prompt or
//     `--header-stdin` (never argv, never printed), the no-terminal refusal,
//     dry runs that name headers without values, and the refusals printed bare
//   * the MCP server URL and call timeout do not collide with the root
//     `--url` / `--timeout` (the instance endpoint and request timeout)
//   * scopes: `--scope` in the add body; `--scope`, `--owner`, `--all` as query
//     parameters; SCOPE and OWNER columns
//   * list/get/test: table rows and JSON as served
//   * remove: {removed, failed}, the in-use detail, exit 1 on any failure; in
//     table output the confirmation and success line name the scope (and a
//     personal toolkit's owner) when another toolkit shares the name
//   * missing arguments, in a terminal with table output: add types the name
//     and URL; update, test and remove choose the toolkit (update and remove
//     from the ones the caller can change; remove confirms); update with no
//     flags either then chooses the change (URL, tool filters, headers).
//     Otherwise the argument is required, before any request.

const requestFn = vi.fn();
const passwordFn = vi.fn();
const selectFn = vi.fn();
const inputFn = vi.fn();
const confirmFn = vi.fn();

vi.mock("@inquirer/prompts", async () => {
  const actual =
    await vi.importActual<typeof import("@inquirer/prompts")>("@inquirer/prompts");
  return { ...actual, password: passwordFn, select: selectFn, input: inputFn, confirm: confirmFn };
});

vi.mock("@worksofadam/agentos-sdk", () => {
  class AgentOSClient {
    request = requestFn;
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
  class NotFoundError extends APIError {
    constructor(message = "", _r?: string, _h?: Record<string, string>, options?: { errorId?: string }) {
      super(404, message, undefined, undefined, options);
    }
  }
  class StubError extends Error {}
  return {
    AgentOSClient,
    APIError,
    NotFoundError,
    AuthenticationError: StubError,
    BadRequestError: StubError,
    ConflictError: StubError,
    InternalServerError: StubError,
    RateLimitError: StubError,
    RemoteServerUnavailableError: StubError,
    UnprocessableEntityError: StubError,
  };
});

const { APIError, NotFoundError } = await import("@worksofadam/agentos-sdk");
/** A server refusal: `{"detail": message, "error_id": errorId}`. */
const refusal = (status: number, message: string, errorId: string) =>
  new APIError(status, message, undefined, undefined, { errorId });
const { createProgram } = await import("../../src/cli.js");
const { parseHeaderLines } = await import("../../src/agentos/toolkits.js");
const { resetClient } = await import("../../src/lib/agentos-client.js");
const { clearAgentOSContext } = await import("../../src/lib/agentos-context.js");

const BASE = ["--url", "http://test"];
const SECRET = "ghp_notarealtokenbutlongenoughtolookreal0001";

const WEB = {
  id: null,
  name: "web",
  scope: "builtin",
  owner: null,
  added_by: null,
  url: "https://search.parallel.ai/mcp",
  host: "search.parallel.ai",
  transport: "streamable-http",
  include_tools: null,
  exclude_tools: [],
  confirm: [],
  tool_name_prefix: null,
  timeout_seconds: null,
  header_names: [],
  created_at: null,
  updated_at: null,
};
const GITHUB = {
  id: "5f0b8a52-6a3e-4a0c-9d5e-2f1c0d9e8a71",
  name: "github",
  scope: "personal",
  owner: "alice",
  added_by: null,
  url: "https://api.githubcopilot.com/mcp/",
  host: "api.githubcopilot.com",
  transport: "streamable-http",
  include_tools: ["search_issues", "create_issue"],
  exclude_tools: [],
  confirm: ["create_issue"],
  tool_name_prefix: "github",
  timeout_seconds: 30,
  header_names: ["Authorization", "X-Team"],
  created_at: "2026-09-24T10:22:05Z",
  updated_at: "2026-09-24T10:22:05Z",
};
const JIRA = {
  ...GITHUB,
  id: "0c8e7d1a-2b3c-4d5e-8f90-1a2b3c4d5e6f",
  name: "jira",
  scope: "instance",
  owner: null,
  added_by: "admin",
  url: "https://jira.acmedev.example/mcp",
  host: "jira.acmedev.example",
  include_tools: null,
  confirm: [],
  tool_name_prefix: "jira",
  header_names: ["Authorization"],
};

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const realStdin = process.stdin;

/** Replace stdin with a pipe carrying `text` (not a TTY). */
function pipeStdin(text: string): void {
  Object.defineProperty(process, "stdin", { value: Readable.from([text]), configurable: true });
}

/** A terminal on stdin and on stderr, where prompts draw; no identity line on exit. */
function setStdinTTY(isTTY: boolean): void {
  for (const stream of [process.stdin, process.stderr]) {
    Object.defineProperty(stream, "isTTY", { value: isTTY ? true : undefined, configurable: true });
  }
  if (isTTY) process.env.IXORA_NO_IDENTITY = "1";
  else delete process.env.IXORA_NO_IDENTITY;
}

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  try {
    await program.parseAsync(["node", "ixora", "toolkits", ...args, ...BASE]);
  } catch (err) {
    // handleError() and Commander's parse errors end in process.exit(),
    // which the spy turns into a throw.
    if (!(err instanceof Error && err.message === "__exit__")) throw err;
  }
}

describe("parseHeaderLines", () => {
  it("reads Name: value lines, skipping blanks, CRLF, and spaces around the value", () => {
    expect(parseHeaderLines(`Authorization: Bearer ${SECRET}\r\n\nX-Team:acme \n`)).toEqual({
      Authorization: `Bearer ${SECRET}`,
      "X-Team": "acme",
    });
  });

  it("keeps colons inside the value", () => {
    expect(parseHeaderLines("X-Url: https://a.example:8443/x")).toEqual({
      "X-Url": "https://a.example:8443/x",
    });
  });

  it("names the bad line by number and never echoes it", () => {
    expect(() => parseHeaderLines(`Authorization: x\n${SECRET}`)).toThrow(
      "--header-stdin line 2: expected 'Name: value'.",
    );
    expect(() => parseHeaderLines(`Bad Name: ${SECRET}`)).toThrow(/line 1/);
    expect(() => parseHeaderLines("Authorization:  ")).toThrow(/line 1/);
    expect(() => parseHeaderLines(SECRET)).toThrow(/^--header-stdin line 1: expected 'Name: value'\.$/);
  });

  it("refuses a header given twice (case-insensitive) and empty input", () => {
    expect(() => parseHeaderLines("X-Team: a\nx-team: b")).toThrow("header x-team is given twice");
    expect(() => parseHeaderLines("\n\n")).toThrow("no 'Name: value' lines");
  });
});

describe("toolkits commands", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  const stdout = () => strip(outSpy.mock.calls.map((c) => String(c[0])).join(""));
  const stderr = () => strip(errSpy.mock.calls.map((c) => String(c[0])).join(""));
  const bodyOf = (call: number) => (requestFn.mock.calls[call]?.[2] as { body: unknown }).body;
  /** No header value may reach the terminal. */
  const expectNoSecretPrinted = () => {
    expect(stdout()).not.toContain(SECRET);
    expect(stderr()).not.toContain(SECRET);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetClient();
    clearAgentOSContext();
    process.exitCode = 0;
    outSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, "stdin", { value: realStdin, configurable: true });
    setStdinTTY(false);
    process.exitCode = 0;
  });

  it("mounts toolkits in the Management help group", () => {
    const cmd = createProgram().commands.find((c) => c.name() === "toolkits");
    expect(cmd?.helpGroup()).toBe("Management:");
  });

  describe("add", () => {
    it("prompts each header value masked and POSTs the definition; the root --url still picks the instance", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce(`Bearer ${SECRET}`).mockResolvedValueOnce("acme");
      requestFn.mockResolvedValueOnce(GITHUB);

      await run([
        "add",
        "github",
        "https://api.githubcopilot.com/mcp/",
        "--include",
        "search_issues",
        "--include",
        "create_issue",
        "--confirm",
        "create_issue",
        "--call-timeout",
        "45",
        "--header",
        "Authorization",
        "--header",
        "X-Team",
        "-o",
        "table",
      ]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(requestFn).toHaveBeenCalledWith("POST", "/toolkits", expect.anything());
      expect(bodyOf(0)).toEqual({
        name: "github",
        url: "https://api.githubcopilot.com/mcp/",
        include_tools: ["search_issues", "create_issue"],
        confirm: ["create_issue"],
        timeout_seconds: 45,
        headers: { Authorization: `Bearer ${SECRET}`, "X-Team": "acme" },
      });
      // Prompts render on stderr so a piped stdout stays parseable.
      expect(passwordFn).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          message: "Value for header Authorization on toolkit github:",
          mask: "*",
        }),
        { output: process.stderr },
      );
      expect(stdout()).toBe("Added toolkit github (personal) on test\nTest it: ixora toolkits test github\n");
      expectNoSecretPrinted();
      expect(process.exitCode).toBe(0);
    });

    it("sends --transport, --exclude, an empty --prefix, and --scope", async () => {
      requestFn.mockResolvedValueOnce(JIRA);

      await run([
        "add",
        "jira",
        "https://jira.acmedev.example/mcp",
        "--transport",
        "sse",
        "--exclude",
        "delete_project",
        "--prefix",
        "",
        "--scope",
        "instance",
      ]);

      expect(bodyOf(0)).toEqual({
        name: "jira",
        url: "https://jira.acmedev.example/mcp",
        transport: "sse",
        exclude_tools: ["delete_project"],
        tool_name_prefix: "",
        scope: "instance",
      });
      // Piped stdout: the toolkit as served.
      expect(JSON.parse(stdout())).toEqual(JIRA);
    });

    it("names an instance toolkit's scope, and tests it with --scope instance", async () => {
      requestFn.mockResolvedValueOnce(JIRA);

      await run(["add", "jira", "https://jira.acmedev.example/mcp", "--scope", "instance", "-o", "table"]);

      expect(stdout()).toBe(
        "Added toolkit jira (instance) on test\nTest it: ixora toolkits test jira --scope instance\n",
      );
    });

    it("refuses --scope builtin before any request", async () => {
      await run(["add", "web2", "https://x.example/mcp", "--scope", "builtin"]);
      expect(stderr()).toContain("Allowed choices are personal, instance.");
      expect(requestFn).not.toHaveBeenCalled();
    });

    it("prints the admin-only and member-toolkits refusals bare", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(403, "Only an admin may add an instance toolkit.", "admin_required"),
      );
      await run(["add", "jira", "https://jira.acmedev.example/mcp", "--scope", "instance"]);
      expect(stderr()).toBe("Error: Only an admin may add an instance toolkit.\n");

      errSpy.mockClear();
      requestFn.mockRejectedValueOnce(
        refusal(403, "Members may not add toolkits on this instance.", "member_toolkits_disabled"),
      );
      await run(["add", "github", "https://api.githubcopilot.com/mcp/"]);
      expect(stderr()).toBe("Error: Members may not add toolkits on this instance.\n");
      expect(process.exitCode).toBe(1);
    });

    it("reads header values from --header-stdin", async () => {
      pipeStdin(`Authorization: Bearer ${SECRET}\nX-Team: acme\n`);
      requestFn.mockResolvedValueOnce(GITHUB);

      await run(["add", "github", "https://api.githubcopilot.com/mcp/", "--header-stdin"]);

      expect(passwordFn).not.toHaveBeenCalled();
      expect((bodyOf(0) as { headers: unknown }).headers).toEqual({
        Authorization: `Bearer ${SECRET}`,
        "X-Team": "acme",
      });
      expect(JSON.parse(stdout())).toEqual(GITHUB);
      expect(stdout()).not.toContain(SECRET);
    });

    it("without a terminal, --header points to --header-stdin and sends nothing", async () => {
      await run(["add", "github", "https://api.githubcopilot.com/mcp/", "--header", "Authorization"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(passwordFn).not.toHaveBeenCalled();
      expect(stderr()).toContain(
        "Error: No terminal to prompt for header values. Pipe them as 'Name: value' lines with --header-stdin.",
      );
      expect(process.exitCode).toBe(1);
    });

    it("refuses --header together with --header-stdin", async () => {
      pipeStdin("X-Team: acme\n");
      await run([
        "add",
        "github",
        "https://api.githubcopilot.com/mcp/",
        "--header",
        "Authorization",
        "--header-stdin",
      ]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass --header or --header-stdin, not both.");
      expect(process.exitCode).toBe(1);
    });

    it("refuses a header name that is not an HTTP token, and a timeout out of range", async () => {
      // curl's `-H 'Name: value'` form: refused without echoing the value.
      await run(["add", "github", "https://x.example/mcp", "--header", `Authorization: Bearer ${SECRET}`]);
      expect(stderr()).toContain("--header takes an HTTP header name");
      expectNoSecretPrinted();

      errSpy.mockClear();
      await run(["update", "github", "--remove-header", "Bad Name"]);
      expect(stderr()).toContain("--remove-header takes an HTTP header name");

      errSpy.mockClear();
      await run(["add", "github", "https://x.example/mcp", "--header", "X-Team", "--header", "x-team"]);
      expect(stderr()).toContain("Header x-team is named twice.");

      errSpy.mockClear();
      await run(["add", "github", "https://x.example/mcp", "--call-timeout", "301"]);
      expect(stderr()).toContain("Must be 1-300 seconds.");
      expect(requestFn).not.toHaveBeenCalled();
    });

    it("--dry-run shows the request with header names only, without prompting or sending", async () => {
      pipeStdin(`Authorization: Bearer ${SECRET}\n`);

      await run([
        "add",
        "github",
        "https://api.githubcopilot.com/mcp/",
        "--header-stdin",
        "--dry-run",
      ]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toEqual({
        dry_run: true,
        action: "toolkits.add",
        target: "github",
        payload: {
          name: "github",
          url: "https://api.githubcopilot.com/mcp/",
          headers: ["Authorization"],
        },
      });
      expectNoSecretPrinted();
    });

    it("prints a refused URL bare and exits 1", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(400, "10.0.0.5 resolves to a private address", "toolkit_url_refused"),
      );

      await run(["add", "internal", "https://10.0.0.5/mcp"]);

      expect(stderr()).toBe("Error: 10.0.0.5 resolves to a private address\n");
      expect(process.exitCode).toBe(1);
    });

    it("prints a taken name as the server words it", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(409, "Toolkit 'github' (personal: alice) already exists.", "toolkit_name_taken"),
      );

      await run(["add", "github", "https://api.githubcopilot.com/mcp/"]);

      expect(stderr()).toBe("Error: Toolkit 'github' (personal: alice) already exists.\n");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("list", () => {
    it("shows each toolkit's scope, its owner when personal, and its header names", async () => {
      requestFn.mockResolvedValueOnce([WEB, JIRA, GITHUB]);

      await run(["list", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/toolkits");
      const lines = stdout().split("\n").map((l) => l.trim());
      expect(lines[0]).toMatch(/^NAME\s+SCOPE\s+OWNER\s+URL\s+TRANSPORT\s+HEADERS$/);
      const row = (name: string) => lines.find((l) => l.startsWith(`${name} `)) ?? "";
      expect(row("web")).toMatch(
        /^web\s+builtin\s+https:\/\/search\.parallel\.ai\/mcp\s+streamable-http\s+-$/,
      );
      expect(row("jira")).toMatch(
        /^jira\s+instance\s+https:\/\/jira\.acmedev\.example\/mcp\s+streamable-http\s+Authorization$/,
      );
      expect(row("github")).toMatch(
        /^github\s+personal\s+alice\s+https:\/\/api\.githubcopilot\.com\/mcp\/\s+streamable-http\s+Authorization, X-Team$/,
      );
    });

    it("passes --scope and --all as query parameters", async () => {
      requestFn.mockResolvedValue([]);

      await run(["list", "--scope", "instance"]);
      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/toolkits?scope=instance");

      await run(["list", "--all"]);
      expect(requestFn).toHaveBeenNthCalledWith(2, "GET", "/toolkits?all=true");
    });

    it("emits the toolkits as served in JSON", async () => {
      requestFn.mockResolvedValueOnce([WEB, JIRA, GITHUB]);

      await run(["list"]);

      expect(JSON.parse(stdout())).toEqual({ data: [WEB, JIRA, GITHUB] });
    });
  });

  describe("get", () => {
    it("shows the definition, filters, header names and the agents that use it", async () => {
      requestFn.mockResolvedValueOnce({ ...GITHUB, agents: ["order-holds", "triage"] });

      await run(["get", "github", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("GET", "/toolkits/github");
      expect(stdout().split("\n")).toEqual([
        "Name:       github",
        "Scope:      personal",
        "Owner:      alice",
        "URL:        https://api.githubcopilot.com/mcp/",
        "Transport:  streamable-http",
        "Include:    search_issues, create_issue",
        "Exclude:    (none)",
        "Confirm:    create_issue",
        "Prefix:     github",
        "Timeout:    30s",
        "Headers:    Authorization, X-Team",
        "Agents:     order-holds, triage",
        "",
      ]);
    });

    it("shows who added an instance toolkit, and no owner", async () => {
      requestFn.mockResolvedValueOnce({ ...JIRA, agents: [] });

      await run(["get", "jira", "-o", "table"]);

      const lines = stdout().split("\n");
      expect(lines.slice(0, 4)).toEqual([
        "Name:       jira",
        "Scope:      instance",
        "Added by:   admin",
        "URL:        https://jira.acmedev.example/mcp",
      ]);
      expect(stdout()).not.toContain("Owner:");
    });

    it("shows (all) for no include list, and web's builtin scope", async () => {
      requestFn.mockResolvedValueOnce({ ...WEB, agents: [] });

      await run(["get", "web", "-o", "table"]);

      expect(stdout()).toContain("Scope:      builtin");
      expect(stdout()).not.toContain("Owner:");
      expect(stdout()).toContain("Include:    (all)");
      expect(stdout()).toContain("Prefix:     (none)");
      expect(stdout()).toContain("Timeout:    -");
      expect(stdout()).toContain("Agents:     (none)");
    });

    it("emits the toolkit as served in JSON", async () => {
      const served = { ...GITHUB, agents: ["order-holds"] };
      requestFn.mockResolvedValueOnce(served);

      await run(["get", "github"]);

      expect(JSON.parse(stdout())).toEqual(served);
    });

    it("passes --scope, and --owner as scope=personal&owner", async () => {
      requestFn.mockResolvedValue(GITHUB);

      await run(["get", "github", "--scope", "instance"]);
      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/toolkits/github?scope=instance");

      await run(["get", "github", "--owner", "bob"]);
      expect(requestFn).toHaveBeenNthCalledWith(2, "GET", "/toolkits/github?scope=personal&owner=bob");

      await run(["get", "github", "--owner", "bob", "--scope", "personal"]);
      expect(requestFn).toHaveBeenNthCalledWith(3, "GET", "/toolkits/github?scope=personal&owner=bob");
    });

    it("refuses --owner with another scope before any request", async () => {
      await run(["get", "github", "--owner", "bob", "--scope", "instance"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: --owner names a personal item; drop --scope instance.");
      expect(process.exitCode).toBe(1);
    });

    it("names the missing toolkit and the list command", async () => {
      requestFn.mockRejectedValueOnce(
        new NotFoundError("No toolkit 'ghost'", undefined, undefined, { errorId: "toolkit_not_found" }),
      );

      await run(["get", "ghost"]);

      expect(stderr()).toContain(
        "Error: Toolkit 'ghost' not found. Run `ixora toolkits list` to see available IDs.",
      );
      expect(process.exitCode).toBe(1);
    });
  });

  describe("update", () => {
    it("with no flags says there is nothing to update", async () => {
      await run(["update", "github"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: Nothing to update.");
      expect(process.exitCode).toBe(1);
    });

    it("PATCHes only the fields given: --all-tools clears include, --remove-header", async () => {
      requestFn.mockResolvedValueOnce(GITHUB);

      await run([
        "update",
        "github",
        "--all-tools",
        "--remove-header",
        "X-Team",
        "--exclude",
        "delete_repo",
        "-o",
        "table",
      ]);

      expect(requestFn).toHaveBeenCalledWith("PATCH", "/toolkits/github", expect.anything());
      expect(bodyOf(0)).toEqual({
        include_tools: null,
        exclude_tools: ["delete_repo"],
        remove_headers: ["X-Team"],
      });
      expect(stderr()).toContain("Success: Updated toolkit github on test");
    });

    it("addresses the toolkit with --scope or --owner", async () => {
      requestFn.mockResolvedValue(JIRA);

      await run(["update", "jira", "--scope", "instance", "--prefix", "jr"]);
      expect(requestFn).toHaveBeenNthCalledWith(1, "PATCH", "/toolkits/jira?scope=instance", expect.anything());
      expect(bodyOf(0)).toEqual({ tool_name_prefix: "jr" });

      await run(["update", "github", "--owner", "bob", "--dry-run", "--transport", "sse"]);
      expect(requestFn).toHaveBeenNthCalledWith(2, "GET", "/toolkits/github?scope=personal&owner=bob");
    });

    it("refuses --include with --all-tools", async () => {
      await run(["update", "github", "--include", "a", "--all-tools"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Pass --include or --all-tools, not both.");
    });

    it("prompts one header value with --header", async () => {
      setStdinTTY(true);
      passwordFn.mockResolvedValueOnce(`Bearer ${SECRET}`);
      requestFn.mockResolvedValueOnce(GITHUB);

      await run(["update", "github", "--header", "Authorization", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(bodyOf(0)).toEqual({ headers: { Authorization: `Bearer ${SECRET}` } });
      expectNoSecretPrinted();
    });

    it("--server-url prompts for every stored header not removed or already given", async () => {
      setStdinTTY(true);
      requestFn.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce(GITHUB);
      passwordFn.mockResolvedValueOnce(`Bearer ${SECRET}`);

      await run([
        "update",
        "github",
        "--server-url",
        "https://mcp.example.com/",
        "--remove-header",
        "x-team",
      ]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "GET", "/toolkits/github");
      expect(passwordFn).toHaveBeenCalledTimes(1);
      expect(passwordFn).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Value for header Authorization on toolkit github:" }),
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenNthCalledWith(2, "PATCH", "/toolkits/github", expect.anything());
      expect(bodyOf(1)).toEqual({
        url: "https://mcp.example.com/",
        remove_headers: ["x-team"],
        headers: { Authorization: `Bearer ${SECRET}` },
      });
    });

    it("--server-url with --header-stdin needs every stored header piped", async () => {
      pipeStdin(`Authorization: Bearer ${SECRET}\n`);
      requestFn.mockResolvedValueOnce(GITHUB);

      await run(["update", "github", "--server-url", "https://mcp.example.com/", "--header-stdin"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain(
        "--server-url changes where the header values are sent: pipe a value for every header (missing: X-Team).",
      );
      expect(process.exitCode).toBe(1);
      expectNoSecretPrinted();
    });

    it("--server-url without a terminal points to --header-stdin", async () => {
      requestFn.mockResolvedValueOnce(GITHUB);

      await run(["update", "github", "--server-url", "https://mcp.example.com/"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toContain("with --header-stdin");
      expect(process.exitCode).toBe(1);
    });

    it("--dry-run checks the toolkit exists and names the headers it would prompt for", async () => {
      requestFn.mockResolvedValueOnce(GITHUB);

      await run(["update", "github", "--server-url", "https://mcp.example.com/", "--dry-run"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(passwordFn).not.toHaveBeenCalled();
      expect(JSON.parse(stdout())).toEqual({
        dry_run: true,
        action: "toolkits.update",
        target: "github",
        payload: { url: "https://mcp.example.com/", headers: ["Authorization", "X-Team"] },
      });
    });

    it("prints the server's headers-required and owner refusals bare", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(400, "Changing the url needs a new value for: Authorization", "toolkit_headers_required"),
      );
      await run(["update", "github", "--transport", "sse"]);
      expect(stderr()).toBe("Error: Changing the url needs a new value for: Authorization\n");

      errSpy.mockClear();
      requestFn.mockRejectedValueOnce(
        refusal(403, "Toolkit 'github' (personal: alice) — only its owner can change it.", "not_toolkit_owner"),
      );
      await run(["update", "github", "--transport", "sse"]);
      expect(stderr()).toBe("Error: Toolkit 'github' (personal: alice) — only its owner can change it.\n");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("remove", () => {
    /** An instance toolkit with the personal GITHUB's name. */
    const GITHUB_INSTANCE = { ...JIRA, id: "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d", name: "github" };

    /** Answer GET by path and every DELETE with nothing. */
    function serve(gets: Record<string, unknown>): void {
      requestFn.mockImplementation(async (method: string, path: string) => {
        if (method === "DELETE") return undefined;
        if (method === "GET" && path in gets) return gets[path];
        throw new Error(`unexpected request ${method} ${path}`);
      });
    }

    it("removes each named toolkit", async () => {
      serve({ "/toolkits": [WEB, GITHUB, JIRA], "/toolkits/github": GITHUB, "/toolkits/jira": JIRA });

      await run(["remove", "github", "jira", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("DELETE", "/toolkits/github");
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/toolkits/jira");
      expect(stderr()).toContain("Removed toolkit github on test");
      expect(stderr()).toContain("Removed toolkit jira on test");
      expect(process.exitCode).toBe(0);
    });

    it("names the scope, and the owner of a personal one, when a personal and an instance toolkit share the name", async () => {
      serve({
        "/toolkits": [WEB, GITHUB, GITHUB_INSTANCE],
        "/toolkits/github": GITHUB,
        "/toolkits/github?scope=instance": GITHUB_INSTANCE,
      });

      await run(["remove", "github", "-o", "table"]);
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/toolkits/github");
      expect(stderr()).toContain("Removed toolkit github (personal: alice) on test");

      errSpy.mockClear();
      await run(["remove", "github", "--scope", "instance", "-o", "table"]);
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/toolkits/github?scope=instance");
      expect(stderr()).toContain("Removed toolkit github (instance) on test");
    });

    it("reads nothing before removing in JSON output", async () => {
      requestFn.mockResolvedValue(undefined);

      await run(["remove", "github", "-o", "json"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/toolkits/github");
      expect(JSON.parse(stdout())).toEqual({ removed: ["github"], failed: [] });
    });

    it("addresses every name with --scope or --owner", async () => {
      requestFn.mockResolvedValue(undefined);

      await run(["remove", "jira", "--scope", "instance"]);
      expect(requestFn).toHaveBeenNthCalledWith(1, "DELETE", "/toolkits/jira?scope=instance");

      await run(["remove", "github", "gitlab", "--owner", "bob"]);
      expect(requestFn).toHaveBeenNthCalledWith(2, "DELETE", "/toolkits/github?scope=personal&owner=bob");
      expect(requestFn).toHaveBeenNthCalledWith(3, "DELETE", "/toolkits/gitlab?scope=personal&owner=bob");
    });

    it("keeps going past failures, prints each reason, and exits 1", async () => {
      requestFn.mockImplementation(async (_method: string, path: string) => {
        if (path === "/toolkits/github") {
          throw refusal(409, "used by the current config of: order-holds, triage", "toolkit_in_use");
        }
        if (path === "/toolkits/ghost") {
          throw new NotFoundError("No toolkit 'ghost'", undefined, undefined, {
            errorId: "toolkit_not_found",
          });
        }
        if (path === "/toolkits/web") throw refusal(409, "web is built in", "toolkit_builtin");
        return undefined;
      });

      await run(["remove", "github", "ghost", "web", "jira"]);

      expect(JSON.parse(stdout())).toEqual({
        removed: ["jira"],
        failed: [
          { name: "github", error: "used by the current config of: order-holds, triage" },
          { name: "ghost", error: expect.stringContaining("Toolkit 'ghost' not found") },
          { name: "web", error: "web is built in" },
        ],
      });
      expect(stderr()).toContain("Error: used by the current config of: order-holds, triage");
      expect(stderr()).toContain("Error: Toolkit 'ghost' not found");
      expect(process.exitCode).toBe(1);
    });
  });

  describe("test", () => {
    const RESULT = {
      name: "github",
      host: "api.githubcopilot.com",
      tools: [
        {
          name: "search_issues",
          agent_name: "github_search_issues",
          description: "Search issues.\nMore detail.",
          confirm: false,
        },
        {
          name: "create_issue",
          agent_name: "github_create_issue",
          description: "Create an issue.",
          confirm: true,
        },
      ],
      missing: ["close_issue", "delete_issue"],
    };
    // The stored filters name both missing tools: one in include, one in confirm.
    const FILTERS = {
      ...GITHUB,
      include_tools: ["search_issues", "create_issue", "close_issue"],
      confirm: ["create_issue", "delete_issue"],
    };

    it("prints the host, the tools agents get, and a warning per missing filter name", async () => {
      requestFn.mockResolvedValueOnce(RESULT).mockResolvedValueOnce(FILTERS);

      await run(["test", "github", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledWith("POST", "/toolkits/github/test");
      expect(requestFn).toHaveBeenCalledWith("GET", "/toolkits/github");
      const lines = stdout().split("\n").map((l) => l.trim());
      expect(lines[0]).toBe("github (api.githubcopilot.com): 2 tools");
      expect(lines[1]).toMatch(/^TOOL\s+CONFIRM\s+DESCRIPTION$/);
      expect(lines.find((l) => l.startsWith("github_search_issues"))).toMatch(
        /^github_search_issues\s+Search issues\.$/,
      );
      expect(lines.find((l) => l.startsWith("github_create_issue"))).toMatch(
        /^github_create_issue\s+yes\s+Create an issue\.$/,
      );
      // agno refuses a toolkit whose include or exclude list names a missing
      // tool, but only logs one in its confirm list.
      expect(stderr()).toContain(
        "Warning: github's include list names 'close_issue', which the server does not offer; agents run without this toolkit until you fix it (ixora toolkits update github).",
      );
      expect(stderr()).toContain(
        "Warning: github's confirm list names 'delete_issue', which the server does not offer; agents still get the toolkit, and this entry has no effect (ixora toolkits update github).",
      );
    });

    it("names the exclude list when that is where the missing tool is", async () => {
      requestFn
        .mockResolvedValueOnce({ ...RESULT, missing: ["delete_repo"] })
        .mockResolvedValueOnce({ ...GITHUB, exclude_tools: ["delete_repo"] });

      await run(["test", "github", "-o", "table"]);

      expect(stderr()).toContain(
        "Warning: github's exclude list names 'delete_repo', which the server does not offer; agents run without this toolkit until you fix it",
      );
    });

    it("tests and reads the filters of the toolkit --scope names", async () => {
      requestFn.mockResolvedValueOnce({ ...RESULT, name: "jira" }).mockResolvedValueOnce(FILTERS);

      await run(["test", "jira", "--scope", "instance", "-o", "table"]);

      expect(requestFn).toHaveBeenNthCalledWith(1, "POST", "/toolkits/jira/test?scope=instance");
      expect(requestFn).toHaveBeenNthCalledWith(2, "GET", "/toolkits/jira?scope=instance");

      requestFn.mockResolvedValueOnce({ ...RESULT, missing: [] });
      await run(["test", "github", "--owner", "bob"]);
      expect(requestFn).toHaveBeenNthCalledWith(3, "POST", "/toolkits/github/test?scope=personal&owner=bob");
    });

    it("reads the stored filters only when a name is missing", async () => {
      requestFn.mockResolvedValueOnce({ ...RESULT, missing: [] });

      await run(["test", "github", "-o", "table"]);

      expect(requestFn).toHaveBeenCalledTimes(1);
      expect(stderr()).toBe("");
    });

    it("emits the TestResult in JSON", async () => {
      requestFn.mockResolvedValueOnce(RESULT);

      await run(["test", "github"]);

      expect(JSON.parse(stdout())).toEqual(RESULT);
      expect(requestFn).toHaveBeenCalledTimes(1);
    });

    it("prints an unreachable server bare and exits 1", async () => {
      requestFn.mockRejectedValueOnce(
        refusal(400, "could not list tools from api.githubcopilot.com: ConnectError", "toolkit_unreachable"),
      );

      await run(["test", "github"]);

      expect(stderr()).toBe(
        "Error: could not list tools from api.githubcopilot.com: ConnectError\n",
      );
      expect(process.exitCode).toBe(1);
    });

    it("prints a disabled owner's refusal bare and exits 1", async () => {
      const detail =
        "Toolkit 'github' (personal: carol) belongs to a disabled user; it does not run until carol is enabled again.";
      requestFn.mockRejectedValueOnce(refusal(409, detail, "toolkit_owner_disabled"));

      await run(["test", "github"]);

      expect(stderr()).toBe(`Error: ${detail}\n`);
      expect(process.exitCode).toBe(1);
    });
  });
  describe("missing arguments", () => {
    const MEMBER = { scopes: ["agents:read"] };
    const ADMIN = { scopes: ["agent_os:admin"] };

    /** Answer by route; an unlisted route fails the test. */
    function routes(table: Record<string, unknown>): void {
      requestFn.mockImplementation(async (method: string, path: string) => {
        const key = `${method} ${path}`;
        if (!(key in table)) throw new Error(`unexpected request ${key}`);
        const value = table[key];
        if (value instanceof Error) throw value;
        return value;
      });
    }

    const choicesOf = () =>
      selectFn.mock.calls[0]?.[0].choices as Array<{ value: { name: string }; disabled: string | false }>;

    function cancellation(): Error {
      const err = new Error("User force closed the prompt with SIGINT");
      err.name = "ExitPromptError";
      return err;
    }

    it("add types the name and URL in a terminal, then prompts the headers", async () => {
      setStdinTTY(true);
      inputFn.mockResolvedValueOnce("github").mockResolvedValueOnce("https://api.githubcopilot.com/mcp/");
      passwordFn.mockResolvedValueOnce(`Bearer ${SECRET}`);
      routes({ "POST /toolkits": GITHUB });

      await run(["add", "--header", "Authorization", "-o", "table"]);

      expect(inputFn).toHaveBeenCalledTimes(2);
      expect(inputFn.mock.calls[0]?.[0].message).toBe("Toolkit name");
      expect(inputFn.mock.calls[1]?.[0].message).toBe("MCP server URL");
      expect(inputFn.mock.calls[0]?.[1]).toEqual({ output: process.stderr });
      const nameRule = inputFn.mock.calls[0]?.[0].validate as (v: string) => true | string;
      const urlRule = inputFn.mock.calls[1]?.[0].validate as (v: string) => true | string;
      expect(nameRule("github")).toBe(true);
      expect(nameRule("GitHub")).toContain("lower-case letter");
      expect(urlRule("https://mcp.acmedev.example.com/mcp")).toBe(true);
      expect(urlRule("ftp://mcp.acmedev.example.com")).toContain("http or https URL");
      expect(urlRule("not a url")).toContain("http or https URL");
      expect(bodyOf(0)).toEqual({
        name: "github",
        url: "https://api.githubcopilot.com/mcp/",
        headers: { Authorization: `Bearer ${SECRET}` },
      });
      expect(stdout()).toContain("Added toolkit github (personal) on test");
      expectNoSecretPrinted();
    });

    it("add with a name only types just the URL", async () => {
      setStdinTTY(true);
      inputFn.mockResolvedValueOnce("https://api.githubcopilot.com/mcp/");
      routes({ "POST /toolkits": GITHUB });

      await run(["add", "github", "-o", "table"]);

      expect(inputFn).toHaveBeenCalledTimes(1);
      expect(bodyOf(0)).toEqual({ name: "github", url: "https://api.githubcopilot.com/mcp/" });
    });

    it.each([
      [[], false, "table", "Give a toolkit name and URL, or run in a terminal to be asked"],
      [["github"], false, "table", "Give an MCP server URL, or run in a terminal to be asked"],
      [["github"], true, "json", "Give an MCP server URL, or run in a terminal to be asked"],
    ])("add %j (terminal: %s, -o %s) requires the argument before any request", async (args, tty, output, message) => {
      setStdinTTY(tty);

      await run(["add", ...args, "-o", output]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(inputFn).not.toHaveBeenCalled();
      expect(stderr()).toBe(`Error: ${message}\n`);
      expect(process.exitCode).toBe(1);
    });

    it("update chooses from the toolkits a member can change and addresses it by its scope", async () => {
      setStdinTTY(true);
      routes({
        "GET /toolkits": [WEB, JIRA, GITHUB],
        "GET /auth/me": MEMBER,
        "PATCH /toolkits/github?scope=personal": GITHUB,
      });
      selectFn.mockResolvedValueOnce(GITHUB);

      await run(["update", "--call-timeout", "60", "-o", "table"]);

      expect(selectFn.mock.calls[0]?.[0].message).toBe("Toolkit to update");
      expect(choicesOf().map((c) => [c.value.name, c.disabled])).toEqual([
        ["jira", "(admin only)"],
        ["github", false],
      ]);
      expect(requestFn).toHaveBeenCalledWith(
        "PATCH",
        "/toolkits/github?scope=personal",
        expect.objectContaining({ body: { timeout_seconds: 60 } }),
      );
      expect(stderr()).toContain("Updated toolkit github on test");
    });

    it("update with a name and no flags says Nothing to update in a terminal too", async () => {
      setStdinTTY(true);

      await run(["update", "github", "-o", "table"]);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("Error: Nothing to update.");
      expect(process.exitCode).toBe(1);
    });

    describe("update with no name and no flags: the toolkit, then the change", () => {
      const PATH = "/toolkits/github?scope=personal";
      const changeOf = () => selectFn.mock.calls[1]?.[0] as { message: string; choices: Array<{ value: string }> };
      const ruleOf = (call: number) => inputFn.mock.calls[call]?.[0].validate as (v: string) => true | string;

      beforeEach(() => setStdinTTY(true));

      it("a new server URL prompts every stored header value again", async () => {
        routes({
          "GET /toolkits": [GITHUB],
          "GET /auth/me": MEMBER,
          [`GET ${PATH}`]: GITHUB,
          [`PATCH ${PATH}`]: GITHUB,
        });
        selectFn.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce("url");
        inputFn.mockResolvedValueOnce("https://mcp.acmedev.example.com/mcp");
        passwordFn.mockResolvedValueOnce(`Bearer ${SECRET}`).mockResolvedValueOnce("acme");

        await run(["update", "-o", "table"]);

        expect(changeOf().message).toBe("What to change");
        expect(changeOf().choices.map((c) => c.value)).toEqual(["url", "filters", "headers"]);
        expect(inputFn.mock.calls[0]?.[0].message).toBe(
          "New MCP server URL (now: https://api.githubcopilot.com/mcp/)",
        );
        expect(ruleOf(0)("https://api.githubcopilot.com/mcp/")).toBe("That is the current URL");
        expect(ruleOf(0)("ftp://x.example")).toContain("http or https URL");
        expect(requestFn).toHaveBeenCalledWith(
          "PATCH",
          PATH,
          expect.objectContaining({
            body: {
              url: "https://mcp.acmedev.example.com/mcp",
              headers: { Authorization: `Bearer ${SECRET}`, "X-Team": "acme" },
            },
          }),
        );
        expect(stderr()).toContain("Updated toolkit github on test");
        expectNoSecretPrinted();
      });

      it("tool filters default to the current lists and send only the lists that changed", async () => {
        routes({ "GET /toolkits": [GITHUB], "GET /auth/me": MEMBER, [`PATCH ${PATH}`]: GITHUB });
        selectFn.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce("filters");
        inputFn
          .mockResolvedValueOnce("search_issues, get_issue ,")
          .mockResolvedValueOnce("")
          .mockResolvedValueOnce("create_issue");

        await run(["update", "-o", "table"]);

        expect(inputFn.mock.calls.map((c) => [c[0].message, c[0].default])).toEqual([
          ["Tools to offer, separated by ',' (blank: every tool)", "search_issues, create_issue"],
          ["Tools never to offer, separated by ',' (blank: none)", undefined],
          ["Tools that pause for approval, separated by ',' (blank: none)", "create_issue"],
        ]);
        expect(requestFn).toHaveBeenCalledWith(
          "PATCH",
          PATH,
          expect.objectContaining({ body: { include_tools: ["search_issues", "get_issue"] } }),
        );
      });

      it("a blank include list offers every tool again", async () => {
        routes({ "GET /toolkits": [GITHUB], "GET /auth/me": MEMBER, [`PATCH ${PATH}`]: GITHUB });
        selectFn.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce("filters");
        inputFn.mockResolvedValueOnce("").mockResolvedValueOnce("delete_repo").mockResolvedValueOnce("create_issue");

        await run(["update", "-o", "table"]);

        expect(requestFn).toHaveBeenCalledWith(
          "PATCH",
          PATH,
          expect.objectContaining({ body: { include_tools: null, exclude_tools: ["delete_repo"] } }),
        );
      });

      it("tool filters left as they were change nothing", async () => {
        routes({ "GET /toolkits": [GITHUB], "GET /auth/me": MEMBER });
        selectFn.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce("filters");
        inputFn
          .mockResolvedValueOnce("search_issues, create_issue")
          .mockResolvedValueOnce("")
          .mockResolvedValueOnce("create_issue");

        await run(["update", "-o", "table"]);

        expect(requestFn).not.toHaveBeenCalledWith("PATCH", expect.anything(), expect.anything());
        expect(stderr()).toBe("Nothing changed.\n");
        expect(process.exitCode).toBe(0);
      });

      it("headers: names to set (values prompted, masked) and stored ones to stop sending", async () => {
        routes({ "GET /toolkits": [GITHUB], "GET /auth/me": MEMBER, [`PATCH ${PATH}`]: GITHUB });
        selectFn.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce("headers");
        inputFn.mockResolvedValueOnce("X-Api-Key").mockResolvedValueOnce("x-team");
        passwordFn.mockResolvedValueOnce(SECRET);

        await run(["update", "-o", "table"]);

        expect(inputFn.mock.calls[1]?.[0].message).toBe(
          "Headers to stop sending, separated by ',' (now: Authorization, X-Team; blank for none)",
        );
        const setRule = ruleOf(0);
        expect(setRule("")).toBe(true);
        expect(setRule(`Authorization: Bearer ${SECRET}`)).toContain("Type header names");
        expect(setRule(`Authorization: Bearer ${SECRET}`)).not.toContain(SECRET);
        expect(setRule("X-Team, x-team")).toBe("A header is named twice");
        const stopRule = ruleOf(1);
        expect(stopRule("X-Other")).toBe("Name headers github sends: Authorization, X-Team");
        expect(stopRule("x-api-key")).toBe("Name headers github sends: Authorization, X-Team");
        expect(stopRule("Authorization")).toBe(true);
        expect(passwordFn.mock.calls[0]?.[0].message).toBe("Value for header X-Api-Key on toolkit github:");
        expect(requestFn).toHaveBeenCalledWith(
          "PATCH",
          PATH,
          expect.objectContaining({ body: { remove_headers: ["x-team"], headers: { "X-Api-Key": SECRET } } }),
        );
        expectNoSecretPrinted();
      });

      it("headers: a header set cannot also stop, and one name is needed in all", async () => {
        const bare = { ...GITHUB, header_names: [] };
        routes({ "GET /toolkits": [bare], "GET /auth/me": MEMBER, [`PATCH ${PATH}`]: bare });
        selectFn.mockResolvedValueOnce(bare).mockResolvedValueOnce("headers");
        inputFn.mockResolvedValueOnce("Authorization");
        passwordFn.mockResolvedValueOnce(SECRET);

        await run(["update", "-o", "table"]);

        // No stored headers: one prompt, and it needs a name.
        expect(inputFn).toHaveBeenCalledTimes(1);
        expect(inputFn.mock.calls[0]?.[0].message).toBe(
          "Headers to set or replace, separated by ',' (values are prompted next)",
        );
        expect(ruleOf(0)("")).toBe("Give a header name, such as Authorization");

        inputFn.mockReset();
        selectFn.mockReset();
        routes({ "GET /toolkits": [GITHUB], "GET /auth/me": MEMBER, [`PATCH ${PATH}`]: GITHUB });
        selectFn.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce("headers");
        inputFn.mockResolvedValueOnce("Authorization").mockResolvedValueOnce("");
        passwordFn.mockResolvedValueOnce(SECRET);
        await run(["update", "-o", "table"]);
        expect(ruleOf(1)("authorization")).toBe("A header cannot be both set and stopped");

        inputFn.mockReset();
        selectFn.mockReset();
        selectFn.mockResolvedValueOnce(GITHUB).mockResolvedValueOnce("headers");
        inputFn.mockResolvedValueOnce("").mockResolvedValueOnce("X-Team");
        await run(["update", "-o", "table"]);
        expect(ruleOf(1)("")).toBe("Give a header to set or stop sending");
      });
    });

    it("update says to add one first when a member can change none", async () => {
      setStdinTTY(true);
      routes({ "GET /toolkits": [WEB, JIRA], "GET /auth/me": MEMBER });

      await run(["update", "--call-timeout", "60", "-o", "table"]);

      expect(selectFn).not.toHaveBeenCalled();
      expect(stderr()).toContain("No toolkits you can change on test. Add one first: ixora toolkits add");
      expect(process.exitCode).toBe(1);
    });

    it("test chooses from every toolkit, built-ins included, without asking who the caller is", async () => {
      setStdinTTY(true);
      routes({
        "GET /toolkits": [WEB, JIRA],
        "POST /toolkits/web/test?scope=builtin": { name: "web", host: "search.parallel.ai", tools: [], missing: [] },
      });
      selectFn.mockResolvedValueOnce(WEB);

      await run(["test", "-o", "table"]);

      expect(choicesOf().map((c) => [c.value.name, c.disabled])).toEqual([
        ["web", false],
        ["jira", false],
      ]);
      expect(requestFn).not.toHaveBeenCalledWith("GET", "/auth/me");
      expect(stdout()).toContain("web (search.parallel.ai): 0 tools");
    });

    it("remove chooses, confirms, and removes the toolkit by its scope", async () => {
      setStdinTTY(true);
      routes({
        "GET /toolkits": [WEB, JIRA, GITHUB],
        "GET /auth/me": ADMIN,
        "DELETE /toolkits/jira?scope=instance": undefined,
      });
      selectFn.mockResolvedValueOnce(JIRA);
      confirmFn.mockResolvedValueOnce(true);

      await run(["remove", "-o", "table"]);

      expect(choicesOf().map((c) => [c.value.name, c.disabled])).toEqual([
        ["jira", false],
        ["github", false],
      ]);
      expect(confirmFn).toHaveBeenCalledWith(
        { message: "Remove toolkit jira and its header values on test?", default: false },
        { output: process.stderr },
      );
      expect(requestFn).toHaveBeenCalledWith("DELETE", "/toolkits/jira?scope=instance");
      expect(stderr()).toContain("Removed toolkit jira on test");
    });

    it("remove names the scope in the confirmation and the success line when a namesake exists", async () => {
      setStdinTTY(true);
      const GITHUB_INSTANCE = { ...JIRA, id: "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d", name: "github" };
      routes({
        "GET /toolkits": [WEB, GITHUB, GITHUB_INSTANCE],
        "GET /auth/me": ADMIN,
        "DELETE /toolkits/github?scope=instance": undefined,
      });
      selectFn.mockResolvedValueOnce(GITHUB_INSTANCE);
      confirmFn.mockResolvedValueOnce(true);

      await run(["remove", "-o", "table"]);

      expect(confirmFn.mock.calls[0]?.[0].message).toBe(
        "Remove toolkit github (instance) and its header values on test?",
      );
      expect(stderr()).toContain("Removed toolkit github (instance) on test");
    });

    it("remove finds a namesake that --scope left out of the choices", async () => {
      setStdinTTY(true);
      const GITHUB_INSTANCE = { ...JIRA, id: "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d", name: "github" };
      routes({
        "GET /toolkits?scope=personal": [GITHUB],
        "GET /toolkits": [WEB, GITHUB, GITHUB_INSTANCE],
        "GET /auth/me": MEMBER,
        "DELETE /toolkits/github?scope=personal": undefined,
      });
      selectFn.mockResolvedValueOnce(GITHUB);
      confirmFn.mockResolvedValueOnce(true);

      await run(["remove", "--scope", "personal", "-o", "table"]);

      expect(confirmFn.mock.calls[0]?.[0].message).toBe(
        "Remove toolkit github (personal: alice) and its header values on test?",
      );
      expect(stderr()).toContain("Removed toolkit github (personal: alice) on test");
    });

    it("remove offers instance toolkits when the instance has no /auth/me", async () => {
      setStdinTTY(true);
      routes({ "GET /toolkits": [JIRA], "GET /auth/me": new NotFoundError("Not Found") });
      selectFn.mockResolvedValueOnce(JIRA);
      confirmFn.mockResolvedValueOnce(false);

      await run(["remove", "-o", "table"]);

      expect(choicesOf()[0]?.disabled).toBe(false);
    });

    it("remove removes nothing when the removal is declined", async () => {
      setStdinTTY(true);
      routes({ "GET /toolkits": [GITHUB], "GET /auth/me": MEMBER });
      selectFn.mockResolvedValueOnce(GITHUB);
      confirmFn.mockResolvedValueOnce(false);

      await run(["remove", "-o", "table"]);

      expect(requestFn).not.toHaveBeenCalledWith("DELETE", expect.anything());
      expect(stderr()).toBe("Nothing changed.\n");
      expect(process.exitCode).toBe(0);
    });

    it("remove never confirms a removal by an explicit name", async () => {
      setStdinTTY(true);
      routes({
        "GET /toolkits": [GITHUB],
        "GET /toolkits/github": GITHUB,
        "DELETE /toolkits/github": undefined,
      });

      await run(["remove", "github", "-o", "table"]);

      expect(confirmFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
    });

    it.each([
      ["update", ["--call-timeout", "60"], "a toolkit name"],
      ["update", [], "a toolkit name"],
      ["test", [], "a toolkit name"],
      ["remove", [], "one or more toolkit names"],
    ])("%s requires the name without a terminal or with -o json, before any request", async (sub, extra, what) => {
      const expected = `Error: Give ${what}, or run in a terminal to be asked (ixora toolkits list)\n`;
      await run([sub, ...extra, "-o", "table"]);
      expect(stderr()).toBe(expected);

      errSpy.mockClear();
      setStdinTTY(true);
      await run([sub, ...extra, "-o", "json"]);
      expect(stderr()).toBe(expected);

      expect(requestFn).not.toHaveBeenCalled();
      expect(selectFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it("propagates Ctrl-C at the picker", async () => {
      setStdinTTY(true);
      routes({ "GET /toolkits": [GITHUB] });
      const cancelled = cancellation();
      selectFn.mockRejectedValueOnce(cancelled);

      await expect(run(["test", "-o", "table"])).rejects.toBe(cancelled);
    });
  });
});
