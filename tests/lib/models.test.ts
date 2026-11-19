import { describe, expect, it } from "vitest";
import { parseModelId } from "../../src/lib/models.js";

describe("parseModelId", () => {
  it("splits provider:model-id at the first colon", () => {
    expect(parseModelId("vllm-lab:meta-llama/Llama-3.1-8B")).toEqual({
      provider: "vllm-lab",
      id: "meta-llama/Llama-3.1-8B",
    });
    expect(parseModelId("ollama:llama3.1:8b")).toEqual({ provider: "ollama", id: "llama3.1:8b" });
  });

  it.each(["no-colon", ":id", "provider:", "a:b,c:d"])("refuses %s", (value) => {
    expect(parseModelId(value)).toBeNull();
  });
});
