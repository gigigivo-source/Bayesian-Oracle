import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { AuthBridge } from "./_components/AuthBridge";
import { PwaBridge } from "./_components/PwaBridge";
import "./globals.css";

const APP_NAME = "Gigi Givo";
const APP_DESCRIPTION =
  "Autonomous probabilistic dependency-graph engine. 18 families, 683 markets, Bayesian consensus, uncertainty quantification.";

/**
 * The platform body background, matching `<body>` below. Not the predictor's
 * page colour: the installed shell wraps the whole app, so the status bar must
 * blend with the hub it launches into.
 */
const PAGE_BG = "#05070d";

export const metadata: Metadata = {
  title: {
    default: "ĞIGI GIVØ — Probabilistic Match Engine",
    template: "%s — Gigi Givo",
  },
  description: APP_DESCRIPTION,
  applicationName: APP_NAME,
  manifest: "/manifest.webmanifest",

  // Android / desktop Chrome. `capable: true` drops the browser UI entirely
  // when launched from the home screen.
  appleWebApp: {
    capable: true,
    title: APP_NAME,
    statusBarStyle: "black-translucent",
    startupImage: ["/icons/apple-touch-icon.png"],
  },

  // Chrome on Android shows a "Related" entry when the page declares an icon;
  // without this the install banner uses a screenshot instead.
  icons: {
    icon: [
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180" }],
    other: [{ rel: "mask-icon", url: "/icons/icon-192.png" }],
  },

  formatDetection: { telephone: false, address: false, email: false },

  /**
   * Next 16 emits only `<meta name="mobile-web-app-capable">` for
   * `appleWebApp.capable`. That is the standardised spelling and Chrome reads
   * it, but iOS Safari still keys standalone launch off the older
   * `apple-mobile-web-app-capable` name on versions before 17. Emitting both is
   * harmless (they are distinct names, not duplicates) and is the only way to
   * get a chrome-less launch across the full iOS range this app is installed
   * on. Without it, older iPhones open the "installed" app inside a Safari
   * frame with the URL bar showing — indistinguishable from a bookmark.
   */
  other: {
    "apple-mobile-web-app-capable": "yes",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // Never block zoom: the analytics table is dense and pinch-zoom is a real
  // accessibility affordance, not an accident.
  maximumScale: 5,
  userScalable: true,
  // `cover` is what makes the layout extend under the notch and the home
  // indicator on an installed app. Paired with the safe-area padding in
  // globals.css; without that pairing it clips content instead of filling.
  viewportFit: "cover",
  themeColor: PAGE_BG,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body
        className="bg-[#05070d] text-slate-100 antialiased"
        style={{ backgroundColor: PAGE_BG, backgroundImage: "none" }}
      >
        <PwaBridge />
        <AuthBridge />
        {children}
      </body>
    </html>
  );
}
