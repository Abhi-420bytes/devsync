import type { NextConfig } from 'next';

/**
 * Static export (§15): one build, served by the daemon (local target) and by the cloud (cloud target).
 * Dynamic segments are exported once, as `_`; the servers map real ids onto that page and the page reads the
 * id from the address bar.
 */
const config: NextConfig = {
  output: 'export',
  trailingSlash: true,
  images: { unoptimized: true },
  poweredByHeader: false,
  reactStrictMode: true,
  typescript: { tsconfigPath: './tsconfig.json' },
};

export default config;
