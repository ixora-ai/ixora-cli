import { afterEach, describe, expect, it } from "vitest";

import { instanceLabel } from "../../src/lib/agentos-client.js";
import { clearAgentOSContext, setAgentOSContext } from "../../src/lib/agentos-context.js";

// instanceLabel: what mutating commands print as `… on <instance>`.

describe("instanceLabel", () => {
  afterEach(() => clearAgentOSContext());

  it("names a resolved instance by its id", () => {
    setAgentOSContext({ baseUrl: "http://localhost:18000", timeout: 60, instanceId: "local", kind: "stack" });
    expect(instanceLabel()).toBe("local");
  });

  it.each([
    ["http://localhost:28000", "localhost:28000"],
    ["https://ixora.example.com/", "ixora.example.com"],
    ["not a url", "not a url"],
  ])("names a --url target %s by its host:port", (baseUrl, label) => {
    setAgentOSContext({ baseUrl, timeout: 60 });
    expect(instanceLabel()).toBe(label);
  });
});
