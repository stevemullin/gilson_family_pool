/**
 * What a tab tap paints while the server reads the season.
 *
 * Deliberately not a spinner. The footer bar is reproduced at its exact
 * height so the real page doesn't shift when it arrives, and the card stack
 * is roughly the shape of every screen in the app, so the swap reads as the
 * same page filling in rather than a different one replacing it.
 */
export default function PageSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <>
      <main
        className="mx-auto max-w-[430px] px-4 pt-5"
        style={{ paddingBottom: "calc(59px + env(safe-area-inset-bottom) + 16px)" }}
        aria-busy="true"
        aria-live="polite"
      >
        <span className="sr-only">Loading…</span>

        {/* Week header: title, then the record pill. */}
        <div className="flex flex-col items-center gap-2">
          <div className="skeleton" style={{ height: 22, width: 132 }} />
          <div className="skeleton" style={{ height: 15, width: 92, borderRadius: 99 }} />
        </div>

        <div className="mt-5 flex flex-col gap-2">
          {Array.from({ length: rows }, (_, i) => (
            <div
              key={i}
              className="skeleton"
              style={{ height: 62, borderRadius: "var(--radius-card)" }}
            />
          ))}
        </div>
      </main>

      {/* Placeholder for the real tab bar, same height so nothing jumps. */}
      <div
        aria-hidden
        style={{
          position: "fixed",
          left: 0,
          right: 0,
          bottom: 0,
          height: "calc(59px + env(safe-area-inset-bottom))",
          background: "var(--card)",
          borderTop: "1px solid var(--card-border)",
          zIndex: 20,
        }}
      />
    </>
  );
}
