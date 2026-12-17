import { cookies } from "next/headers";
import { randomBytes } from "crypto";
import { createServiceClient } from "./supabase";
import { captureError } from "./error-log";
import type { Member } from "./types";

export const COOKIE_NAME = "gfp_token";
/** Who the account is currently picking as, when that isn't themselves. */
export const ACTING_COOKIE = "gfp_acting";
const ONE_YEAR = 60 * 60 * 24 * 365;

/** 22 URL-safe characters. The whole auth model — see SPEC.md §4. */
export function generateToken(): string {
  return randomBytes(16).toString("base64url");
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    maxAge: ONE_YEAR,
    path: "/",
  };
}

/**
 * Resolve the current member from the session cookie. The cookie *is* the token,
 * verified against the database on every request — no signing secret, no session
 * table. Returns null when signed out or when the token has been revoked.
 */
export async function getCurrentMember(): Promise<Member | null> {
  const token = cookies().get(COOKIE_NAME)?.value;
  if (!token) return null;

  const supabase = createServiceClient();
  const { data } = await supabase
    .from("members")
    .select("*")
    .eq("token", token)
    .maybeSingle();

  return (data as Member) ?? null;
}

/** Throws unless the caller is a signed-in commissioner. */
export async function requireAdmin(): Promise<Member> {
  const member = await getCurrentMember();
  if (!member?.is_admin) throw new Error("forbidden");
  return member;
}

export interface Session {
  /** Whose link the cookie belongs to. Admin rights live here, never on viewer. */
  account: Member;
  /** Who the app is acting as — the account itself unless they've switched. */
  viewer: Member;
  /** Everyone the account may act as, excluding themselves. */
  manages: Array<{ id: string; name: string }>;
}

/**
 * Resolve the session, including who the account is picking as.
 *
 * A parent with three kids in the pool was juggling three magic links on one
 * phone. Guardianships let one session act as another member, so the switch
 * is a tap. The acting id is validated against the table on every request —
 * a hand-edited cookie can't make you somebody else.
 */
export async function getSession(): Promise<Session | null> {
  const token = cookies().get(COOKIE_NAME)?.value;
  if (!token) return null;

  // One round trip. This used to be two queries, or three for a guardian —
  // account, then their guardianships, then the names behind them — all on
  // the critical path of every render. PostgREST will walk both hops itself,
  // hinted past the two foreign keys guardianships has into members.
  const { data: row, error } = await createServiceClient()
    .from("members")
    .select("*, wards:guardianships!guardian_id(ward:members!member_id(*))")
    .eq("token", token)
    .maybeSingle();

  // A failure here is indistinguishable from "no such token" — the session
  // just evaporates and the player lands on the login page wondering what
  // they did. Still return null, but leave a trace saying which it was.
  if (error) {
    await captureError("getSession", new Error(error.message), {
      detail: `token lookup failed (${error.code ?? "no code"})`,
    });
    return null;
  }

  if (!row) return null;

  const { wards, ...account } = row as Member & {
    wards?: Array<{ ward: Member | null }>;
  };

  const wardRows = (wards ?? [])
    .map((w) => w.ward)
    .filter((w): w is Member => w !== null)
    .sort((a, b) => a.name.localeCompare(b.name));

  // id and name only, deliberately. The Session object is handed to
  // MemberSwitcher, a client component, so everything on it is serialized
  // into the page — and a ward's row carries their login token.
  const manages = wardRows.map((w) => ({ id: w.id, name: w.name }));

  const actingId = cookies().get(ACTING_COOKIE)?.value;
  let viewer = account as Member;

  // Still validated against the table, not the cookie: a hand-edited
  // gfp_acting only matches if that member really is one of your wards.
  if (actingId && actingId !== account.id) {
    const acted = wardRows.find((w) => w.id === actingId);
    if (acted) viewer = acted;
  }

  return { account: account as Member, viewer, manages };
}
