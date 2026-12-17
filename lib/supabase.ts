import { createClient } from "@supabase/supabase-js";

/**
 * Server client using the service-role key.
 *
 * This is the ONLY way the app touches the database. RLS is enabled with no anon
 * policies, so all reads and writes must run server-side through route handlers and
 * server components — that is the layer that knows the kickoff-time visibility rule.
 * See SPEC.md §5.
 *
 * Both values are intentionally NOT prefixed NEXT_PUBLIC_. Next.js inlines those at
 * BUILD time, while Vercel withholds "Secret"-typed variables until RUNTIME — the two
 * together silently compile to undefined. Server-only names avoid the collision and
 * keep the database URL out of the browser bundle where it never belonged.
 *
 * `cache: "no-store"` on every request is load-bearing. Next.js 14 caches fetch()
 * responses in route handlers that never call cookies() or headers() — which is
 * every cron route — and `dynamic = "force-dynamic"` does not override that. On
 * 2026-09-14 the reminder cron read a day-old `last_reminder_date` from that cache,
 * decided it hadn't run, and re-sent; the backup endpoint returned an empty
 * email_log that had eleven rows in it. A database client that can return stale
 * rows is not a database client.
 */
/** Transient conditions worth a second attempt on an idempotent read. */
const RETRY_STATUSES = new Set([401, 408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Retry an idempotent read that failed in a way that looks temporary.
 *
 * On 2026-12-17 the picks page started failing with "games: JWT issued at
 * future" — PostgREST rejecting the service-role key with a 401 because the
 * token's `iat` claim was ahead of the clock on whichever node answered. The
 * key is static, so this is clock skew on their side, and it hit some
 * requests and not others. One unlucky read out of the four a render makes
 * took the whole page down, which is why it felt random and why closing and
 * reopening the app "fixed" it.
 *
 * Only GET and HEAD are retried. A failed write is not safe to repeat blind:
 * the picks upsert is idempotent but the email_log and sync_log inserts are
 * not, and quietly double-logging a reminder is how this app sent Jess and
 * Kaitlyn three emails in September.
 *
 * A 401 is retried only when the body blames the JWT. A genuinely wrong key
 * should fail at once and loudly, not three times slowly.
 */
async function fetchWithRetry(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  const idempotent = method === "GET" || method === "HEAD";

  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(input, { ...init, cache: "no-store" });
    } catch (err) {
      if (!idempotent || attempt >= MAX_ATTEMPTS) throw err;
      await wait(60 * attempt);
      continue;
    }

    if (!idempotent || attempt >= MAX_ATTEMPTS || !RETRY_STATUSES.has(res.status)) {
      return res;
    }

    if (res.status === 401) {
      const body = await res.clone().text().catch(() => "");
      if (!/jwt/i.test(body)) return res;
    }

    console.warn(
      `[supabase] ${res.status} on attempt ${attempt}, retrying: ${new URL(String(input instanceof Request ? input.url : input)).pathname}`
    );
    await wait(60 * attempt);
  }
}

export function createServiceClient() {
  return createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
      auth: { persistSession: false },
      global: { fetch: fetchWithRetry },
    }
  );
}
