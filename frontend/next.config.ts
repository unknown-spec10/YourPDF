import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // One container serves this export at `/` and the API at `/api*` (`web/serve.py`). Static
  // export keeps the build portable: any page that needs server rendering will fail this build
  // loudly, which is the signal to stop and reconsider rather than a surprise at deploy time.
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  // Inline compiled CSS directly into exported HTML documents to eliminate the
  // render-blocking stylesheet round-trip on cold visits.
  experimental: {
    inlineCss: true,
  },
};

export default nextConfig;
