import { randomUUID, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";
import type { ActuatorType, Database } from "@/lib/supabase/types";

// Check-in endpoint for the SmartGrow ESP32 (uploads over the Air780E 4G module).
//
//   POST /api/device
//   Authorization: Bearer <DEVICE_API_KEY>
//   Content-Type: application/json
//   {
//     "readings": [{ "t": 27.5, "h": 82.1, "status": "normal", "age": 12 }],   // age = seconds ago
//     "changes":  [{ "id": "FAN-01", "on": true, "trigger": "auto", "reason": "..." }]
//   }
//
// Reply: { "ok": true, "time": <unix s>, "auto_mode": true,
//          "relays": { "FAN-01": true, "FOG-01": false, "SPR-01": false } }
//
// "changes" are relay switches the ESP32 made itself (its auto rules or its
// local page). "relays" in the reply is what the dashboard says now, so the
// ESP32 picks up toggles made on the website. One request does everything
// because every HTTPS handshake over 4G costs seconds and data.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEVICE_ID = "ESP32-01";
const ACTUATOR_IDS = ["FAN-01", "FOG-01", "SPR-01"] as const;
const SENSOR = { id: "DHT22-01", name: "DHT22 Climate Sensor", zone: "Fruiting Bay" };
const MAX_READINGS = 200;

type Reading = { t?: unknown; h?: unknown; status?: unknown; age?: unknown };
type Change = { id?: unknown; on?: unknown; trigger?: unknown; reason?: unknown };

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function keyMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  const expectedKey = process.env.DEVICE_API_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const missing = [
    !expectedKey && "DEVICE_API_KEY",
    !serviceKey && "SUPABASE_SERVICE_ROLE_KEY",
    !process.env.NEXT_PUBLIC_SUPABASE_URL && "NEXT_PUBLIC_SUPABASE_URL",
  ].filter(Boolean);
  if (!expectedKey || !serviceKey || missing.length) {
    return NextResponse.json(
      { ok: false, error: `server missing environment variable(s): ${missing.join(", ")}` },
      { status: 500 }
    );
  }

  const auth = req.headers.get("authorization") ?? "";
  const key = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!key || !keyMatches(key, expectedKey)) {
    return NextResponse.json({ ok: false, error: "bad device key" }, { status: 401 });
  }

  let body: { readings?: unknown; changes?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "body is not JSON" }, { status: 400 });
  }

  const db = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const nowMs = Date.now();

  // 0. Heartbeat: the dashboard treats the board as live while this is fresh.
  //    Non-fatal: a missing table must not stop readings from being saved.
  const { error: hbErr } = await db
    .from("device_status")
    .upsert({ id: DEVICE_ID, last_seen: new Date(nowMs).toISOString() });
  if (hbErr) console.error("device_status heartbeat failed:", hbErr.message);

  // 1. Sensor readings (the DHT22 has no soil/CO2/light sensor: stored as 0)
  const readings = (Array.isArray(body.readings) ? body.readings : []) as Reading[];
  if (readings.length > MAX_READINGS) {
    return NextResponse.json({ ok: false, error: `too many readings (max ${MAX_READINGS})` }, { status: 413 });
  }
  const rows = readings.flatMap((r) => {
    const t = num(r.t);
    const h = num(r.h);
    if (t === null || h === null) return [];
    const age = Math.max(0, num(r.age) ?? 0);
    const status = r.status === "warning" || r.status === "critical" ? r.status : "normal";
    return [
      {
        id: `SR-${randomUUID()}`,
        sensor_id: SENSOR.id,
        sensor_name: SENSOR.name,
        zone: SENSOR.zone,
        temperature: Math.round(t * 100) / 100,
        humidity: Math.round(h * 100) / 100,
        soil_moisture: 0,
        co2_level: 0,
        light_intensity: 0,
        status: status as "normal" | "warning" | "critical",
        created_at: new Date(nowMs - age * 1000).toISOString(),
      },
    ];
  });
  if (rows.length) {
    const { error } = await db.from("sensor_readings").insert(rows);
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  // 2. Relay changes the ESP32 made itself. Only real changes are logged.
  const { data: current, error: actErr } = await db
    .from("actuators")
    .select("id, name, type, zone, is_active, watt_base")
    .in("id", [...ACTUATOR_IDS]);
  if (actErr) return NextResponse.json({ ok: false, error: actErr.message }, { status: 500 });
  const byId = new Map((current ?? []).map((a) => [a.id, a]));

  const changes = (Array.isArray(body.changes) ? body.changes : []) as Change[];
  for (const c of changes) {
    const id = typeof c.id === "string" ? c.id : "";
    const row = byId.get(id);
    if (!row || typeof c.on !== "boolean" || row.is_active === c.on) continue;

    const nowIso = new Date().toISOString();
    const { error } = await db
      .from("actuators")
      .update({ is_active: c.on, last_toggled_at: nowIso, updated_at: nowIso })
      .eq("id", id);
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    row.is_active = c.on;

    await db.from("actuator_logs").insert({
      id: `AL-${randomUUID()}`,
      actuator_id: id,
      actuator_name: row.name,
      actuator_type: row.type as ActuatorType,
      zone: row.zone,
      action: c.on ? "activated" : "deactivated",
      trigger: c.trigger === "manual" ? "manual" : "auto",
      reason: typeof c.reason === "string" && c.reason ? c.reason.slice(0, 200) : "ESP32 relay change",
      power_consumption: row.watt_base,
    });
  }

  // 3. Reply with what the dashboard wants now.
  const { data: settings } = await db
    .from("system_settings")
    .select("auto_mode")
    .eq("id", "default")
    .maybeSingle();

  const relays: Record<string, boolean> = {};
  for (const id of ACTUATOR_IDS) relays[id] = byId.get(id)?.is_active ?? false;

  return NextResponse.json({
    ok: true,
    time: Math.floor(nowMs / 1000),
    auto_mode: settings?.auto_mode ?? true,
    relays,
  });
}
