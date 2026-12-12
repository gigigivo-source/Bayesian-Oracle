import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/apiAuth", () => ({
  requireAppAuth: vi.fn(() => null),
}));

import { POST } from "./route";

const endpointEnv = "ORACLE_SOURCE_FOTMOB_LIVE_API_URL";
const tokenEnv = "ORACLE_SOURCE_FOTMOB_LIVE_API_TOKEN";
const params = { params: Promise.resolve({ sourceId: "fotmob-live-api" }) };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function request(body: unknown): Request {
  return new Request("https://oracle.example.test/api/stats/sources/fotmob-live-api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/stats/sources/{sourceId}", () => {
  it("uses the canonical handler and reports an unset endpoint without dialing", async () => {
    vi.stubEnv(endpointEnv, "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await POST(request({ feed: "match-context", query: { event_id: "123" } }), params);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      status: "not-configured",
      source_id: "fotmob-live-api",
      required_env: endpointEnv,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("dispatches a configured source through its normalized feed handler", async () => {
    vi.stubEnv(endpointEnv, "https://sidecar.example.test/fotmob");
    vi.stubEnv(tokenEnv, "sidecar-secret");
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        source_id: body.source_id,
        feed: body.feed,
        data: { source: "fotmob", match: "resolved" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await POST(request({
      feed: "match-context",
      query: { league: "eng.1", event_id: "123" },
    }), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      status: "ok",
      source_id: "fotmob-live-api",
      feed: "match-context",
      data: { source: "fotmob", match: "resolved" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://sidecar.example.test/fotmob");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sidecar-secret");
    expect(String(url)).not.toContain("sidecar-secret");
  });

  it("rejects unsupported feeds before any source request", async () => {
    vi.stubEnv(endpointEnv, "https://sidecar.example.test/fotmob");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await POST(request({ feed: "standings" }), params);
    expect(response.status).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
