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
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "a.espncdn.com" },
      { protocol: "https", hostname: "a1.espncdn.com" },
      { protocol: "https", hostname: "a2.espncdn.com" },
      { protocol: "https", hostname: "a3.espncdn.com" },
      { protocol: "https", hostname: "a4.espncdn.com" },
    ],
  },
};

export default nextConfig;
