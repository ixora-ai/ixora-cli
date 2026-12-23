import type { AgentOSClient } from "@ibm/agentos-sdk";
import { describe, expect, it, vi } from "vitest";
import { fetchPage } from "../../src/lib/catalog-page.js";

const all = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}` }));

function client(answer: unknown): { client: AgentOSClient; paths: string[] } {
  const paths: string[] = [];
  const request = vi.fn(async (_method: string, path: string) => {
    paths.push(path);
    return answer;
  });
  return { client: { request } as unknown as AgentOSClient, paths };
}

describe("fetchPage", () => {
  it("takes the page the instance sliced", async () => {
    const meta = { page: 2, limit: 2, total_pages: 3, total_count: 5 };
    const { client: c, paths } = client({ data: all.slice(2, 4), meta });
    expect(await fetchPage(c, "/agents", 2, 2)).toEqual({ items: all.slice(2, 4), meta });
    expect(paths).toEqual(["/agents?page=2&limit=2"]);
  });

  it("slices the list of an instance that answers all of it", async () => {
    const { client: c } = client(all);
    expect(await fetchPage(c, "/agents:runtime", 3, 2)).toEqual({
      items: [{ id: "a4" }],
      meta: { page: 3, limit: 2, total_pages: 3, total_count: 5 },
    });
  });

  it("reads the whole list for more than the instance puts on a page", async () => {
    const { client: c, paths } = client(all);
    expect((await fetchPage(c, "/teams", 1, 101)).items).toEqual(all);
    expect(paths).toEqual(["/teams"]);
  });
});
