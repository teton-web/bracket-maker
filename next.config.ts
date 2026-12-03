import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    // Allowlist only the static assets under public/ so dynamic share preview routes
    // are never accepted or cached by the image optimizer.
    localPatterns: [
      { pathname: "/bracket-magic-banner.png", search: "" },
      { pathname: "/bracket-magic-banner-white.png", search: "" },
      { pathname: "/bracket-magic-icon.png", search: "" },
    ],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'none'",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin",
          },
        ],
      },
      {
        source: "/t/:path*",
        headers: [
          {
            key: "Referrer-Policy",
            value: "no-referrer",
          },
          {
            key: "Cache-Control",
            value: "no-store",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
