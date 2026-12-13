import { createHmac, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { Database, UserRole } from "@/lib/supabase/types";

// Sign-in tokens for the SmartGrow mobile app (mobile/).
//
// Google blocks its sign-in inside apps, so the app signs in through the phone's
// browser: /app-link (behind Clerk) mints a token for the signed-in user and hands
// it to the app with a smartgrow://auth link. The token only proves WHO the user
// is; their role is read from the users table on every request, exactly like the
// dashboard, so a role change on the website applies to the app straight away.
//
// Format: v1.<clerk user id, base64url>.<expiry, unix s>.<HMAC-SHA256, base64url>
// The signing key is derived from SUPABASE_SERVICE_ROLE_KEY, so there is no extra
// secret to manage; rotating that key signs every phone out.

const TOKEN_DAYS = 90;
const PREFIX = "v1";

function signingKey(): Buffer | null {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) return null;
  return createHmac("sha256", secret).update("smartgrow-mobile-app-token-v1").digest();
}

function sign(body: string, key: Buffer) {
  return createHmac("sha256", key).update(body).digest("base64url");
}

export function mintAppToken(userId: string): string {
  const key = signingKey();
  if (!key) throw new Error("server missing SUPABASE_SERVICE_ROLE_KEY");
  const exp = Math.floor(Date.now() / 1000) + TOKEN_DAYS * 24 * 3600;
  const body = `${PREFIX}.${Buffer.from(userId).toString("base64url")}.${exp}`;
  return `${body}.${sign(body, key)}`;
}

/** The Clerk user id inside a valid, unexpired token, or null. */
export function verifyAppToken(token: string): string | null {
  const key = signingKey();
  const parts = token.split(".");
  if (!key || parts.length !== 4 || parts[0] !== PREFIX) return null;
  const body = parts.slice(0, 3).join(".");
  const given = Buffer.from(parts[3]);
  const expected = Buffer.from(sign(body, key));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (!(Number(parts[2]) > Date.now() / 1000)) return null;
  const userId = Buffer.from(parts[1], "base64url").toString();
  return userId || null;
}

export type AppUser = { id: string; name: string; email: string; role: UserRole; active: boolean };

export function serviceDb() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient<Database>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

/**
 * The app user behind "Authorization: Bearer <token>", with their current role.
 * Someone signed in but not (yet) in the users table is a viewer, the same
 * default as the dashboard.
 */
export async function appUserFromRequest(req: Request): Promise<AppUser | null> {
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const userId = token ? verifyAppToken(token) : null;
  if (!userId) return null;

  const db = serviceDb();
  if (!db) return null;
  const { data } = await db
    .from("users")
    .select("full_name, email, role, status")
    .eq("id", userId)
    .maybeSingle();

  return {
    id: userId,
    name: data?.full_name || data?.email || "SmartGrow user",
    email: data?.email ?? "",
    role: (data?.role as UserRole) ?? "viewer",
    active: (data?.status ?? "active") === "active",
  };
}

/** Same rule as the dashboard's useUserRole().canControlDevices. */
export function canControlDevices(user: AppUser) {
  return user.active && (user.role === "admin" || user.role === "operator" || user.role === "technician");
}

// The app runs on http://localhost inside the phone, so the browser asks first (CORS).
export const APP_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization",
};
