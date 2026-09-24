import { envGet, updateEnvKey, removeEnvKey } from "./env.js";
import {
  AGNO_PROVIDER_PREFIXES,
  BUNDLED_PROVIDERS,
  RESERVED_ENDPOINT_NAMES,
} from "./constants.js";
import { warn } from "./ui.js";
import { getCatalogModels, parseModelId } from "./models.js";

/** One named OpenAI-compatible endpoint from the IXORA_ENDPOINTS JSON map.
 * `api_key_var` names a flat env key holding the bearer token — secrets are
 * never embedded in the JSON itself. */
export interface EndpointConfig {
  base_url: string;
  api_key_var?: string;
}

/** Endpoint names double as model-id prefixes (`<name>:<served-id>`). */
export const ENDPOINT_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Flat env key that holds an endpoint's bearer token by convention. */
export function endpointKeyVar(name: string): string {
  return `IXORA_EP_${name.toUpperCase().replace(/-/g, "_")}_API_KEY`;
}

/**
 * Parse IXORA_ENDPOINTS. The value is hand-editable, so malformed JSON or
 * malformed entries degrade (warn + drop) instead of failing the command —
 * mirroring the platform-side parser in ixora's config/models.py.
 */
export function getEndpoints(): Record<string, EndpointConfig> {
  const raw = envGet("IXORA_ENDPOINTS");
  if (!raw.trim()) return {};
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    warn("IXORA_ENDPOINTS is not valid JSON; ignoring it.");
    return {};
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    warn("IXORA_ENDPOINTS must be a JSON object; ignoring it.");
    return {};
  }
  const endpoints: Record<string, EndpointConfig> = {};
  for (const [name, cfg] of Object.entries(data)) {
    if (!ENDPOINT_NAME_RE.test(name)) {
      warn(`Skipping IXORA_ENDPOINTS entry "${name}": invalid endpoint name.`);
      continue;
    }
    if (
      typeof cfg !== "object" ||
      cfg === null ||
      typeof (cfg as EndpointConfig).base_url !== "string" ||
      !(cfg as EndpointConfig).base_url
    ) {
      warn(`Skipping IXORA_ENDPOINTS entry "${name}": base_url is required.`);
      continue;
    }
    const entry: EndpointConfig = {
      base_url: (cfg as EndpointConfig).base_url,
    };
    const keyVar = (cfg as EndpointConfig).api_key_var;
    if (typeof keyVar === "string" && keyVar) entry.api_key_var = keyVar;
    endpoints[name] = entry;
  }
  return endpoints;
}

function writeEndpoints(endpoints: Record<string, EndpointConfig>): void {
  if (Object.keys(endpoints).length === 0) {
    removeEnvKey("IXORA_ENDPOINTS");
    return;
  }
  updateEnvKey("IXORA_ENDPOINTS", JSON.stringify(endpoints));
}

/** Add or replace one endpoint entry. */
export function saveEndpoint(name: string, config: EndpointConfig): void {
  const endpoints = getEndpoints();
  endpoints[name] = config;
  writeEndpoints(endpoints);
}

/** Remove one endpoint entry. Returns false when it didn't exist. */
export function deleteEndpoint(name: string): boolean {
  const endpoints = getEndpoints();
  if (!(name in endpoints)) return false;
  delete endpoints[name];
  writeEndpoints(endpoints);
  return true;
}

/**
 * Validate an endpoint name at creation time. Returns an error string, or
 * null when the name is usable. Names may not collide with providers the
 * ixora image actually bundles (that would break real routing); shadowing an
 * unbundled agno prefix is allowed — the platform resolver gives endpoints
 * precedence — and merely warned about by the caller (see shadowsAgnoProvider).
 */
export function validateEndpointName(name: string): string | null {
  if (!ENDPOINT_NAME_RE.test(name)) {
    return `Invalid endpoint name "${name}". Use 1-32 chars: lowercase letters, digits, "-", "_" (must start with a letter).`;
  }
  if (RESERVED_ENDPOINT_NAMES.includes(name)) {
    return `"${name}" is reserved (it names a bundled provider). Pick another endpoint name.`;
  }
  return null;
}

/** True when the name shadows an agno provider prefix (allowed, worth noting). */
export function shadowsAgnoProvider(name: string): boolean {
  return AGNO_PROVIDER_PREFIXES.includes(name);
}

/** Probe URL for host-side checks: the stored URL is container-side, so
 * host.docker.internal never resolves from the host shell. */
export function probeUrlFor(baseUrl: string): string {
  return baseUrl.replace("host.docker.internal", "localhost");
}

export interface ProbeResult {
  ok: boolean;
  status?: number;
  /** Served model IDs from GET <base>/models (empty when unavailable). */
  models: string[];
  error?: string;
}

/** Non-blocking reachability + model discovery against GET <base>/models. */
export async function probeEndpoint(
  baseUrl: string,
  apiKey?: string,
  timeoutMs = 5000,
): Promise<ProbeResult> {
  const url = `${probeUrlFor(baseUrl).replace(/\/$/, "")}/models`;
  try {
    const response = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: response.status === 401, status: response.status, models: [] };
    }
    const body = (await response.json()) as { data?: { id?: string }[] };
    const models = (body.data ?? [])
      .map((entry) => entry.id ?? "")
      .filter(Boolean);
    return { ok: true, status: response.status, models };
  } catch (err) {
    return { ok: false, models: [], error: String(err) };
  }
}

/** Catalog entries (IXORA_MODELS) whose prefix is this endpoint, plus which
 * active defaults reference it — used to guard `endpoint remove`. */
export function endpointReferences(name: string): {
  catalog: string[];
  actives: string[];
} {
  const prefixOf = (model: string): string =>
    parseModelId(model)?.provider ?? "";
  const catalog = getCatalogModels().filter((m) => prefixOf(m) === name);
  const actives: string[] = [];
  for (const key of ["IXORA_AGENT_MODEL", "IXORA_TEAM_MODEL"]) {
    const value = envGet(key);
    if (value && prefixOf(value) === name) actives.push(key);
  }
  return { catalog, actives };
}

/**
 * Validate a model-id prefix against what the deployment can actually run:
 * bundled providers or configured endpoints. Returns an error string for
 * anything else (`--force` bypasses at the command layer). Applied hardest on
 * `set` — a bad *default* fails agent startup, not just one run.
 */
export function validateModelPrefix(prefix: string): string | null {
  if (BUNDLED_PROVIDERS.includes(prefix)) return null;
  if (prefix in getEndpoints()) return null;
  return (
    `provider "${prefix}" is not bundled in the ixora image.\n` +
    `  Configure an endpoint (ixora stack models endpoint add) or route via LiteLLM.\n` +
    `  Override with --force if you know the image supports it.`
  );
}
