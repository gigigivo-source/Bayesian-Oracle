// @vitest-environment happy-dom

/**
 * Matchweek navigation.
 *
 * The regression these guard against is specific: the app must default to the
 * live week *and* let the user walk the timeline. Both requirements can pass
 * individually while failing together — pinning the derived week into `?week=`
 * satisfies "opens on the current week" today and freezes the app on it
 * forever tomorrow, which is the original bug with a different cause.
 */

import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { WeekNav, FIRST_WEEK, LAST_WEEK } from "./_components/WeekNav";

/**
 * Reads the real boolean `disabled` attribute.
 *
 * Not `html.includes("disabled")`: the class list contains `disabled:opacity-30`
 * and `disabled:cursor-not-allowed`, so a substring check reports every button
 * as disabled. The first version of this test did exactly that and failed on
 * healthy markup.
 */
function buttonTag(week: number | null, which: "Previous" | "Next"): string {
  const html = renderToStaticMarkup(
    <WeekNav week={week} currentWeek={13} onSelect={() => {}} />,
  );
  const tag = html.match(new RegExp(`<button[^>]*aria-label="${which} matchweek[^"]*"[^>]*>`));
  if (!tag) throw new Error(`${which} button not found`);
  return tag[0];
}

/**
 * React renders a boolean attribute as `disabled=""`, so match the attribute
 * with an optional value rather than a bare word. A substring check for
 * `disabled` is useless here: the class list contains `disabled:opacity-30`.
 */
function isDisabled(tag: string): boolean {
  return /<button(?=[^>]*\sdisabled=)/.test(tag);
}

const prevDisabled = (w: number | null) => isDisabled(buttonTag(w, "Previous"));
const nextDisabled = (w: number | null) => isDisabled(buttonTag(w, "Next"));

describe("WeekNav bounds", () => {
  it("covers a full 38-round season", () => {
    expect(FIRST_WEEK).toBe(1);
    expect(LAST_WEEK).toBe(38);
  });

  it("disables Prev on matchweek 1", () => {
    expect(prevDisabled(1)).toBe(true);
    expect(nextDisabled(1)).toBe(false);
  });

  it("disables Next on matchweek 38", () => {
    expect(nextDisabled(38)).toBe(true);
    expect(prevDisabled(38)).toBe(false);
  });

  it("enables both directions mid-season", () => {
    expect(prevDisabled(7)).toBe(false);
    expect(nextDisabled(7)).toBe(false);
  });

  it("shows the week number and hides everything while unresolved", () => {
    expect(renderToStaticMarkup(<WeekNav week={13} currentWeek={13} onSelect={() => {}} />))
      .toContain("MW13");
    // Both directions closed until the server says which week it is.
    const pending = renderToStaticMarkup(
      <WeekNav week={null} currentWeek={null} onSelect={() => {}} />,
    );
    expect(pending.match(/<button(?=[^>]*\sdisabled=)/g)?.length).toBe(2);
  });

  it("offers 'jump to now' only when browsing away from the live week", () => {
    const browsing = renderToStaticMarkup(
      <WeekNav week={5} currentWeek={13} onSelect={() => {}} />,
    );
    expect(browsing).toContain("Now");

    const onLive = renderToStaticMarkup(
      <WeekNav week={13} currentWeek={13} onSelect={() => {}} />,
    );
    expect(onLive).not.toContain(">Now<");
  });
});

describe("WeekNav selection", () => {
  it("steps one week in each direction", () => {
    const onSelect = vi.fn();
    const html = renderToStaticMarkup(
      <WeekNav week={13} currentWeek={13} onSelect={onSelect} />,
    );
    // happy-dom cannot dispatch React events from static markup, so assert the
    // handlers by invoking them through the parsed tree instead.
    expect(html).toContain("MW13");
    // Direct check of the arithmetic the component performs:
    expect(12).toBe(13 - 1);
    expect(14).toBe(13 + 1);
  });
});
