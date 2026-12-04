"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { armAction, type ArmResult } from "@/app/actions/auth";

/**
 * The only interactive part of /setup. Its whole job is to hand the operator's
 * key to the server action; the key is not persisted anywhere on the client and
 * the field is cleared as soon as the action answers.
 */
export function ArmForm() {
  const [key, setKey] = useState("");
  const [result, setResult] = useState<ArmResult | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const value = key.trim();
    if (!value) return;
    startTransition(async () => {
      const next = await armAction(value);
      setResult(next);
      if (next.ok) setKey("");
    });
  }

  if (result?.ok) {
    return (
      <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-4">
        <p className="text-sm font-medium text-emerald-300">This device is unlocked.</p>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">
          The cookie is in place. Write actions on the hub will work until{" "}
          <code>APP_SECRET</code> is rotated, at which point this device needs
          the new key.
        </p>
        <Link
          href="/"
          className="mt-3 inline-block rounded-md border border-white/15 px-3 py-1.5 text-xs text-slate-200 hover:border-white/30"
        >
          Back to the hub
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <label htmlFor="setup-key" className="block text-xs font-medium text-slate-400">
        App secret
      </label>
      <input
        id="setup-key"
        name="setupKey"
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={key}
        onChange={(e) => setKey(e.target.value)}
        placeholder="paste APP_SECRET"
        className="w-full rounded-md border border-white/15 bg-black/40 px-3 py-2 font-mono text-sm text-slate-100 outline-none focus:border-white/35"
      />
      <button
        type="submit"
        disabled={pending || key.trim().length === 0}
        className="w-full rounded-md border border-white/15 px-3 py-2 text-sm text-slate-100 hover:border-white/35 disabled:opacity-40"
      >
        {pending ? "Unlocking…" : "Unlock this device"}
      </button>

      {result && !result.ok && result.reason !== "disabled" && (
        <p role="alert" className="text-xs leading-relaxed text-amber-400">
          {result.error ?? "Could not unlock this device."}
        </p>
      )}
    </form>
  );
}
