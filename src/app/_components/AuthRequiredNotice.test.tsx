// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthRequiredNotice } from "./AuthRequiredNotice";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("AuthRequiredNotice", () => {
  it("explains the lock and links to access setup", () => {
    act(() => root.render(<AuthRequiredNotice />));
    expect(host.textContent).toContain("Private tracking data is locked");
    expect(host.querySelector('a[href="/setup"]')?.textContent).toContain("Open access setup");
  });

  it("offers an optional retry action", () => {
    const retry = vi.fn();
    act(() => root.render(<AuthRequiredNotice onRetry={retry} />));
    act(() => host.querySelector("button")?.click());
    expect(retry).toHaveBeenCalledOnce();
  });
});
