import { createServiceClient } from "./supabase";
import type { Game } from "./types";

export interface SeasonMember {
  id: string;
  name: string;
  bought_in: boolean;
}

/**
 * The pick columns every view actually reads.
 *
 * `picks` is the one table that grows all season, and it is read in full on
 * every render, so its row width is on the critical path. `select *` was also
 * shipping `overridden_at` and `updated_at`, which nothing renders.
 */
export interface SeasonPick {
  id: string;
  member_id: string;
  game_id: string;
  picked_abbr: string;
  overridden_by: string | null;
}

/** Everything a page needs, fetched once. */
export interface SeasonData {
  season: number;
  seasonType: number;
  games: Game[];
  picks: SeasonPick[];
  members: SeasonMember[];
}

const PAGE = 1000;

/**
 * Read a whole table, in pages.
 *
 * PostgREST answers an unbounded select with at most 1000 rows and says
 * nothing about the rest. The pool crossed that line at 1099 picks, and the
 * app quietly stopped seeing the newest ones — picks saved, then vanished on
 * reload, and scoring and backups were being computed from a truncated set.
 * Never select a growing table without paging it.
 *
 * The pages go out together rather than one after another. Serial paging cost
 * a round trip per 1000 rows on the critical path of every render; once picks
 * passed 3000 that was four of them, and most of why a tab click sat for two
 * seconds. The first page asks for an exact count, so the rest can be
 * requested at once instead of discovered one reply at a time.
 *
 * The table must have an `id` column and `columns` must include it: `id` is
 * the paging tiebreaker and the key used to merge the parallel pages. The two
 * tables without one, `guardianships` and anything else keyed by a composite,
 * are read by lib/backup.ts's own loop instead.
 *
 * `pageSize` exists so the multi-page path can be exercised against a real
 * PostgREST without seeding thousands of rows. Production never passes it.
 */
export async function fetchAll<T>(
  table: string,
  columns = "*",
  orderBy = "id",
  pageSize = PAGE
): Promise<T[]> {
  const supabase = createServiceClient();

  // `id` breaks ties so the ordering is total. Ordering by a non-unique column
  // alone (games by kickoff_at, several games sharing a slot) leaves row order
  // undefined between pages, which can duplicate one row and drop another.
  const page = (from: number) =>
    supabase
      .from(table)
      .select(columns)
      .order(orderBy, { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);

  const first = await supabase
    .from(table)
    .select(columns, { count: "exact" })
    .order(orderBy, { ascending: true })
    .order("id", { ascending: true })
    .range(0, pageSize - 1);

  if (first.error) throw new Error(`${table}: ${first.error.message}`);
  const firstRows = (first.data ?? []) as T[];
  const total = first.count ?? firstRows.length;
  if (total <= firstRows.length) return firstRows;

  const rest = await Promise.all(
    Array.from({ length: Math.ceil(total / pageSize) - 1 }, (_, i) =>
      page(pageSize * (i + 1))
    )
  );

  const byId = new Map<string, T>();
  for (const row of firstRows) byId.set((row as { id: string }).id, row);
  for (const r of rest) {
    if (r.error) throw new Error(`${table}: ${r.error.message}`);
    for (const row of (r.data ?? []) as T[]) {
      byId.set((row as { id: string }).id, row);
    }
  }

  // A row inserted between the count and the parallel pages shifts the offsets
  // under us, which can leave a gap. Rare, and it would show as somebody's
  // pick missing — the exact failure that paging was added to stop — so prove
  // the read is whole and fall back to a serial pass if it isn't.
  if (byId.size < total) {
    console.warn(
      `[fetchAll] ${table}: got ${byId.size} of ${total} rows; re-reading serially`
    );
    return fetchAllSerially<T>(table, columns, orderBy, pageSize);
  }

  return [...byId.values()];
}

/** The slow, race-free path: each page asked for only once the last arrived. */
async function fetchAllSerially<T>(
  table: string,
  columns: string,
  orderBy: string,
  pageSize = PAGE
): Promise<T[]> {
  const supabase = createServiceClient();
  const out: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .order(orderBy, { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < pageSize) return out;
  }
}

/** How long after kickoff a game still counts as "now". NFL games run ~3h15m. */
export const GAME_WINDOW_MS = 4.5 * 60 * 60 * 1000;

/**
 * One round trip for the whole season.
 *
 * The picks page used to make nine sequential database calls, re-fetching
 * games, picks and members several times over on its way to a render — two
 * to three seconds of nothing but waiting. The entire season is a few hundred
 * rows, so it's cheaper to pull all of it in three parallel queries and let
 * every view derive from the same arrays in memory.
 */
export async function loadSeasonData(): Promise<SeasonData> {
  const [games, picks, members] = await Promise.all([
    fetchAll<Game>("games", "*", "kickoff_at"),
    fetchAll<SeasonPick>(
      "picks",
      "id, member_id, game_id, picked_abbr, overridden_by"
    ),
    fetchAll<SeasonMember>("members", "id, name, bought_in", "name"),
  ]);

  const gameList = games;
  // The table only ever holds one season at a time; take the latest if not.
  const season = gameList.reduce((m, g) => Math.max(m, g.season), 0) || new Date().getFullYear();
  const seasonType = gameList.find((g) => g.season === season)?.season_type ?? 2;

  return {
    season,
    seasonType,
    games: gameList.filter((g) => g.season === season && g.season_type === seasonType),
    picks,
    members,
  };
}

/**
 * Which week is "now". A game that kicked off in the last few hours anchors
 * it — the last game of the week most of all. Otherwise the week of the next
 * kickoff, or the latest week we have.
 */
export function currentWeekOf(data: SeasonData, now = Date.now()): number {
  const started = data.games.filter((g) => new Date(g.kickoff_at).getTime() <= now);
  const recent = started[started.length - 1];
  if (recent && now - new Date(recent.kickoff_at).getTime() < GAME_WINDOW_MS) {
    return recent.week;
  }
  const upcoming = data.games.find((g) => new Date(g.kickoff_at).getTime() > now);
  if (upcoming) return upcoming.week;
  return data.games.reduce((m, g) => Math.max(m, g.week), 1);
}

export function maxWeekOf(data: SeasonData, atLeast = 1): number {
  return data.games.reduce((m, g) => Math.max(m, g.week), atLeast);
}

/**
 * Whether anything in this week could have changed at ESPN since we last
 * looked: a game live now, or about to start. If not, there's no reason to
 * spend a round trip and an ESPN call on the request path.
 */
export function weekNeedsRefresh(data: SeasonData, week: number, now = Date.now()): boolean {
  const soon = 15 * 60 * 1000;
  return data.games.some((g) => {
    if (g.week !== week || g.is_final) return false;
    const dt = now - new Date(g.kickoff_at).getTime();
    return dt > -soon && dt < GAME_WINDOW_MS;
  });
}
