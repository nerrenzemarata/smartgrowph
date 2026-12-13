import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import type { ActuatorType } from "@/lib/supabase/types";
import { APP_CORS, appUserFromRequest, canControlDevices, serviceDb } from "@/lib/app-token";

// Remote control from the SmartGrow mobile app (mobile/).
//
//   POST /api/app/control
//   Authorization: Bearer <app token from /app-link>
//   { "id": "FAN-01", "on": true }      switch one relay
//   { "auto_mode": false }              turn the dashboard's Auto Mode on/off
//
// The change is written to Supabase like a dashboard toggle; the ESP32 picks it
// up at its next 4G check-in (within ~15 s). The app signs in through the
// website (see src/lib/app-token.ts), and the user's role is checked here the
// same way the dashboard checks it: admin, operator and technician may switch
// devices, viewers may not.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTUATOR_IDS = new Set(["FAN-01", "FOG-01", "SPR-01"]);
const DEVICE_ID = "ESP32-01";   // device_status row stamped by /api/device
const LIVE_WINDOW_MS = 60_000;  // same as the dashboard's LIVE_WINDOW_MS

function reply(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: APP_CORS });
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: APP_CORS });
}

export async function POST(req: NextRequest) {
  const db = serviceDb();
  if (!db) {
    return reply({ ok: false, error: "server missing SUPABASE_SERVICE_ROLE_KEY or NEXT_PUBLIC_SUPABASE_URL" }, 500);
  }

  const user = await appUserFromRequest(req);
  if (!user) return reply({ ok: false, error: "signed out: sign in again in the app" }, 401);
  if (!canControlDevices(user)) {
    return reply(
      { ok: false, error: `your role is ${user.role.toUpperCase()}: only Admin, Operator or Technician can control devices` },
      403
    );
  }

  let body: { id?: unknown; on?: unknown; auto_mode?: unknown };
  try {
    body = await req.json();
  } catch {
    return reply({ ok: false, error: "body is not JSON" }, 400);
  }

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
    reason: `Manual toggle from the SmartGrow mobile app by ${user.role.toUpperCase()} user ${user.name}`.slice(0, 200),
    power_consumption: row.watt_base,
  });

  return reply({ ok: true, id, on });
}
