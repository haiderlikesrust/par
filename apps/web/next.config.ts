import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // The shared package ships TypeScript source.
  transpilePackages: ['@app/shared'],
  env: {
    // Orderly's Solana adapter pulls in Anchor, whose module build runs
    // Node-only code (`exports.workspace = require(...)`) unless told it is in
    // a browser. This site only ever uses it as a browser would, and without
    // this the first render of every page fails on the server.
    ANCHOR_BROWSER: 'true',
  },
  turbopack: {
    rules: {
      '*.css': {
        loaders: ['@tailwindcss/turbopack'],
        as: '*.css',
      },
    },
  },
};

export default nextConfig;
