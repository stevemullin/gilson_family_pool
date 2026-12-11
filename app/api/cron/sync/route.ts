import { NextResponse } from "next/server";
import { fetchCurrentSeasonWeek } from "@/lib/season";
import { syncWeek } from "@/lib/espn";
import { logSync, countStaleGames } from "@/lib/sync-log";

export const dynamic = "force-dynamic";

/**
 * Daily schedule + score sync. Covers this week and the next so flex-scheduling
 * changes land before anyone opens the app.
 */
export async function GET(req: Request) {
  const key = new URL(req.url).searchParams.get("key");
  const authHeader = req.headers.get("authorization");
  const fromVercelCron = authHeader === `Bearer ${process.env.CRON_SECRET}`;

  if (key !== process.env.CRON_SECRET && !fromVercelCron) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  let current;
  try {
    current = await fetchCurrentSeasonWeek();
  } catch (err) {
    await logSync({ trigger: "cron", ok: false, detail: `could not read current week from ESPN: ${err}` });
    throw err;
  }

  const results: Record<string, number> = {};

  // The week before is included deliberately. ESPN rolls its idea of "current"
  // forward once the week's last game is done, so a Monday night game can
  // finish and the week turn over before this job next runs — leaving the
  // game that just ended in a week the sync would otherwise never revisit.
  for (const week of [current.week - 1, current.week, current.week + 1]) {
    if (week < 1 || week > 18) continue;
    try {
      results[`week${week}`] = await syncWeek(
        current.season,
        week,
        current.seasonType,
        "cron"
      );
    } catch (err) {
      console.error(`[cron/sync] week ${week} failed`, err);
      results[`week${week}`] = -1;
    }
  }

  const stale = await countStaleGames();
  await logSync({
    trigger: "cron",
    season: current.season,
    seasonType: current.seasonType,
    week: current.week,
    staleGames: stale,
    ok: true,
    detail: `swept weeks ${Object.keys(results).join(", ")}`,
  });

  return NextResponse.json({ ok: true, season: current.season, results, stale });
}
