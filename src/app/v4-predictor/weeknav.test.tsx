// @vitest-environment happy-dom

/**
 * Matchweek selector.
 *
 * The regression these guard against is specific: the app must default to the
 * live week *and* let the user walk the whole timeline. Both can pass
 * individually while failing together — pinning the derived week into `?week=`
 * satisfies "opens on the current week" today and freezes the app on it
 * forever tomorrow, which is the original bug with a different cause.
 */

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { WeekNav, FIRST_WEEK, LAST_WEEK, MATCHWEEKS } from "./_components/WeekNav";

function render(week: number | null, currentWeek: number | null = 13): string {
  return renderToStaticMarkup(
    <WeekNav week={week} currentWeek={currentWeek} onSelect={() => {}} />,
  );
}

/** All `<option value="N">` values in document order. */
function optionValues(html: string): string[] {
  return [...html.matchAll(/<option[^>]*value="([^"]*)"/g)].map((m) => m[1]);
}

/** The `selected=""` option's value, as a server render expresses it. */
function selectedValue(html: string): string | null {
  const m = html.match(/<option[^>]*value="([^"]*)"[^>]*\bselected=/);
  return m ? m[1] : null;
}

describe("WeekNav dropdown", () => {
  it("covers exactly MW1–MW38, no more and no less", () => {
    expect(FIRST_WEEK).toBe(1);
    expect(LAST_WEEK).toBe(38);
    expect(MATCHWEEKS).toHaveLength(38);
    const values = optionValues(render(13));
    expect(values[0]).toBe("1");
    expect(values[values.length - 1]).toBe("38");
    expect(values).toHaveLength(38);
  });

  it("marks the live week in its label", () => {
    const html = render(5, 13);
    expect(html).toContain("Matchweek 13 (current)");
    // ...and only once: every other option is a plain label.
    expect(html.match(/\(current\)/g)).toHaveLength(1);
  });

  it("selects the week it was given, not a hardcoded default", () => {
    // The original page hardcoded MW11; the selector must reflect the live one.
    expect(selectedValue(render(13))).toBe("13");
    expect(selectedValue(render(5))).toBe("5");
  });

  it("shows a placeholder option while the live week is unresolved", () => {
    // Null server state renders a blank option so the control is never blank
    // *and* never claims a week it does not know.
    const values = optionValues(render(null, null));
    expect(values[0]).toBe("");
    expect(values).toHaveLength(39);
  });

  it("offers 'jump to now' only when browsing away from the live week", () => {
    expect(render(5, 13)).toContain(">Now<");
    expect(render(13, 13)).not.toContain(">Now<");
    expect(render(13, null)).not.toContain(">Now<");
  });

  it("is labelled for assistive tech", () => {
    const html = render(13);
    expect(html).toContain('aria-label="Select matchweek"');
    expect(html).toContain("Select matchweek"); // sr-only label text
  });
});
