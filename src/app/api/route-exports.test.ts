/**
 * Guards a failure mode that cost a production build: a Next.js `route.ts` may
 * only export HTTP handlers and route-segment config. Anything else is rejected
 * by Next's generated route validator with:
 *
 *     "deriveWeek" is not a valid Route export field.
 *
 * Why this needs its own test rather than relying on `tsc`:
 *
 *   · `tsc --noEmit` on a clean checkout passes. The validator lives in
 *     `.next/types/**`, which is *generated during a build*. Without a prior
 *     build, `tsc` checks the source but never checks the route contract.
 *   · Turbopack and webpack disagree. `next build` (Turbopack, the default in
 *     Next 16) does **not** run the route-export validator — it compiled the
 *     offending route successfully. `next build --webpack` did run it and
 *     failed. So a green default build proves nothing about this rule.
 *
 * This test imports no Next internals; it reads each route file's top-level
 * exports with a regex and compares against the allowlist. That is deliberately
 * blunt: it cannot produce a false negative on the case that actually broke.
 */

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const APP_DIR = join(process.cwd(), "src", "app");

/** Exports Next permits from a route file. */
const ALLOWED = new Set([
  // HTTP methods
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  // Route segment config
  "dynamic",
  "dynamicParams",
  "revalidate",
  "fetchCache",
  "runtime",
  "preferredRegion",
  "maxDuration",
  "generateStaticParams",
  // Metadata routes use their own exports; not present in route.ts files.
]);

function findRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...findRouteFiles(full));
    else if (entry === "route.ts" || entry === "route.tsx") out.push(full);
  }
  return out;
}

/**
 * Top-level **value** exports, ignoring comments.
 *
 * Type-only exports (`export type`, `export interface`) are deliberately
 * excluded: they are erased before the route validator runs, so Next accepts
 * them. Several existing routes export response interfaces and build fine.
 * Flagging those would make this test cry wolf and get deleted.
 */
function exportedNames(source: string): string[] {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "") // block comments
    .replace(/^\s*\/\/.*$/gm, ""); // line comments

  const names = new Set<string>();

  // export const|let|var|function|async function|class|enum NAME
  // (type and interface omitted on purpose — see the note above)
  for (const m of stripped.matchAll(
    /^\s*export\s+(?:declare\s+)?(?:const|let|var|function|async\s+function|class|enum)\s+([A-Za-z_$][\w$]*)/gm,
  )) {
    names.add(m[1]);
  }

  // export { a, b as c } and export type { T }
  for (const m of stripped.matchAll(/^\s*export\s*(type\s+)?\{([^}]*)\}/gm)) {
    // A wholesale `export type { ... }` re-exports only types.
    if (m[1]) continue;
    for (const part of m[2].split(",")) {
      // `export { type Foo }` is also type-only.
      if (/^\s*type\b/.test(part)) continue;
      const cleaned = part.trim().replace(/\btype\b\s+/, "");
      if (!cleaned) continue;
      const asMatch = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      names.add(asMatch ? asMatch[1] : cleaned);
    }
  }

  // export default ...
  if (/^\s*export\s+default\b/m.test(stripped)) names.add("default");

  return [...names];
}

describe("Next.js route files export only permitted fields", () => {
  const routes = findRouteFiles(APP_DIR);

  it("finds the route files it is meant to be checking", () => {
    // A silent glob failure would make this whole suite vacuous.
    expect(routes.length).toBeGreaterThan(50);
  });

  it.each(routes.map((f) => [relative(process.cwd(), f), f]))(
    "%s",
    (_label, file) => {
      const names = exportedNames(readFileSync(file, "utf8"));
      const illegal = names.filter((n) => !ALLOWED.has(n));
      expect(
        illegal,
        `${relative(process.cwd(), file)} exports ${illegal.join(", ")} — ` +
          `a route.ts may only export HTTP handlers and route config. ` +
          `Move helpers into src/lib and import them.`,
      ).toEqual([]);
    },
  );
});
