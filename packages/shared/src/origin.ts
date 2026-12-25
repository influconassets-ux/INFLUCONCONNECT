/**
 * Origin checking for the public website-chat widget.
 *
 * The widget endpoint is the only unauthenticated, browser-facing surface in
 * release 1. Its site key is public by design — it sits in the page source of
 * every customer's website — so the key alone must authorise nothing. The
 * origin allowlist is what actually gates access.
 *
 * The comparison is exact string equality against an allowlist that the
 * database has already shape-checked. Every weakening of that is a known way
 * in:
 *
 *   - `endsWith('.example.com')` also matches `evil-example.com`;
 *   - comparing the Referer instead of the Origin lets a page suppress it;
 *   - a wildcard entry turns the allowlist off while still looking like one;
 *   - case-insensitive host matching is right, but the scheme and port must
 *     match too, or an http:// page can read an https:// workspace.
 *
 * Browsers lowercase the scheme and host in the Origin header, so the only
 * normalisation here is lowercasing and trimming a trailing slash, which some
 * non-browser clients add.
 */

export interface OriginCheck {
  readonly allowed: boolean;
  readonly reason: 'allowed' | 'missing' | 'malformed' | 'not_allowlisted';
  /** The normalised origin, when it parsed. Safe to log. */
  readonly normalised: string | null;
}

/** An origin is scheme + host + optional port, and nothing else. */
export function normaliseOrigin(value: string | undefined | null): string | null {
  if (!value) return null;

  const trimmed = value.trim().replace(/\/+$/, '');
  // "null" is what a browser sends for a sandboxed iframe, a data: URL or a
  // file:// page. It is a real value, and it is never on an allowlist.
  if (trimmed === '' || trimmed.toLowerCase() === 'null') return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // Anything beyond scheme/host/port means this is not a bare origin, and a
  // bare origin is the only thing a browser ever sends.
  if (url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;

  return url.port
    ? `${url.protocol}//${url.hostname}:${url.port}`
    : `${url.protocol}//${url.hostname}`;
}

export function checkOrigin(
  presented: string | undefined | null,
  allowlist: readonly string[],
): OriginCheck {
  if (!presented) {
    return { allowed: false, reason: 'missing', normalised: null };
  }

  const normalised = normaliseOrigin(presented);
  if (!normalised) {
    return { allowed: false, reason: 'malformed', normalised: null };
  }

  for (const entry of allowlist) {
    const candidate = normaliseOrigin(entry);
    if (candidate !== null && candidate === normalised) {
      return { allowed: true, reason: 'allowed', normalised };
    }
  }

  return { allowed: false, reason: 'not_allowlisted', normalised };
}
