import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["10.62.138.92"],
  outputFileTracingIncludes: {
    "/*": [
      "./scripts/_bypass_json.py",
      "./scripts/bypass_soccerdata.py",
      "./scripts/bypass_qiuxiaoce.py",
    ],
    "/api/**/*": [
      "./scripts/_bypass_json.py",
      "./scripts/bypass_soccerdata.py",
      "./scripts/bypass_qiuxiaoce.py",
    ],
  },
  async rewrites() {
    return [
      {
        source: "/api/match/verification",
        destination: "/api/match?verification=1",
      },
    ];
  },
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "a.espncdn.com" },
      { protocol: "https", hostname: "a1.espncdn.com" },
      { protocol: "https", hostname: "a2.espncdn.com" },
      { protocol: "https", hostname: "a3.espncdn.com" },
      { protocol: "https", hostname: "a4.espncdn.com" },
      // External crest sources used by the fixture resolver.
      { protocol: "https", hostname: "r2.thesportsdb.com", pathname: "/**" },
      { protocol: "https", hostname: "www.thesportsdb.com", pathname: "/images/**" },
      { protocol: "https", hostname: "media.api-sports.io", pathname: "/**" },
    ],
  },
};

export default nextConfig;
