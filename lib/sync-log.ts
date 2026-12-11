import { createServiceClient } from "./supabase";

export type SyncTrigger = "cron" | "page" | "admin";

/**
 * How far past kickoff a game must be before "not final yet" stops being
 * normal and starts being evidence. The longest NFL games run a shade over
 * four hours; six is comfortably clear of overtime and a long weather delay.
 */
export const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * Games that kicked off long ago and that ESPN still has not marked final.
 *
 * This is the measurement the whole table exists for. Counted in the database
 * rather than in app memory so it is true of the pool as a whole, not just of
 * whatever week the caller happened to load.
 */
export async function countStaleGames(now = Date.now()): Promise<number | null> {
  try {
    const { count, error } = await createServiceClient()
      .from("games")
      .select("id", { count: "exact", head: true })
      .eq("is_final", false)
      .lt("kickoff_at", new Date(now - STALE_AFTER_MS).toISOString());
    if (error) return null;
    return count ?? null;
  } catch {
    return null;
  }
}

/**
 * Record a sync attempt. Never throws: logging must not be able to break a
 * sync, and the table may not exist yet on a database that hasn't had the
 * migration run. Same contract as logEmail.
 */
export async function logSync(entry: {
  trigger: SyncTrigger;
  season?: number | null;
  seasonType?: number | null;
  week?: number | null;
  gamesSynced?: number | null;
  staleGames?: number | null;
  ok: boolean;
  detail?: string | null;
}) {
  try {
    await createServiceClient().from("sync_log").insert({
      trigger: entry.trigger,
      season: entry.season ?? null,
      season_type: entry.seasonType ?? null,
      week: entry.week ?? null,
      games_synced: entry.gamesSynced ?? null,
      stale_games: entry.staleGames ?? null,
      ok: entry.ok,
      detail: entry.detail ?? null,
    });
  } catch (err) {
    console.error("[sync_log] could not write:", err);
  }
}
