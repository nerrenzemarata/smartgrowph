"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createBrowserClient } from "@supabase/ssr";
import type { Database, ActuatorType } from "@/lib/supabase/types";
import { Fan, Droplets, CloudRain, Wind, Sun, Lock, Cpu } from "lucide-react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useUserRole } from "@/lib/use-user-role";

const DEFAULT_DEVICES = [
  { id: "FAN-01", name: "Cooling Fan", type: "fan" as const, zone: "Fruiting Bay", wattBase: 10 },
  { id: "FOG-01", name: "Ultrasonic Fogger", type: "fogger" as const, zone: "Fruiting Bay", wattBase: 25 },
  { id: "SPR-01", name: "Sprinkler System", type: "sprinkler" as const, zone: "Fruiting Bay", wattBase: 40 },
  { id: "EXH-01", name: "Exhaust Vent", type: "fan" as const, zone: "Fruiting Bay", wattBase: 15 },
];

// The ESP32 checks in every ~15 s (30 s after a failed try), so a minute
// without a heartbeat means the board is off or has lost its 4G connection.
const DEVICE_ID = "ESP32-01";
const LIVE_WINDOW_MS = 60_000;

function formatAgo(ms: number) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function getDeviceIcon(type: string) {
  switch (type) {
    case "fan":
      return { icon: Fan, color: "text-sky-400", bg: "bg-sky-500/10" };
    case "fogger":
      return { icon: CloudRain, color: "text-emerald-400", bg: "bg-emerald-500/10" };
    case "sprinkler":
      return { icon: Droplets, color: "text-violet-400", bg: "bg-violet-500/10" };
    case "led":
      return { icon: Sun, color: "text-amber-400", bg: "bg-amber-500/10" };
    default:
      return { icon: Wind, color: "text-primary", bg: "bg-primary/10" };
  }
}

