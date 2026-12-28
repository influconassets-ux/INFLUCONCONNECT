/**
 * Fetching a page somebody typed, without fetching our own network.
 *
 * Reading a business's website means making requests to an address a user
 * chose, from inside our infrastructure. That is server-side request
 * forgery in the plainest form, and the reason it matters here is not
 * abstract: this code runs on a host with a cloud metadata service at
 * 169.254.169.254, a Postgres connection, and a Redis connection, none of
 * which are reachable from outside and all of which are reachable from
 * here.
 *
 * Two things make this harder than a regexp over the hostname:
 *
 *  1. DNS. `evil.example` may resolve to 127.0.0.1. The name tells you
 *     nothing; only the address it resolves to does. So the address is
 *     what gets checked.
 *  2. Redirects. A public page may answer 302 to the metadata service,
 *     and `fetch` with redirect: 'follow' will have made that request
 *     before the caller sees anything. So redirects are followed by hand,
 *     one hop at a time, and every hop is checked before it is made.
 *
 * There is a race left that this does not close: the name is resolved for
 * the check and resolved again by fetch, and a DNS entry with a one
 * second TTL can change between them. Closing it properly means
 * connecting to the checked address and carrying the hostname in the Host
 * header and the TLS SNI, which Node's fetch will not do. It is recorded
 * here rather than left for somebody to discover.
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** How many redirects to follow before giving up. */
const MAX_HOPS = 5;

/**
 * Is this address one we refuse to connect to?
 *
 * Separate from the fetching so it can be tested exhaustively without a
 * network or a DNS server, which is the only way a list like this stays
 * correct.
 */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return isPrivateIPv4(address);
  if (kind === 6) return isPrivateIPv6(address);
  // Not an IP address at all. Refusing is the safe direction.
  return true;
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  const [a, b] = parts as [number, number, number, number];

  if (a === 0) return true; // 0.0.0.0/8, "this network"
  if (a === 10) return true; // RFC 1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, and cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 protocol assignments
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a >= 224) return true; // multicast, and everything reserved above it

  return false;
}

function isPrivateIPv6(address: string): boolean {
  const plain = address.toLowerCase().replace(/^\[|\]$/g, '');

  if (plain === '::' || plain === '::1') return true; // unspecified, loopback
  if (plain.startsWith('fe80')) return true; // link-local
  if (/^f[cd]/.test(plain)) return true; // unique local, fc00::/7
  if (plain.startsWith('ff')) return true; // multicast

  // IPv4 written as IPv6: ::ffff:127.0.0.1 reaches loopback just as well.
  const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(plain);
  if (mapped?.[1]) return isPrivateIPv4(mapped[1]);

  return false;
}

/** Why a URL was refused, in words that belong on a screen. */
export class UnsafeUrlError extends Error {}

/**
 * Check where a hostname actually points, before connecting to it.
 *
 * Every address the name resolves to is checked, not merely the first:
 * a name with one public and one loopback record would otherwise pass and
 * then connect to whichever the resolver felt like.
 */
export async function assertPublicHost(hostname: string): Promise<void> {
  const bare = hostname.replace(/^\[|\]$/g, '');

  if (isIP(bare)) {
    if (isPrivateAddress(bare)) {
      throw new UnsafeUrlError('That address is on a private network.');
    }
    return;
  }

  let addresses: { address: string }[];
  try {
    addresses = await lookup(bare, { all: true });
  } catch {
    throw new UnsafeUrlError('That web address could not be found.');
  }

  if (addresses.length === 0) {
    throw new UnsafeUrlError('That web address could not be found.');
  }

  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw new UnsafeUrlError('That address is on a private network.');
    }
  }
}

export interface SafeFetchOptions {
  readonly timeoutMs: number;
  readonly accept: string;
  readonly userAgent: string;
}

/**
 * Fetch, following redirects one checked hop at a time.
 *
 * Returns the response and where it landed, so the caller can record the
 * address the content actually came from rather than the one that was
 * typed.
 */
export async function fetchPublic(
  start: URL,
  options: SafeFetchOptions,
): Promise<{ response: Response; url: URL }> {
  let current = start;

  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:') {
      throw new UnsafeUrlError('Only web pages can be read, over http or https.');
    }
    if (current.username || current.password) {
      throw new UnsafeUrlError('A web address with a password in it cannot be read.');
    }

    await assertPublicHost(current.hostname);

    const response = await fetch(current, {
      // The whole point: no hop happens that has not been checked above.
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: {
        // A generic client name. Nothing identifying the business whose
        // page this is, and nothing identifying the person who asked.
        'user-agent': options.userAgent,
        accept: options.accept,
      },
    }).catch(() => {
      throw new UnsafeUrlError('That page could not be reached.');
    });

    if (response.status < 300 || response.status > 399) {
      return { response, url: current };
    }

    const location = response.headers.get('location');
    if (!location) return { response, url: current };

    try {
      current = new URL(location, current);
    } catch {
      throw new UnsafeUrlError('That page redirected somewhere we cannot read.');
    }
  }

  throw new UnsafeUrlError('That page redirected too many times.');
}
