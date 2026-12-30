import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

const nextConfig: NextConfig = {
  // Keep Windows/Persian workspace paths outside Turbopack's module identifiers.
  turbopack: { root: __dirname },
  outputFileTracingRoot: __dirname,
  // Build/read rollout is isolated from the live connector API on port 3010.
  distDir: process.env.ADVISOR_READ_BUILD==='1'?(process.env.ADVISOR_READ_SLOT==='b'?'runtime/fast-read-build-b':'runtime/fast-read-build'):'.next',
  poweredByHeader: false,
  experimental: { cpus: 2 },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
