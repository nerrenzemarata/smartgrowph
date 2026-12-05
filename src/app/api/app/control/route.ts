import { randomUUID, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";
import type { ActuatorType, Database } from "@/lib/supabase/types";

// Remote control from the SmartGrow mobile app (mobile/).
//
//   POST /api/app/control
//   x-app-pin: <APP_CONTROL_PIN>
//   { "id": "FAN-01", "on": true }      switch one relay
//   { "auto_mode": false }              turn the dashboard's Auto Mode on/off
//
// The change is written to Supabase like a dashboard toggle; the ESP32 picks it
// up at its next 4G check-in (within ~15 s). The app can't use the website's
// Google sign-in (Google blocks it inside apps), so it proves itself with a PIN
// that only the server knows.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTUATOR_IDS = new Set(["FAN-01", "FOG-01", "SPR-01"]);
const DEVICE_ID = "ESP32-01";   // device_status row stamped by /api/device
const LIVE_WINDOW_MS = 60_000;  // same as the dashboard's LIVE_WINDOW_MS

// The app runs on http://localhost inside the phone, so the browser asks first (CORS).
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-app-pin",
};

function reply(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: CORS });
}

function pinMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function POST(req: NextRequest) {
  const expectedPin = process.env.APP_CONTROL_PIN;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!expectedPin || !serviceKey || !supabaseUrl) {
    const missing = [
      !expectedPin && "APP_CONTROL_PIN",
      !serviceKey && "SUPABASE_SERVICE_ROLE_KEY",
      !supabaseUrl && "NEXT_PUBLIC_SUPABASE_URL",
    ].filter(Boolean);
    return reply({ ok: false, error: `server missing environment variable(s): ${missing.join(", ")}` }, 500);
  }

  const pin = (req.headers.get("x-app-pin") ?? "").trim();
  if (!pin || !pinMatches(pin, expectedPin)) {
    // Slow down PIN guessing.
    await new Promise((r) => setTimeout(r, 1000));
    return reply({ ok: false, error: "wrong PIN" }, 401);
  }

  let body: { id?: unknown; on?: unknown; auto_mode?: unknown };
  try {
    body = await req.json();
  } catch {
    return reply({ ok: false, error: "body is not JSON" }, 400);
  }

  const db = createClient<Database>(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const nowIso = new Date().toISOString();

  // Auto Mode switch
  if (typeof body.auto_mode === "boolean") {
    const { error } = await db
      .from("system_settings")
      .update({ auto_mode: body.auto_mode, updated_at: nowIso })
      .eq("id", "default");
    if (error) return reply({ ok: false, error: error.message }, 500);
    return reply({ ok: true, auto_mode: body.auto_mode });
  }

  // One relay
  const id = typeof body.id === "string" ? body.id : "";
  if (!ACTUATOR_IDS.has(id) || typeof body.on !== "boolean") {
    return reply({ ok: false, error: 'send { "id": "FAN-01" | "FOG-01" | "SPR-01", "on": true | false }' }, 400);
  }
  const on = body.on;

  // Same rule as the dashboard (device-control.tsx): relays can only be switched
  // while the ESP32 is live, i.e. it checked in within the last minute.
  const { data: status } = await db.from("device_status").select("last_seen").eq("id", DEVICE_ID).maybeSingle();
  const lastSeen = status?.last_seen ? Date.parse(status.last_seen) : 0;
  if (Date.now() - lastSeen > LIVE_WINDOW_MS) {
    return reply({ ok: false, error: "ESP32 is offline: it has not checked in within the last minute" }, 409);
  }

  const { data: row, error: readErr } = await db
    .from("actuators")
    .select("id, name, type, zone, is_active, watt_base")
    .eq("id", id)
    .maybeSingle();
  if (readErr) return reply({ ok: false, error: readErr.message }, 500);
  if (!row) return reply({ ok: false, error: "device not found" }, 404);
  if (row.is_active === on) return reply({ ok: true, id, on });

  const { error } = await db
    .from("actuators")
    .update({ is_active: on, last_toggled_at: nowIso, updated_at: nowIso })
    .eq("id", id);
  if (error) return reply({ ok: false, error: error.message }, 500);

  await db.from("actuator_logs").insert({
    id: `AL-${randomUUID()}`,
    actuator_id: id,
    actuator_name: row.name,
    actuator_type: row.type as ActuatorType,
    zone: row.zone,
    action: on ? "activated" : "deactivated",
    trigger: "manual",
    reason: "Manual toggle from the SmartGrow mobile app",
    power_consumption: row.watt_base,
  });

  return reply({ ok: true, id, on });
}
