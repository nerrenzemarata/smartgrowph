-- ============================================================================
-- SMARTGROW — ESP32 LINK (run AFTER supabase_schema.sql)
-- ============================================================================
-- Lets the ESP32 (DHT22 + 3 relays) write into the web app's schema:
--   * sensor_readings / actuator_logs get database-generated IDs, so the
--     firmware doesn't have to invent unique IDs.
--   * soil_moisture / co2_level / light_intensity default to 0, because the
--     DHT22 only measures temperature and humidity.
--   * actuators and sensor_readings are added to Supabase Realtime, so the
--     dashboard updates instantly when the ESP32 changes a relay.
-- Safe to run more than once.
-- ============================================================================

ALTER TABLE public.sensor_readings
  ALTER COLUMN id SET DEFAULT ('SR-' || gen_random_uuid()::text),
  ALTER COLUMN soil_moisture SET DEFAULT 0,
  ALTER COLUMN co2_level SET DEFAULT 0,
  ALTER COLUMN light_intensity SET DEFAULT 0;

ALTER TABLE public.actuator_logs
  ALTER COLUMN id SET DEFAULT ('AL-' || gen_random_uuid()::text);

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.actuators;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.sensor_readings;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
