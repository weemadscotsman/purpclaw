// Bound workers and keep review builds separate from a live dev server.
const path = require('node:path');
module.exports = {
  // Local review runs in place. Avoid tracing the entire multi-project checkout for a deployment bundle.
  outputFileTracingRoot: process.env.PURP_REVIEW_BUILD === '1' ? __dirname : path.resolve(__dirname, '../..'),
  distDir: process.env.PURP_REVIEW_BUILD === '1' ? '.next-review' : '.next',
  experimental: { cpus: 2 },
  webpack(config) {
    config.parallelism = 4;
    if (process.env.PURP_LOW_DISK === '1') config.cache = false;
    return config;
  },
};
