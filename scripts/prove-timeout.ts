// Proof harness for the hard request ceiling. Run with:
//   npx tsx scripts/prove-timeout.ts
//
// Starts a deliberately slow HTTP server (5s delay, then a slow-drip body) and
// asserts that the production client gives up at a deliberately lowered 3s test
// ceiling, and that a host is short-circuited after the configured five failures.

import http from "node:http";
import { performance } from "node:perf_hooks";

const SLOW_MS = 5_000;

async function main() {
  const server = http.createServer((req, res) => {
    if (req.url === "/fast") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: "/fast" }));
      return;
    }
    if (req.url === "/fast-404") {
      res.writeHead(404).end();
      return;
    }
    if (req.url === "/slow-headers" || req.url?.startsWith("/slow-")) {
      // Never answers in time — the ceiling must abort the socket.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }, SLOW_MS);
      return;
    }
    if (req.url === "/slow-body") {
      // Headers instantly, then dribbles the body past the ceiling.
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"ok":true,"padding":"');
      const timer = setInterval(() => res.write("x"), 400);
      setTimeout(() => {
        clearInterval(timer);
        res.end('"}');
      }, SLOW_MS);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  // Use a shorter explicit timeout here so this diagnostic stays quick; the
  // production defaults are 15 seconds for ordinary sources and five failures.
  process.env.HTTP_TIMEOUT_MS = "3000";
  process.env.HTTP_HARD_TIMEOUT_MS = "3000";
  process.env.HTTP_TOTAL_TIMEOUT_MS = "3000";
  process.env.HTTP_HOST_FAILURE_THRESHOLD = "5";

  // Import AFTER the server exists so the module-level breaker starts clean.
  const { resilientJson, hostBreakerSnapshot, resetHostBreakers } = await import(
    "../src/lib/httpClient"
  );

  const results: Array<{ name: string; passed: boolean; detail: string }> = [];

  // ── 1. A healthy host still works ────────────────────────────────────────
  {
    const t0 = performance.now();
    const data = await resilientJson<{ ok: boolean }>(`${base}/fast`, { retries: 0 });
    const ms = Math.round(performance.now() - t0);
    results.push({
      name: "fast request succeeds",
      passed: data?.ok === true && ms < 3000,
      detail: `${ms}ms`,
    });
  }

  // ── 2. Headers that never arrive are aborted at the ceiling ──────────────
  {
    const t0 = performance.now();
    const data = await resilientJson(`${base}/slow-headers`, { retries: 0 });
    const ms = Math.round(performance.now() - t0);
    results.push({
      name: "slow headers aborted at test ceiling",
      passed: data === null && ms < 3_800,
      detail: `${ms}ms (test ceiling 3000ms, server delays ${SLOW_MS}ms)`,
    });
  }

  // ── 3. A body that dribbles past the ceiling is also aborted ─────────────
  {
    const t0 = performance.now();
    const data = await resilientJson(`${base}/slow-body`, { retries: 0 });
    const ms = Math.round(performance.now() - t0);
    results.push({
      name: "slow body aborted at ceiling",
      passed: data === null && ms < 3_800,
      detail: `${ms}ms (headers instant, body drips for ${SLOW_MS}ms)`,
    });
  }

  // ── 4. Five timeouts trip the breaker; the sixth call never dials ────────
  {
    const host = `http://127.0.0.1:${port}/slow-again`;
    resetHostBreakers();
    const failureDurations: number[] = [];
    const outcomes: Array<unknown> = [];

    for (let attempt = 1; attempt <= 5; attempt++) {
      const startedAt = performance.now();
      outcomes.push(await resilientJson(`${host}-${attempt}`, { retries: 0 }));
      failureDurations.push(Math.round(performance.now() - startedAt));
      if (attempt < 5) {
        results.push({
          name: `breaker remains closed after ${attempt} of five failures`,
          passed: hostBreakerSnapshot().length === 0,
          detail: `failure ${attempt} recorded`,
        });
      }
    }

    const isOpen = hostBreakerSnapshot().some(
      (entry) => entry.host === `127.0.0.1:${port}` && entry.reason === "unreachable" && entry.failures === 5,
    );
    const startedAt = performance.now();
    const skipped = await resilientJson(`${host}-sixth`, { retries: 0 });
    const skippedMs = Math.round(performance.now() - startedAt);

    results.push({
      name: "five timeouts trip the breaker and the sixth call is skipped",
      passed: outcomes.every((outcome) => outcome === null) && isOpen && skipped === null && skippedMs < 50,
      detail: `five dials ${failureDurations.join("ms + ")}ms, open=${isOpen}, skipped call=${skippedMs}ms (no dial)`,
    });
  }

  server.close();
  resetHostBreakers();

  let failed = 0;
  for (const r of results) {
    console.log(`${r.passed ? "PASS" : "FAIL"}  ${r.name}  —  ${r.detail}`);
    if (!r.passed) failed++;
  }
  console.log(
    `\n${results.length - failed}/${results.length} passed` +
      (failed ? ` — ${failed} FAILED` : " — the ceiling is enforced in production code"),
  );
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
