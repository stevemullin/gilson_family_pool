"use client";

import { useEffect, useState } from "react";

/**
 * What a player sees when a render fails.
 *
 * There was no error boundary at all, so Next fell back to its bare default:
 * "Application error: a server-side exception has occurred", centred on an
 * empty page with nothing to tap. The only way out was to close the app and
 * reopen it — which is what the commissioner was doing, repeatedly.
 *
 * Getting out of it is fussier than it looks, and all three attempts were
 * tried against a real fault rather than reasoned about:
 *
 *   - `reset()`, which Next hands to every error boundary, re-renders from
 *     the RSC payload the client already holds. That payload is the failed
 *     one, so the page fails again instantly.
 *   - `router.refresh()` alongside it does not help either; the router cache
 *     still serves the errored payload.
 *   - `location.reload()` looked right and still came back to this page: the
 *     document came out of the browser cache rather than off the server.
 *
 * A plain anchor is what actually works — it is an ordinary navigation, so
 * the server renders the page fresh. Hence a link dressed as a button. It
 * costs nothing here because every pick is saved on the server the moment it
 * is tapped, so there is no client state worth preserving.
 *
 * This is the backstop, not the fix. lib/supabase.ts retries transient
 * failures before anybody reaches this page.
 */
export default function Error({
  error,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // Retry whatever actually failed. Falls back to the picks page, which is
  // also what the server renders this component with before hydration.
  const [here, setHere] = useState("/");

  useEffect(() => {
    setHere(window.location.pathname + window.location.search);
  }, []);

  useEffect(() => {
    // The message is stripped in production builds; the digest is not, and it
    // matches the digest column in error_log.
    console.error("[render failed]", error.digest ?? "", error.message);
  }, [error]);

  return (
    <main
      className="mx-auto flex max-w-[430px] flex-col items-center px-6 pt-20 text-center"
      style={{ paddingBottom: "calc(59px + env(safe-area-inset-bottom) + 16px)" }}
    >
      <p className="overline">Gilson Family Football Pool</p>

      <h1 className="display mt-3 text-[24px] font-bold">
        That didn&rsquo;t load.
      </h1>

      <p
        className="mt-2 text-[14px] leading-[1.5]"
        style={{ color: "var(--ink-secondary)" }}
      >
        Something went wrong on our end, not yours. Your picks are safe — they
        were saved the moment you tapped them.
      </p>

      <a
        href={here}
        className="display mt-6 inline-flex items-center justify-center rounded-full px-6 text-[15px] font-bold text-white no-underline"
        style={{ background: "var(--accent)", minHeight: 44, minWidth: 160 }}
      >
        Try again
      </a>

      <a
        href="/"
        className="mt-3 inline-flex items-center text-[13px] font-bold"
        style={{ color: "var(--accent)", minHeight: 44 }}
      >
        Back to my picks
      </a>

      {error.digest && (
        <p className="mt-6 text-[11px]" style={{ color: "var(--ink-tertiary)" }}>
          If it keeps happening, send Steve this code: {error.digest}
        </p>
      )}
    </main>
  );
}