export function DeviceControl() {
  const queryClient = useQueryClient();
  const { canControlDevices, role, isViewer } = useUserRole();
  const [togglingId, setTogglingId] = useState<string | null>(null);

  // 1. TanStack Query: Fetch Actuators from Supabase
  const { data: actuators = [], isLoading } = useQuery({
    queryKey: ["iot-actuators"],
    queryFn: async () => {
      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      if (!supabaseUrl || !supabaseKey) return [];

      const supabase = createBrowserClient<Database>(supabaseUrl, supabaseKey);
      const { data, error } = await supabase
        .from("actuators")
        .select("*")
        .order("id", { ascending: true });

      if (error || !data || data.length === 0) {
        // Auto-seed default actuators if table is currently empty
        for (const dev of DEFAULT_DEVICES) {
          await supabase.from("actuators").upsert({
            id: dev.id,
            name: dev.name,
            type: dev.type,
            zone: dev.zone,
            is_active: false,
            status: "normal",
            watt_base: dev.wattBase,
          });
        }
        const { data: seeded } = await supabase.from("actuators").select("*").order("id", { ascending: true });
        return seeded || [];
      }

      return data;
    },
    refetchInterval: 5000,
  });

  // 1b. ESP32 heartbeat (stamped by /api/device on every check-in)
  const { data: lastSeen = null } = useQuery({
    queryKey: ["esp32-heartbeat"],
    queryFn: async () => {
      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      if (!supabaseUrl || !supabaseKey) return null;
      const supabase = createBrowserClient<Database>(supabaseUrl, supabaseKey);
      const { data } = await supabase
        .from("device_status")
        .select("last_seen")
        .eq("id", DEVICE_ID)
        .maybeSingle();
      return data?.last_seen ?? null;
    },
    refetchInterval: 10000,
  });

  // Re-evaluate "live" every few seconds even when no new data arrives.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  const lastSeenMs = lastSeen ? new Date(lastSeen).getTime() : null;
  const isLive = lastSeenMs !== null && now - lastSeenMs < LIVE_WINDOW_MS;
  const canToggle = canControlDevices && isLive;

  // 2. Realtime Subscription on actuators table
  useEffect(() => {
    if (typeof window === "undefined") return;
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    if (!supabaseUrl || !supabaseKey) return;

    const supabase = createBrowserClient<Database>(supabaseUrl, supabaseKey);
    const channelId = `actuators-sync-${Math.random().toString(36).slice(2, 9)}`;

    const channel = supabase
      .channel(channelId)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "actuators" },
        () => {
          queryClient.invalidateQueries({ queryKey: ["iot-actuators"] });
          queryClient.invalidateQueries({ queryKey: ["dashboard-overview-metrics"] });
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "device_status" },
        () => {
          queryClient.invalidateQueries({ queryKey: ["esp32-heartbeat"] });
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [queryClient]);

  // Toggle Actuator State in Supabase + Log Event in actuator_logs
  const toggleDevice = async (id: string, name: string, type: string, zone: string, wattBase: number, currentActive: boolean) => {
    if (!canControlDevices) {
      toast.error("Permission Denied", {
        description: `Your account role is '${role.toUpperCase()}'. Manual actuator overrides require Operator, Technician, or Admin privileges.`,
      });
      return;
    }

    if (!isLive) {
      toast.error("ESP32 Offline", {
        description: lastSeenMs
          ? `The controller was last seen ${formatAgo(Date.now() - lastSeenMs)}. Relays can be switched once it is back online.`
          : "The controller has not connected yet. Relays can be switched once it is online.",
      });
      return;
    }

    const nextState = !currentActive;
    setTogglingId(id);

    try {
      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      if (!supabaseUrl || !supabaseKey) return;

      const supabase = createBrowserClient<Database>(supabaseUrl, supabaseKey);

      // 1. Update actuator row in Supabase
      const { error: updateError } = await supabase
        .from("actuators")
        .update({
          is_active: nextState,
          last_toggled_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("id", id);

      if (updateError) {
        toast.error("Database Update Failed", { description: updateError.message });
        return;
      }

      // 2. Insert event log into actuator_logs table
      const logId = `AL-${Date.now().toString().slice(-6)}`;
      await supabase.from("actuator_logs").insert({
        id: logId,
        actuator_id: id,
        actuator_name: name,
        actuator_type: type as ActuatorType,
        zone: zone || "Zone A",
        action: nextState ? "activated" : "deactivated",
        trigger: "manual",
        duration: nextState ? null : 15,
        power_consumption: wattBase || 45,
        reason: `Manual toggle override via Dashboard by ${role.toUpperCase()} user`,
      });

      // 3. Invalidate query caches
      queryClient.invalidateQueries({ queryKey: ["iot-actuators"] });
      queryClient.invalidateQueries({ queryKey: ["actuator-logs"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard-overview-metrics"] });

      if (nextState) {
        toast.success(`${name} turning ON`, {
          description: `Sent to the ESP32 in ${zone}. The relay switches at its next check-in (within ~15 s).`,
        });
      } else {
        toast.info(`${name} turning OFF`, {
          description: `Sent to the ESP32. The relay switches at its next check-in (within ~15 s).`,
        });
      }
    } catch {
      toast.error("Action failed. Check database connection.");
    } finally {
      setTogglingId(null);
    }
  };

  return (
    <Card className="flex flex-col h-full">
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <div>
          <CardTitle className="text-lg font-bold tracking-tight text-foreground">
            IoT Device Control
          </CardTitle>
          <CardDescription className="text-[11px] font-medium text-muted-foreground/60">
            {isLive
              ? "Switch the fan, fogger and sprinkler on the ESP32."
              : "Controls unlock when the ESP32 is online."}
          </CardDescription>
        </div>
        <div className="flex flex-col items-end gap-1">
          <Badge
            variant="outline"
            className={cn(
              "text-[10px] font-mono gap-1.5",
              isLive
                ? "border-emerald-500/30 text-emerald-400 bg-emerald-500/10"
                : "border-border text-muted-foreground bg-muted/40"
            )}
            title={lastSeen ? `Last check-in: ${new Date(lastSeen).toLocaleString()}` : "No check-in yet"}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                isLive ? "bg-emerald-400 animate-pulse" : "bg-muted-foreground/60"
              )}
            />
            {isLive
              ? "ESP32 Live"
              : lastSeenMs
                ? `Offline · ${formatAgo(now - lastSeenMs)}`
                : "ESP32 Offline"}
          </Badge>
          {isViewer && (
            <Badge variant="outline" className="text-[10px] font-mono border-amber-500/30 text-amber-400 gap-1 bg-amber-500/10">
              <Lock className="size-3" />
              View-Only
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex-1 flex flex-col justify-center gap-3">
        {isLoading && actuators.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted-foreground">
            <Cpu className="size-6 mx-auto mb-2 animate-pulse text-muted-foreground/40" />
            Connecting to device relays in Supabase...
          </div>
        ) : (
          actuators.map((device) => {
            const iconConfig = getDeviceIcon(device.type);
            const DeviceIcon = iconConfig.icon;
            const isToggling = togglingId === device.id;

            return (
              <div
                key={device.id}
                className="flex items-center justify-between p-3 rounded-xl border border-border/50 bg-muted/20 transition-all hover:bg-muted/40"
              >
                <div className="flex items-center gap-3">
                  <div
                    className={cn(
                      "flex h-9 w-9 items-center justify-center rounded-lg transition-colors",
                      device.is_active ? iconConfig.bg : "bg-muted"
                    )}
                  >
                    <DeviceIcon
                      className={cn(
                        "h-4 w-4 transition-colors",
                        device.is_active ? iconConfig.color : "text-muted-foreground"
                      )}
                    />
                  </div>
                  <div>
                    <div className="flex items-center gap-1.5">
                      <p className="text-xs font-bold text-foreground leading-none">
                        {device.name}
                      </p>
                      <span className="text-[9px] font-mono text-muted-foreground/60">
                        {device.zone}
                      </span>
                    </div>
                    <p className="text-[10px] font-medium text-muted-foreground mt-1">
                      {device.is_active ? (
                        <span className="text-emerald-400 font-semibold flex items-center gap-1">
                          <span className="size-1.5 rounded-full bg-emerald-400 animate-pulse" />
                          Currently Active ({device.watt_base}W)
                        </span>
                      ) : (
                        "Standby Mode"
                      )}
                    </p>
                  </div>
                </div>
                <Switch
                  checked={device.is_active}
                  disabled={!canToggle || isToggling}
                  onCheckedChange={() =>
                    toggleDevice(
                      device.id,
                      device.name,
                      device.type,
                      device.zone,
                      device.watt_base,
                      device.is_active
                    )
                  }
                  className={!canToggle ? "cursor-not-allowed opacity-60" : "cursor-pointer"}
                />
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}
