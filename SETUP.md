# SmartGrow: your own Supabase + Clerk + Vercel

Covers the web dashboard (this folder) and the ESP32 firmware (`../esp32`).

```
ESP32 + Air780E --4G HTTPS--> /api/device (Vercel) --secret key--> Supabase (Postgres) <-- Next.js dashboard
                                                                      ^ login via Clerk (Google)
```

## 1. Supabase (database)

1. Create a project at https://supabase.com/dashboard.
2. Open **SQL Editor** and run these two files in order:
   1. `supabase_schema.sql`: creates the tables, policies and default devices (FAN-01, FOG-01, SPR-01, EXH-01).
   2. `supabase_esp32_link.sql`: lets the ESP32 write readings and logs, and turns on Realtime.
3. Go to **Project Settings > API Keys** and copy:
   - Project URL → `NEXT_PUBLIC_SUPABASE_URL`
   - Publishable key (`sb_publishable_...`, or the legacy `anon` key) → `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
   - Secret key (`sb_secret_...`, or the legacy `service_role` key) → `SUPABASE_SERVICE_ROLE_KEY` (server only, keep it private)

## 2. Clerk (Google login)

1. Create an application at https://dashboard.clerk.com and enable **Google** as a sign-in option.
2. Go to **API Keys** and copy `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`.
3. Connect Clerk to Supabase. The app sends the Clerk session token to Supabase, so Supabase must trust it:
   - In Clerk, go to **Integrations > Supabase**, activate it, and copy the **Clerk domain** it shows.
   - In Supabase, go to **Authentication > Sign In / Providers > Third-Party Auth > Add provider > Clerk** and paste that domain.
4. (Optional) To sync users through a webhook, go to Clerk **Webhooks** and add the endpoint
   `https://YOUR-APP.vercel.app/api/webhooks/clerk` with the events `user.created`, `user.updated` and `user.deleted`.
   You can skip this: the app also syncs each user when they sign in (`/api/sync-user`).

## 3. Run locally

```bash
cp .env.example .env.local      # then paste your keys into .env.local
npx pnpm@9 install
npx pnpm@9 dev                  # http://localhost:3000
```

## 4. Deploy on Vercel

1. Push this folder to **your own** GitHub repository. It is currently cloned from `joshua1703/smartgrowph`, so change the remote first:
   ```bash
   git remote set-url origin https://github.com/YOUR-USERNAME/YOUR-REPO.git
   git push -u origin main
   ```
2. In Vercel, click **Add New > Project** and import that repo. Vercel detects Next.js and pnpm automatically.
3. Under **Environment Variables**, add every variable from `.env.example` with your real values.
4. Click **Deploy**. Then add your `*.vercel.app` URL to Clerk under **Domains** (a Clerk *production* instance needs a domain you own; a *development* instance works on vercel.app for testing).

## 5. ESP32 firmware (PlatformIO, uploads over 4G)

The ESP32 uploads through the **Air780E 4G module**, so it needs no Wi-Fi. It talks only to your website's
`/api/device` endpoint, which writes to Supabase with the secret key. No Supabase key is stored on the ESP32.

1. Add `DEVICE_API_KEY` to Vercel's environment variables and redeploy. It must equal `DEVICE_KEY` in
   `../esp32/include/secrets.h` (a random one is already filled in there).
2. In `../esp32/include/secrets.h`, set:
   - `CLOUD_URL`: `https://YOUR-APP.vercel.app/api/device`
   - `CLOUD_APN`: Globe `internet.globe.com.ph`, Smart/TNT `internet`
3. Wire the Air780E: module TX → ESP32 GPIO 16, module RX → GPIO 17, GND → GND. Give it its **own 5 V 2 A+ supply**
   and fit the LTE antenna.
4. Test the module first: `pio run -e gsmtest -t upload`, then `pio device monitor`. It checks the SIM, signal and data.
5. Flash the controller: `pio run -e main -t upload`, then `pio device monitor`.
   You should see `[cloud] 4G online` and then `[cloud] TLS connected`.

How the ESP32 and the dashboard share control:
- **One check-in every 15 s** (about 1 GB/month): new readings and relay changes go up, and the dashboard's relay states and
  Auto Mode come back.
- **Readings:** one per minute, stored in `sensor_readings` (temperature and humidity; soil, CO2 and light are stored as 0).
  With no signal they wait in RAM, up to 2 hours.
- **Dashboard toggles** reach the relay at the next check-in (within 15 s) as a manual override. After 15 minutes the ESP32
  returns to auto.
- **ESP32 auto rules / local page toggles** update `actuators` and add a row to `actuator_logs`.
- **Settings > Auto Mode off:** the ESP32 stops running its own temperature/humidity rules.

## Security notes (for your thesis panel)

- `supabase_schema.sql` gives the `anon` role read **and write** access to almost every table. The publishable key is
  visible in the browser, so anyone who has it can change data. Before real use, restrict writes to `authenticated`
  (Clerk-signed-in) users. The ESP32 no longer needs `anon` access at all, since it goes through `/api/device`.
  Fix the `users` table first: its "Allow user profile sync" policy lets `anon` update any
  row, including `role`, so anyone could make themselves an admin.
- `/api/webhooks/clerk` does not verify Clerk's webhook signature. If you enable the webhook, add verification
  (`verifyWebhook` from `@clerk/nextjs/webhooks` with `CLERK_WEBHOOK_SIGNING_SECRET`).
- The firmware verifies the website's TLS certificate (root CAs in `esp32/include/tls_roots.h`). If Vercel changes
  certificate authority, update that file.
