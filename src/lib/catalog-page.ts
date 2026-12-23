/**
 * One page of the instance's agents or teams. The instance slices the list, so
 * `list` costs the same however many are stored.
 */

import type { AgentOSClient } from "@ibm/agentos-sdk";

export interface PageMeta {
  page: number;
  limit: number;
  total_pages: number;
  total_count: number;
}

/** The most the instance puts on a page; a larger `--limit` reads the whole list. */
const MAX_PAGE = 100;

/** `GET <path>` a page at a time. An instance that answers the whole list anyway has it sliced here. */
export async function fetchPage<T>(
  client: AgentOSClient,
  path: string,
  page: number,
  limit: number,
): Promise<{ items: T[]; meta: PageMeta }> {
  const query = limit <= MAX_PAGE ? `?page=${page}&limit=${limit}` : "";
  const answer = await client.request<T[] | { data: T[]; meta: PageMeta }>("GET", `${path}${query}`);
  if (!Array.isArray(answer)) {
    const { total_pages, total_count } = answer.meta;
    return { items: answer.data, meta: { page, limit, total_pages, total_count } };
  }
  const start = (page - 1) * limit;
  return {
    items: answer.slice(start, start + limit),
    meta: { page, limit, total_pages: Math.ceil(answer.length / limit), total_count: answer.length },
  };
}
