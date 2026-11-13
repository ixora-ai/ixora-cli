import { describe, expect, it } from "vitest";
import { NotFoundError } from "@worksofadam/agentos-sdk";
import { describeError } from "../../src/lib/agentos-errors.js";
import { resumeErrorContext } from "../../src/lib/agentos-resume.js";

// The resume route answers 404 "Run not found" for a run it cannot find
// (another user's run included) and 404 "Agent not found" for a missing
// agent; the error names whichever is missing.

function message(detail: string): string {
  const err = new NotFoundError(detail);
  return describeError(err, resumeErrorContext(err, "agent", "ag-1", "run-1"))
    .message;
}

describe("resume error context", () => {
  it("names the run when the server cannot find it", () => {
    expect(message("Run not found")).toBe("Run 'run-1' not found.");
  });

  it("names the agent when the agent is missing", () => {
    expect(message("Agent not found")).toBe(
      "Agent 'ag-1' not found. Run `ixora agents list` to see available IDs.",
    );
  });
});
