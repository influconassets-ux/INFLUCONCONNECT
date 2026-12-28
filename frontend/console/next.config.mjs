/**
 * Next.js configuration for InfluCon's console.
 *
 * Deliberately a near-copy of the dashboard's rather than a shared module.
 * These two apps have the same security posture today, and the moment that
 * stops being true — a different CSP, a different allowed origin, an
 * operator-only header — the difference has to be visible in the file that
 * sets it, not hidden behind an import.
 */

const isProduction = process.env.NODE_ENV === 'production';
/**
 * The API's own origin, for the connect-src directive. Deployed, the browser
 * talks to `/api` on this very origin, which `'self'` already covers, and a
 * bare path is not a valid CSP source expression — so a non-absolute value
 * is dropped rather than emitted for the browser to discard.
 */
const apiBase = process.env.NEXT_PUBLIC_API_BASE ?? 'http://localhost:4000';
const apiOrigin = /^https?:\/\//.test(apiBase) ? apiBase : '';

const csp = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  `script-src 'self' 'unsafe-inline'${isProduction ? '' : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self' ${apiOrigin}`.trim(),
  "manifest-src 'self'",
  'upgrade-insecure-requests',
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  // Stricter than the dashboard's: nothing about an operator's navigation
  // needs to reach another site, and this console lists every customer.
  { key: 'Referrer-Policy', value: 'no-referrer' },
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
  poweredByHeader: false,
  typescript: { ignoreBuildErrors: false },
  eslint: { ignoreDuringBuilds: false },
  // The shared package ships TypeScript source, so Next compiles it here.
  transpilePackages: ['@influcon/web'],
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
