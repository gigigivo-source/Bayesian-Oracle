"use client";

// ĞIGI GIVØ — Root error boundary.
//
// Without this file, an uncaught render error in ANY route replaced the whole
// app with a blank white page and no way back. Next.js only reaches this file
// for errors thrown below the root layout that no nested boundary caught, so it
// is the last line of defence rather than the first — the per-route boundaries
// added alongside it handle the common case with a smaller blast radius.
//
// The theme values are hard-coded rather than imported from `_components/design`
// on purpose: this component must not depend on any module that could itself
// fail to load while the tree is already broken.
//
// Rollback: delete this file. Error handling returns to the Next.js default.

import Link from "next/link";
import { useEffect } from "react";

const PAGE_BG = "#05070d";
const ACCENT = "#F59E0B";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Surface to the console so the failure is diagnosable even when the DB
    // logger is unreachable (which is often the reason we are here).
    console.error("[GlobalError]", error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: PAGE_BG,
          color: "#e2e8f0",
          fontFamily:
            "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
          padding: "24px",
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            maxWidth: "440px",
            width: "100%",
            textAlign: "center",
            border: "1px solid rgba(245,158,11,0.28)",
            background: "rgba(255,255,255,0.03)",
            borderRadius: "16px",
            padding: "32px 24px",
          }}
        >
          <div style={{ fontSize: "30px", lineHeight: 1, marginBottom: "14px" }}>
            ⚠️
          </div>

          <h1
            style={{
              margin: "0 0 10px",
              fontSize: "17px",
              fontWeight: 800,
              letterSpacing: "0.02em",
              color: ACCENT,
            }}
          >
            Something went wrong
          </h1>

          <p
            style={{
              margin: "0 0 20px",
              fontSize: "13px",
              lineHeight: 1.55,
              color: "#94a3b8",
            }}
          >
            The page failed to render. This is a bug in the app, not something
            you did. You can retry, or go back to the hub.
          </p>

          {error.message ? (
            <p
              style={{
                margin: "0 0 20px",
                padding: "10px 12px",
                borderRadius: "8px",
                background: "rgba(0,0,0,0.45)",
                border: "1px solid rgba(255,255,255,0.07)",
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: "11px",
                color: "#cbd5e1",
                overflowWrap: "anywhere",
                textAlign: "left",
              }}
            >
              {error.message}
              {error.digest ? (
                <span style={{ display: "block", marginTop: "6px", color: "#64748b" }}>
                  digest: {error.digest}
                </span>
              ) : null}
            </p>
          ) : null}

          <div
            style={{
              display: "flex",
              gap: "10px",
              justifyContent: "center",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              onClick={reset}
              style={{
                padding: "10px 18px",
                borderRadius: "10px",
                border: "1px solid rgba(245,158,11,0.45)",
                background: "rgba(245,158,11,0.14)",
                color: ACCENT,
                fontSize: "13px",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Try again
            </button>

            <Link
              href="/"
              style={{
                padding: "10px 18px",
                borderRadius: "10px",
                border: "1px solid rgba(255,255,255,0.12)",
                background: "transparent",
                color: "#cbd5e1",
                fontSize: "13px",
                fontWeight: 700,
                textDecoration: "none",
                display: "inline-block",
              }}
            >
              Back to hub
            </Link>
          </div>
        </div>
      </body>
    </html>
  );
}
