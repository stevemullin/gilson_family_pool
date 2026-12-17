import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { loadSeasonData, scoreOf, weekNeedsRefresh } from "@/lib/season-data";
import { weekViewFrom } from "@/lib/picks";
import { navDataFrom } from "@/lib/nav";
import { syncIfStale } from "@/lib/espn";
import PicksClient from "@/components/PicksClient";
import MemberSwitcher from "@/components/MemberSwitcher";
import TabBar from "@/components/TabBar";
import { guard } from "@/lib/error-log";

export const dynamic = "force-dynamic";

export default async function PicksPage(props: {
  searchParams: { week?: string };
}) {
  return guard("/", () => renderPicksPage(props));
}

async function renderPicksPage({
  searchParams,
}: {
  searchParams: { week?: string };
}) {
  // One round trip: the session lookup, the games, the season totals and this
  // week's picks all go out together. Naming the week in the URL is what makes
  // that possible — without it the current week has to be derived from the
  // games before the picks can be asked for.
  const requested = Number(searchParams.week) || undefined;
  const [session, initial] = await Promise.all([
    getSession(),
    loadSeasonData(requested),
  ]);
  if (!session) redirect("/login");
  // Everything below is from the acted-as member's point of view.
  const member = session.viewer;

  let data = initial;
  const week = data.week;

  // Only go to ESPN when something in this week could actually have changed —
  // a game live now or about to start. Most page loads happen between games
  // and shouldn't pay for a sync they don't need.
  if (weekNeedsRefresh(data, week)) {
    try {
      if (await syncIfStale(data.season, week, data.seasonType)) {
        data = await loadSeasonData(week);
      }
    } catch (err) {
      console.error("[sync] failed, serving cached games", err);
    }
  }

  const view = weekViewFrom(data, week, member.id);
  const nav = navDataFrom(data, member.id, week);
  const seasonRecord = scoreOf(data, member.id);

  return (
    <>
      <PicksClient
        switcher={<MemberSwitcher session={session} returnTo={`/?week=${week}`} />}
        memberName={member.name}
        season={data.season}
        week={week}
        seasonType={data.seasonType}
        games={view.games}
        myPicks={view.myPicks}
        poolPicks={view.poolPicks}
        seasonRecord={seasonRecord}
        maxWeek={nav.maxWeek}
      />
      <TabBar active="picks" nav={nav} />
    </>
  );
}
