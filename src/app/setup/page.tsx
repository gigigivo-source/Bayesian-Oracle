import { ArmForm } from "./ArmForm";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Unlock this device",
  robots: { index: false, follow: false },
};

/**
 * One-time device setup for the write endpoints.
 *
 * Deliberately a plain page with no design-system imports: it is reached by
 * typing `/setup`, not by navigation, and it should render even if the hub is
 * broken — the same reasoning `src/app/error.tsx` uses.
 */
export default function SetupPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-6 py-16">
      <header className="space-y-2">
        <h1 className="text-xl font-semibold text-slate-100">Unlock this device</h1>
        <p className="text-sm leading-relaxed text-slate-400">
          The write endpoints are protected by an app secret. On localhost in
          development, this device is armed automatically. On production or
          another host, enter the key once here. The server exchanges it for an{" "}
          <code className="text-slate-300">httpOnly</code> cookie; the secret is
          never stored in the browser bundle.
        </p>
      </header>

      <ArmForm />

      <section className="space-y-3 border-t border-white/10 pt-5 text-xs leading-relaxed text-slate-500">
        <p>
          <strong className="text-slate-400">If there is no key field below:</strong>{" "}
          the server has no <code>APP_SECRET</code> configured, so the write
          endpoints are open outside production and locked in it. Set{" "}
          <code>APP_SECRET</code> and reload.
        </p>
        <p>
          <strong className="text-slate-400">If the key is rejected:</strong> check
          for a trailing newline in the pasted value — it is trimmed on both
          sides, but a secret pasted with quotes will not match.
        </p>
        <p>
          <strong className="text-slate-400">Cookie not sticking?</strong> In
          production the cookie is <code>Secure</code>, so it is only stored over
          HTTPS. Reach the app at its <code>https://</code> host, not a plain
          HTTP LAN address.
        </p>
      </section>
    </main>
  );
}
