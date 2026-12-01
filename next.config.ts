import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  distDir: process.env.CONTRACTOR_NEXT_DIST_DIR || '.next',
  skipMiddlewareUrlNormalize: true,
  outputFileTracingRoot: process.cwd(),
  ...(process.env.CONTRACTOR_SINGLE_USE_BUILD === "1" && {
    webpack(config, { dev }) {
      // The managed build starts in a fresh snapshot on every attempt.
      if (!dev) config.cache = { type: "memory" };
      return config;
    },
  }),
  serverExternalPackages: [
    "officeparser",
    "pdf-parse",
    "tesseract.js",
    "@tesseract.js-data/eng",
    "@tesseract.js-data/heb",
  ],
  eslint: {
    ignoreDuringBuilds: true,
  },
};

export default nextConfig;
