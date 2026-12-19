// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import Home from "./page";

const HOME_TOP_FIVE = [
  ["eng.1", "Premier League"],
  ["esp.1", "LaLiga"],
  ["ger.1", "Bundesliga"],
  ["ita.1", "Serie A"],
  ["fra.1", "Ligue 1"],
] as const;

const { push } = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("main menu navigation", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    push.mockReset();
    vi.unstubAllGlobals();
  });

  const renderHome = async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Home />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const openMenu = async () => {
      const menuButton = container.querySelector<HTMLButtonElement>('button[aria-label="Menu"]');
      expect(menuButton).not.toBeNull();
      await act(async () => {
        menuButton?.click();
      });
    };

    return { container, root, openMenu };
  };

  const stubFetch = () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ featured: [], extra: [], live: [], liveCount: 0 }),
    } as Response)));
  };

  it("navigates to ranking mode performance when its menu item is clicked", async () => {
    stubFetch();

    const { container, root, openMenu } = await renderHome();

    await openMenu();

    const rankingModeItem = [...container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
      .find((button) => button.textContent?.includes("Ranking Mode Performance"));
    expect(rankingModeItem).toBeDefined();

    await act(async () => {
      rankingModeItem?.click();
    });

    expect(push).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledWith("/performance/modes");
    expect(container.querySelector('[role="menu"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("navigates to tennis predictions when its menu item is clicked", async () => {
    stubFetch();

    const { container, root, openMenu } = await renderHome();

    await openMenu();

    const tennisItem = [...container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
      .find((button) => button.textContent?.includes("Tennis Predictions"));
    expect(tennisItem).toBeDefined();

    await act(async () => {
      tennisItem?.click();
    });

    expect(push).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledWith("/tennis");
    expect(container.querySelector('[role="menu"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});

/**
 * Regression guard for React error #310 — "Rendered more hooks than during the
 * previous render".
 *
 * The Top feed skipped its two `useMemo` calls while `/api/top` was still in
 * flight (`if (!data) return <LoadingGrid/>` sat above them), so the very
 * moment the fetch resolved the component rendered MORE hooks than the previous
 * render and React crashed the tab. With ESPN down, `/api/top` resolves to an
 * empty payload — the exact shape that used to fire the mismatch.
 */
describe("home feed hook order", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderWith = async (
    Component: () => React.JSX.Element,
    fetchImpl: (input?: RequestInfo | URL) => Promise<Response>,
  ) => {
    vi.stubGlobal("fetch", vi.fn(fetchImpl));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Component />);
    });
    // Flush the in-flight /api/top promise so the post-load render happens.
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    return { container, root };
  };

  const renderHome = (fetchImpl: () => Promise<Response>) => renderWith(Home, fetchImpl);

  const emptyTop = async () =>
    ({
      ok: true,
      json: async () => ({ featured: [], extra: [], live: [], liveCount: 0 }),
    } as Response);

  it("pins the home page and content stacking layer to solid #05070d", async () => {
    const { container, root } = await renderHome(emptyTop);
    const page = container.firstElementChild as HTMLElement;
    const pageColor = page.style.backgroundColor.replaceAll(" ", "").toLowerCase();

    expect(page.className).toContain("bg-[#05070d]");
    expect(["#05070d", "rgb(5,7,13)"]).toContain(pageColor);
    expect(page.style.backgroundImage).toBe("none");

    const contentLayer = page.firstElementChild as HTMLElement;
    const contentColor = contentLayer.style.backgroundColor.replaceAll(" ", "").toLowerCase();
    expect(contentLayer.className).toContain("bg-[#05070d]");
    expect(contentLayer.className).toContain("z-10");
    expect(["#05070d", "rgb(5,7,13)"]).toContain(contentColor);
    expect(contentLayer.style.backgroundImage).toBe("none");

    await act(async () => {
      root.unmount();
    });
  });

  it("renders an empty top feed without a hook-order crash", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container, root } = await renderHome(emptyTop);

    const hookErrors = errors.mock.calls
      .map((call) => call.map(String).join(" "))
      .filter((line) => /hooks|#310|error boundary/i.test(line));
    expect(hookErrors).toEqual([]);
    expect(container.textContent).toContain("No matches available right now");

    await act(async () => {
      root.unmount();
    });
  });

  it("shows a retry state when the feed request outright fails", async () => {
    vi.resetModules();
    const { default: FreshHome } = await import("./page");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container, root } = await renderWith(FreshHome, async () => {
      throw new TypeError("fetch failed");
    });

    const hookErrors = errors.mock.calls
      .map((call) => call.map(String).join(" "))
      .filter((line) => /hooks|#310|error boundary/i.test(line));
    expect(hookErrors).toEqual([]);
    expect(container.textContent).toContain("Top Feed is temporarily unavailable");
    expect(container.querySelector('button[type="button"]')?.textContent).toContain("Retry Top Feed");

    await act(async () => {
      root.unmount();
    });
  });

  it("normalizes incomplete blocks and retries malformed top-level payloads", async () => {
    vi.resetModules();
    const { default: FreshHome } = await import("./page");
    let topCalls = 0;
    const { container, root } = await renderWith(FreshHome, async (input) => {
      if (String(input) !== "/api/top") {
        return { ok: true, json: async () => ({ picks: [] }) } as Response;
      }
      topCalls += 1;
      return {
        ok: true,
        json: async () => topCalls === 1
          ? { featured: null, extra: [] }
          : { featured: [{ slug: "eng.1", label: "Premier League" }], extra: [] },
      } as Response;
    });

    expect(container.textContent).toContain("Top Feed is temporarily unavailable");
    const retryButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Retry Top Feed"));
    expect(retryButton).toBeDefined();

    await act(async () => {
      retryButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(topCalls).toBe(2);
    expect(container.textContent).not.toContain("Top Feed is temporarily unavailable");
    expect(container.textContent).toContain("No matches available right now");

    await act(async () => {
      root.unmount();
    });
  });

  it("renders the European top five sections and league filters in the requested order", async () => {
    vi.resetModules();
    const { default: FreshHome } = await import("./page");
    const team = (name: string, side: "home" | "away") => ({
      id: `${side}-${name}`,
      name,
      shortName: name,
      abbrev: name.slice(0, 3).toUpperCase(),
      logo: null,
      color: null,
      score: null,
      homeAway: side,
    });
    const block = (slug: string, label: string, date: string) => {
      const fixture = {
        id: `${slug}-fixture`,
        leagueSlug: slug,
        leagueName: label,
        date,
        state: "pre",
        statusDetail: "Scheduled",
        venue: null,
        home: team(`${label} Home`, "home"),
        away: team(`${label} Away`, "away"),
        neutralSite: false,
        odds: null,
      };
      return { slug, label, fixtures: [fixture], upcoming: [fixture], results: [] };
    };
    const featured = [
      block("unknown.99", "Unlisted League", "2026-12-05T01:00:00Z"),
      block("uefa.europa", "Europa League", "2026-12-05T22:00:00Z"),
      block("eng.1", "Premier League", "2026-12-05T20:00:00Z"),
      block("esp.1", "LaLiga", "2026-12-05T18:00:00Z"),
      block("ita.1", "Serie A", "2026-12-05T08:00:00Z"),
      block("fra.1", "Ligue 1", "2026-12-05T06:00:00Z"),
      block("ger.1", "Bundesliga", "2026-12-05T04:00:00Z"),
      block("eng.2", "Championship", "2026-12-05T10:00:00Z"),
      block("ned.1", "Eredivisie", "2026-12-05T12:00:00Z"),
      block("uefa.champions", "Champions League", "2026-12-05T09:00:00Z"),
      block("uefa.europa.conf", "Conference League", "2026-12-05T14:00:00Z"),
      block("bra.1", "Brasileirão", "2026-12-05T11:00:00Z"),
    ];
    const { container, root } = await renderWith(FreshHome, async (input) => {
      if (String(input) !== "/api/top") {
        return { ok: true, json: async () => ({ picks: [] }) } as Response;
      }
      return {
        ok: true,
        json: async () => ({ featured, extra: [], live: [], liveCount: 0 }),
      } as Response;
    });

    const sectionOrder = [...container.querySelectorAll<HTMLElement>('section[id^="league-sec-"]')]
      .map((section) => section.id.replace("league-sec-", ""));
    expect(sectionOrder).toEqual([
      "eng.1",
      "esp.1",
      "ger.1",
      "ita.1",
      "fra.1",
      "uefa.champions",
      "eng.2",
      "uefa.europa.conf",
      "uefa.europa",
      "bra.1",
      "ned.1",
      "unknown.99",
    ]);
    const topFiveLabels = ["Premier League", "LaLiga", "Bundesliga", "Serie A", "Ligue 1"];
    const pillOrder = [...container.querySelectorAll("button")]
      .map((button) => button.textContent?.trim() ?? "")
      .filter((label) => topFiveLabels.includes(label));
    expect(pillOrder.slice(0, 5)).toEqual(topFiveLabels);

    await act(async () => {
      root.unmount();
    });
  });

  it("still renders fixtures when the feed returns data", async () => {
    // The Top feed keeps a module-level 20 s response cache; earlier cases in
    // this file already filled it with an empty payload. Reset the module
    // registry so this case starts from a genuinely cold cache.
    vi.resetModules();
    const { default: FreshHome } = await import("./page");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const team = (name: string, side: "home" | "away") => ({
      id: `${side}-${name}`,
      name,
      shortName: name,
      abbrev: name.slice(0, 3).toUpperCase(),
      logo: null,
      color: null,
      score: null,
      homeAway: side,
    });
    const fixture = {
      id: "1",
      leagueSlug: "eng.1",
      leagueName: "Premier League",
      date: new Date(Date.now() + 3_600_000).toISOString(),
      state: "pre",
      statusDetail: "Scheduled",
      venue: null,
      home: team("Arsenal", "home"),
      away: team("Chelsea", "away"),
      neutralSite: false,
      odds: null,
    };
    const { container, root } = await renderWith(FreshHome, async () => ({
      ok: true,
      json: async () => ({
        featured: [{
          slug: "eng.1",
          label: "Premier League",
          fixtures: [fixture],
          upcoming: [fixture],
          results: [],
        }],
        extra: [],
        live: [],
        liveCount: 0,
      }),
    } as Response));

    const hookErrors = errors.mock.calls
      .map((call) => call.map(String).join(" "))
      .filter((line) => /hooks|#310|error boundary/i.test(line));
    expect(hookErrors).toEqual([]);
    expect(container.textContent).toContain("Arsenal");

    await act(async () => {
      root.unmount();
    });
  });
});

describe("home page server-to-client hydration", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hydrates the server-rendered European league pills in the same top-five order", async () => {
    vi.resetModules();
    const { default: FreshHome } = await import("./page");
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ featured: [], extra: [], live: [], liveCount: 0 }),
    } as Response)));

    // Render actual Home markup as the server would, then hydrate that exact DOM
    // with the client component. A createRoot-only test cannot catch this class
    // of server/client first-render mismatch.
    const serverMarkup = renderToString(<FreshHome />);
    const container = document.createElement("div");
    container.innerHTML = serverMarkup;
    document.body.appendChild(container);

    const readTopFive = () =>
      [...container.querySelectorAll<HTMLButtonElement>("[data-home-league-pill]")]
        .slice(0, HOME_TOP_FIVE.length)
        .map((button) => [button.dataset.leagueSlug, button.textContent?.trim()]);

    expect(readTopFive()).toEqual(HOME_TOP_FIVE);

    const recoverableErrors: unknown[] = [];
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(container, <FreshHome />, {
        onRecoverableError: (error) => recoverableErrors.push(error),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(readTopFive()).toEqual(HOME_TOP_FIVE);
    expect(recoverableErrors).toEqual([]);

    await act(async () => {
      root?.unmount();
    });
  });
});
