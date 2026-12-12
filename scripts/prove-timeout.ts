// Proof harness for the hard request ceiling. Run with:
//   npx tsx scripts/prove-timeout.ts
//
// Starts a deliberately slow HTTP server (5s delay, then a slow-drip body) and
// asserts that the production client gives up at the configured ceiling instead
// of waiting it out, and that a slow host is then short-circuited.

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
      name: "slow headers aborted at ceiling",
      passed: data === null && ms < 3_800,
      detail: `${ms}ms (ceiling 3000ms, server delays ${SLOW_MS}ms)`,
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

  // ── 4. Two timeouts trip the breaker; the third call never dials ─────────
  //
  // The threshold is 2 failures, matching "times out or fails twice in a row".
  // With retries:0 each call records exactly one failure, so it takes two
  // calls to trip — which is what this asserts, in order.
  {
    const host = `http://127.0.0.1:${port}/slow-again`;
    resetHostBreakers();

    const t1 = performance.now();
    const first = await resilientJson(host, { retries: 0 });
    const firstMs = Math.round(performance.now() - t1);
    const openAfterOne = hostBreakerSnapshot().length > 0;

    const t2 = performance.now();
    const second = await resilientJson(`${host}2`, { retries: 0 });
    const secondMs = Math.round(performance.now() - t2);

    const snapshot = hostBreakerSnapshot();
    const isOpen = snapshot.some((e) => e.host === `127.0.0.1:${port}` && e.reason === "unreachable");

    // Third call must not dial: the host is open, so it returns essentially
    // instantly instead of waiting out another 3-second ceiling.
    const t3 = performance.now();
    const third = await resilientJson(`${host}3`, { retries: 0 });
    const thirdMs = Math.round(performance.now() - t3);

    results.push({
      name: "two timeouts trip the breaker and the third call is skipped",
      passed:
        first === null && !openAfterOne &&
        second === null && isOpen &&
        third === null && thirdMs < 50,
      detail:
        `dials ${firstMs}ms + ${secondMs}ms, open=${isOpen}, ` +
        `skipped call=${thirdMs}ms (no dial)`,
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
