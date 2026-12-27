/**
 * The API, served from the dashboard's own origin.
 *
 * Why this file exists at all: the session cookie is `SameSite=Lax`, which is
 * the right setting and not one to weaken. A browser sends a Lax cookie only
 * to the site that set it, so a dashboard on one host calling an API on
 * another would sign in successfully and then be thrown straight out of every
 * request that followed. Proxying through this route makes the API same-site,
 * and the cookie behaves exactly as it was designed to.
 *
 * Why it is written by hand rather than as a `rewrites()` entry: a rewrite
 * buffers the upstream response before forwarding it. For JSON that is
 * invisible; for the inbox's event stream it is fatal, because the whole
 * point of that stream is that a customer's message appears the moment it
 * lands rather than whenever the buffer happens to flush. This handler pipes
 * the upstream body straight through, untouched.
 *
 * It forwards the browser's cookies up and the API's `Set-Cookie` back down.
 * It forwards nothing else: no client headers are copied wholesale, because
 * the ones worth forwarding are few and the ones worth leaking are many.
 */

import { NextRequest } from 'next/server';

// A long-lived stream cannot run on a function that is allowed to finish, and
// must not be cached or pre-rendered.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const UPSTREAM = process.env.API_ORIGIN ?? 'http://localhost:4000';

/** Headers worth sending upstream. Everything else is the proxy's business. */
const FORWARD_UP = ['cookie', 'content-type', 'accept', 'last-event-id'];

/**
 * Headers worth sending back down.
 *
 * `content-length` is deliberately absent: the body is re-streamed, so a
 * length copied from upstream can be wrong, and a wrong one truncates.
 * `content-encoding` is absent for the same reason — fetch has already
 * decoded the body, so repeating the header would describe it as compressed
 * when it no longer is.
 */
const FORWARD_DOWN = ['content-type', 'cache-control', 'etag', 'last-modified'];

async function proxy(request: NextRequest, path: string[]): Promise<Response> {
  const target = new URL(`/${path.join('/')}`, UPSTREAM);
  target.search = request.nextUrl.search;

  const headers = new Headers();
  for (const name of FORWARD_UP) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  // The API reads the caller's address for rate limiting. Behind this proxy
  // every request would otherwise appear to come from one machine.
  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) headers.set('x-forwarded-for', forwardedFor);

  const body =
    request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      // Streams must not be buffered, and a redirect from the API is the
      // API's answer, not something to chase on its behalf.
      redirect: 'manual',
      cache: 'no-store',
      signal: request.signal,
    });
  } catch {
    // The API being unreachable is not a 500 from the dashboard: the
    // dashboard is fine, the thing behind it is not.
    return Response.json(
      { error: { message: 'The server is not reachable right now. Try again in a moment.' } },
      { status: 502 },
    );
  }

  const out = new Headers();
  for (const name of FORWARD_DOWN) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }

  // Several Set-Cookie headers can arrive at once — a session and a CSRF
  // token, say — and `get` would fold them into one unusable string.
  for (const cookie of upstream.headers.getSetCookie()) {
    out.append('set-cookie', cookie);
  }

  // Tell every intermediary, ours and anyone else's, to leave the stream
  // alone. Buffering is the default in more places than it should be.
  if (out.get('content-type')?.includes('text/event-stream')) {
    out.set('cache-control', 'no-cache, no-transform');
    out.set('connection', 'keep-alive');
    out.set('x-accel-buffering', 'no');
  }

  return new Response(upstream.body, { status: upstream.status, headers: out });
}

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, context: Context): Promise<Response> {
  return proxy(request, (await context.params).path);
}

export async function POST(request: NextRequest, context: Context): Promise<Response> {
  return proxy(request, (await context.params).path);
}

export async function PATCH(request: NextRequest, context: Context): Promise<Response> {
  return proxy(request, (await context.params).path);
}

export async function DELETE(request: NextRequest, context: Context): Promise<Response> {
  return proxy(request, (await context.params).path);
}
