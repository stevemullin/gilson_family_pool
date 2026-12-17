import { createServiceClient } from "./supabase";

/**
 * The same hash Next.js uses to produce the "Digest:" line on its error page
 * (`string-hash`, djb2-xor, seeded 5381). Recomputing it here is the whole
 * point of this module: it turns a screenshot showing "Digest: 160841351"
 * into a row that carries the actual message and stack.
 *
 * Next hashes `message + stack`. If that ever stops matching, the row is
 * still recorded — only the cross-reference is lost.
 */
export function nextDigest(message: string, stack: string): string {
  let hash = 5381;
  let i = (message + stack).length;
  const s = message + stack;
  while (i) hash = (hash * 33) ^ s.charCodeAt(--i);
  return (hash >>> 0).toString();
}

/**
 * `redirect()` and `notFound()` work by throwing. So does Next's bail-out for
 * dynamic usage. None of them are faults, and logging them would bury the
 * real thing in noise — every logged-out render throws a NEXT_REDIRECT.
 */
export function isControlFlowError(err: unknown): boolean {
  const digest = (err as { digest?: unknown } | null)?.digest;
  if (typeof digest !== "string") return false;
  return (
    digest.startsWith("NEXT_REDIRECT") ||
    digest === "NEXT_NOT_FOUND" ||
    digest.startsWith("DYNAMIC_SERVER_USAGE")
  );
}

/**
 * Record a server exception. Never throws, and never swallows the original —
 * callers rethrow so Next still shows its error page. Failing to log must not
 * be able to turn one broken render into two.
 */
export async function captureError(
  route: string,
  err: unknown,
  extra?: { memberId?: string | null; detail?: string | null }
): Promise<void> {
  if (isControlFlowError(err)) return;
  try {
    const e = err as { message?: unknown; stack?: unknown };
    const message = typeof e?.message === "string" ? e.message : String(err);
    const stack = typeof e?.stack === "string" ? e.stack : "";

    console.error(`[error_log] ${route}: ${message}`);

    await createServiceClient()
      .from("error_log")
      .insert({
        digest: nextDigest(message, stack),
        route,
        message: message.slice(0, 2000),
        stack: stack.slice(0, 8000),
        member_id: extra?.memberId ?? null,
        detail: extra?.detail ?? null,
      });
  } catch (loggingFailed) {
    // The database is the most likely thing to have broken in the first
    // place, so this is expected to fail sometimes. Vercel's log still has it.
    console.error("[error_log] could not write:", loggingFailed);
  }
}

/**
 * Wrap a page render so a failure is recorded before Next takes over.
 *
 * This catches failures in the page's own async body — the data loading,
 * which is where every throw in this app lives. An exception raised while
 * React renders the returned tree happens after this resolves and is not
 * caught here; app/error.tsx is what covers that for the player.
 */
export async function guard<T>(route: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    await captureError(route, err);
    throw err;
  }
}
