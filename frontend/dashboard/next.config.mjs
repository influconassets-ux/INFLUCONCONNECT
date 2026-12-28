/**
 * Next.js configuration.
 *
 * The security headers below apply to the dashboard's own documents. The API
 * sets its own via Helmet; these cover the pages staff actually load in a
 * browser, which is where XSS and clickjacking matter.
 */

const isProduction = process.env.NODE_ENV === 'production';
/**
 * The API's own origin, for the connect-src directive.
 *
 * Deployed, the browser talks to `/api` on this very origin, which `'self'`
 * already covers. A bare path is not a valid CSP source expression, so
 * anything that is not an absolute origin is dropped here rather than
 * emitted as a directive the browser discards with a console error.
 */
const apiBase = process.env.NEXT_PUBLIC_API_BASE ?? 'http://localhost:4000';
const apiOrigin = /^https?:\/\//.test(apiBase) ? apiBase : '';

/**
 * Content Security Policy.
 *
 * `'unsafe-eval'` is permitted in development only, because the dev server's
 * hot reload needs it. It is absent in production, where it would undo most
 * of the value of having a policy at all.
 */
const csp = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  // Next injects inline bootstrap scripts; a nonce-based policy is the
  // follow-up once the app has real pages (tracked against task 1.1.6).
  `script-src 'self' 'unsafe-inline'${isProduction ? '' : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self' ${apiOrigin} ${apiOrigin ? apiOrigin.replace(/^http/, 'ws') : ''}`.trim(),
  "manifest-src 'self'",
  'upgrade-insecure-requests',
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // Switch off browser features the dashboard never uses, so a compromised
  // dependency cannot reach for them.
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Opt-in, because a host that builds the app itself does not want it.
  // Vercel and Netlify both assemble their own server, and a standalone
  // bundle underneath that is at best wasted work. Set the variable when
  // containerising this app, which is the only case that needs it.
  ...(process.env.NEXT_OUTPUT_STANDALONE === 'true' ? { output: 'standalone' } : {}),
  // Do not advertise the framework version.
  poweredByHeader: false,
  // A failing type check must fail the build, not warn.
  typescript: { ignoreBuildErrors: false },
  eslint: { ignoreDuringBuilds: false },
  // The shared package ships TypeScript source, so Next compiles it here.
  transpilePackages: ['@influcon/web'],
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
