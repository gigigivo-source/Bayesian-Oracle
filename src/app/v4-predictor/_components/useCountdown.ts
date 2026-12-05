"use client";

/**
 * Countdown to the competition deadline.
 *
 * Renders nothing until mounted so the server and client agree (there is no
 * "now" during SSR). Returns `null` until then, and always `null` when no
 * deadline is configured — a wrong clock is worse than no clock.
 */

import { useEffect, useState } from "react";

export interface Remaining {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  /** Milliseconds left; negative once the deadline has passed. */
  ms: number;
  passed: boolean;
}

function split(ms: number): Remaining {
  const abs = Math.max(0, ms);
  const total = Math.floor(abs / 1000);
  return {
    days: Math.floor(total / 86400),
    hours: Math.floor((total % 86400) / 3600),
    minutes: Math.floor((total % 3600) / 60),
    seconds: total % 60,
    ms,
    passed: ms <= 0,
  };
}

export function useCountdown(deadlineIso: string | null): Remaining | null {
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    const firstTick = window.setTimeout(() => setNow(Date.now()), 0);
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearTimeout(firstTick);
      window.clearInterval(interval);
    };
  }, []);

  if (now === null || !deadlineIso) return null;
  const target = Date.parse(deadlineIso);
  if (!Number.isFinite(target)) return null;
  return split(target - now);
}

/** "2d 14:32:07" / "14:32:07" — the compact form both headers use. */
export function formatRemaining(r: Remaining): string {
  const clock = `${String(r.hours).padStart(2, "0")}:${String(r.minutes).padStart(2, "0")}:${String(r.seconds).padStart(2, "0")}`;
  return r.days > 0 ? `${r.days}d ${clock}` : clock;
}
