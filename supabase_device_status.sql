-- ============================================================================
-- SMARTGROW — DEVICE HEARTBEAT (run AFTER supabase_esp32_link.sql)
-- ============================================================================
-- /api/device stamps last_seen on every ESP32 check-in (every ~15 s), so the
-- dashboard can show whether the board is live and only allow relay control
-- while it is. Only the server (service role) writes here; browsers can read.
-- Safe to run more than once.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.device_status (
  id TEXT PRIMARY KEY,                          -- e.g. 'ESP32-01'
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.device_status ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "View device status" ON public.device_status;
CREATE POLICY "View device status" ON public.device_status
  FOR SELECT TO authenticated, anon
  USING (true);

REVOKE ALL ON public.device_status FROM anon, authenticated;
GRANT SELECT ON public.device_status TO anon, authenticated;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.device_status;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
