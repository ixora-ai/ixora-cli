/**
 * A resource filter in the form `ENV:INFRA:GROUP:NAME:TYPE`. Any empty segment
 * (or omitted trailing segment) becomes `null`. Direct port of agno's
 * `parse_resource_filter`.
 */
export interface ParsedResourceFilter {
  env: string | null;
  infra: string | null;
  group: string | null;
  name: string | null;
  type: string | null;
}

export function parseResourceFilter(resourceFilter: string): ParsedResourceFilter {
  const filters = resourceFilter.split(":");
  const at = (idx: number): string | null => {
    if (filters.length >= idx + 1 && filters[idx] !== "") return filters[idx];
    return null;
  };
  return {
    env: at(0),
    infra: at(1),
    group: at(2),
    name: at(3),
    type: at(4),
  };
}
