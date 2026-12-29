import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ check: vi.fn() }));

vi.mock("@/lib/v8-causal-snapshot/quoteCheck", () => ({
  checkV8SnapshotQuotes: state.check,
}));

import { POST } from "./route";

function request(body: unknown): Request {
  return new Request("http://localhost/api/v8-predictor/quote-check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/v8-predictor/quote-check", () => {
  beforeEach(() => {
    state.check.mockReset();
  });

  it("rejects malformed JSON and non-object bodies", async () => {
    expect((await POST(request("{"))).status).toBe(400);
    expect((await POST(request(null))).status).toBe(400);
    expect(state.check).not.toHaveBeenCalled();
  });

  it("rejects missing, duplicate, non-string, and oversized fixture lists", async () => {
    const invalid = [
      { snapshotId: "1" },
      { snapshotId: "1", fixtureIds: [] },
      { snapshotId: "1", fixtureIds: ["a", "a"] },
      { snapshotId: "1", fixtureIds: ["a", 2] },
      { snapshotId: "1", fixtureIds: Array.from({ length: 21 }, (_, i) => `f${i}`) },
      { snapshotId: "", fixtureIds: ["a"] },
    ];
    for (const body of invalid) {
      expect((await POST(request(body))).status).toBe(400);
    }
    expect(state.check).not.toHaveBeenCalled();
  });

  it("trims identifiers and returns the server-side quote checks", async () => {
    state.check.mockResolvedValue({
      status: "ok",
      snapshotId: "1",
      checks: [{ fixtureId: "fixture-1", status: "current" }],
    });
    const response = await POST(request({ snapshotId: " 1 ", fixtureIds: [" fixture-1 "] }));
    expect(response.status).toBe(200);
    expect(state.check).toHaveBeenCalledWith("1", ["fixture-1"]);
    expect(await response.json()).toMatchObject({ status: "ok" });
  });

  it("maps missing snapshots and store failures to explicit HTTP errors", async () => {
    state.check.mockResolvedValueOnce({ status: "not_found", snapshotId: "1" });
    expect((await POST(request({ snapshotId: "1", fixtureIds: ["a"] }))).status).toBe(404);
    state.check.mockRejectedValueOnce(new Error("database unavailable"));
    expect((await POST(request({ snapshotId: "1", fixtureIds: ["a"] }))).status).toBe(503);
  });
});
