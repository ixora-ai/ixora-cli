const GHCR_TOKEN_URL = "https://ghcr.io/token";
const GHCR_TAGS_URL = "https://ghcr.io/v2";
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;

// Cap a single tags/list page. GHCR's default is small enough that the
// release tag list overflows quickly (v0.0.17 was the first version to
// fall off the first page) — explicitly request a large page so the
// upgrade picker stays in sync with the registry without paginating.
const TAGS_PAGE_SIZE = 500;

/**
 * The registry denied access (401/403). GHCR returns 403 DENIED from the
 * token endpoint both for anonymous requests against a private package and
 * for invalid credentials — callers must classify by whether a token was
 * stored locally, not by status code.
 */
export class RegistryAuthError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Registry denied access (HTTP ${status})`);
    this.name = "RegistryAuthError";
    this.status = status;
  }
}

export async function fetchImageTags(
  image: string,
  authToken?: string,
): Promise<string[]> {
  // Private packages need HTTP Basic on the token exchange; GHCR ignores the
  // username when the password is a PAT.
  const authHeaders: Record<string, string> = authToken
    ? {
        Authorization: `Basic ${Buffer.from(`token:${authToken}`).toString("base64")}`,
      }
    : {};
  const tokenRes = await fetch(
    `${GHCR_TOKEN_URL}?scope=repository:${image}:pull`,
    { headers: authHeaders },
  );
  if (!tokenRes.ok) {
    if (tokenRes.status === 401 || tokenRes.status === 403) {
      throw new RegistryAuthError(tokenRes.status);
    }
    throw new Error(`Failed to get registry token: ${tokenRes.status}`);
  }
  const { token } = (await tokenRes.json()) as { token: string };

  // Walk pagination links so we never miss a release because the registry
  // happens to be one page over the default. GHCR returns RFC 5988 Link
  // headers like `<...?n=N&last=X>; rel="next"` — follow each until exhausted.
  let url: string | null =
    `${GHCR_TAGS_URL}/${image}/tags/list?n=${TAGS_PAGE_SIZE}`;
  const all: string[] = [];
  while (url) {
    const tagsRes: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!tagsRes.ok) {
      if (tagsRes.status === 401 || tagsRes.status === 403) {
        throw new RegistryAuthError(tagsRes.status);
      }
      throw new Error(`Failed to fetch tags: ${tagsRes.status}`);
    }
    const { tags } = (await tagsRes.json()) as { tags?: string[] };
    if (Array.isArray(tags)) all.push(...tags);
    url = nextPageUrl(tagsRes.headers.get("link"));
  }

  return all
    .filter((t) => RELEASE_TAG.test(t))
    .sort((a, b) => compareSemver(b, a));
}

/**
 * Parse the RFC 5988 `Link: <...>; rel="next"` header GHCR returns when a
 * `tags/list` response is paginated. Returns the absolute URL of the next
 * page, or null when there is none.
 */
function nextPageUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="?next"?/);
    if (match) {
      const raw = match[1];
      return raw.startsWith("http") ? raw : `${GHCR_TAGS_URL.replace(/\/v2$/, "")}${raw}`;
    }
  }
  return null;
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * A bare release version gets the tag's `v` (1.2.3 → v1.2.3); any other tag
 * is used as given (v1.2.3, dev-<sha7>, latest).
 */
export function normalizeVersion(version: string): string {
  const v = version.trim();
  return /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(v) ? `v${v}` : v;
}
