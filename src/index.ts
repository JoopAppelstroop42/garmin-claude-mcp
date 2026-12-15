import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";

const BASE = "https://intervals.icu/api/v1";
const GARMIN_BASE = "https://personal.connectapi.garmin.com";

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Intervals.icu", version: "1.0.0" });

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const text = await res.text();
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  // Garmin Connect Personal API (read-only). Key in secret GARMIN_API_KEY; bearer token (24 h) cached in memory and KV.
  private garminToken: { token: string; exp: number } | null = null;

  private async garminBearer(force = false): Promise<string> {
    const env = this.env as any;
    const key: string | undefined = env.GARMIN_API_KEY;
    if (!key) throw new Error("GARMIN_API_KEY is not set in Cloudflare");
    const now = Date.now() / 1000;
    if (!force && this.garminToken && this.garminToken.exp - now > 3600) return this.garminToken.token;
    const kv = env.OAUTH_KV as KVNamespace | undefined;
    if (!force && kv) {
      const cached = (await kv.get("garmin_personal_token", "json")) as { token: string; exp: number } | null;
      if (cached && cached.exp - now > 3600) return (this.garminToken = cached).token;
    }
    const res = await fetch(`${GARMIN_BASE}/personalapitoken-service/personal-api/personal-api-key/token`, {
      method: "POST",
      headers: { Accept: "*/*", Authorization: `ApiKey ${key}` },
    });
    if (!res.ok) throw new Error(`Garmin token ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const token = (await res.text()).trim();
    let exp = now + 23 * 3600;
    try {
      const p = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (typeof p.exp === "number") exp = p.exp;
    } catch {}
    this.garminToken = { token, exp };
    if (kv) await kv.put("garmin_personal_token", JSON.stringify(this.garminToken), { expirationTtl: Math.min(86400, Math.max(60, Math.floor(exp - now))) });
    return token;
  }

  private async garmin(path: string, params: Record<string, string> = {}) {
    const qs = new URLSearchParams(params).toString();
    const url = `${GARMIN_BASE}${path}${qs ? `?${qs}` : ""}`;
    let res = await fetch(url, { headers: { Accept: "application/json", Authorization: `Bearer ${await this.garminBearer()}` } });
    if (res.status === 401) res = await fetch(url, { headers: { Accept: "application/json", Authorization: `Bearer ${await this.garminBearer(true)}` } });
    if (!res.ok) throw new Error(`Garmin ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;

    this.server.tool(
      "getRecentActivities",
      { days: z.number().optional().describe("Days back, default 14") },
      async ({ days = 14 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getWellness",
      { days: z.number().optional().describe("Days back, default 7") },
      async ({ days = 7 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      { days: z.number().optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const today = new Date().toISOString().slice(0, 10);
        const newest = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${today}&newest=${newest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "createWorkout",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Ride, Swim, etc."),
        description: z.string().describe("Structured steps, e.g. '- 10m Z2\\n- 6x800m Z4, 400m Z1 jog\\n- 10m Z2'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "updateWorkout",
      {
        eventId: z.number().describe("Event ID from listUpcomingEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "deleteEvent",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getActivityTrack",
      {
        activityId: z
          .string()
          .regex(/^(latest|i?[0-9]{1,15})$/)
          .describe("Activity id from getRecentActivities (e.g. i221425875), or 'latest' for the most recent run"),
        maxPoints: z.number().int().min(50).max(1000).optional().describe("Downsample to at most this many points, default 400"),
        trimMeters: z.number().min(0).max(1000).optional().describe("Privacy: drop the first and last N meters of the route, default 200"),
      },
      async ({ activityId, maxPoints = 400, trimMeters = 200 }) => {
        let id = activityId;
        let meta: Record<string, unknown> = {};
        if (id === "latest") {
          const oldest = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
          const acts = (await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`)) as any[];
          const runs = (Array.isArray(acts) ? acts : []).filter((a) => a.type === "Run");
          runs.sort((a, b) => String(b.start_date_local).localeCompare(String(a.start_date_local)));
          if (!runs.length) return { content: [{ type: "text", text: JSON.stringify({ id: null, points: [] }) }] };
          id = String(runs[0].id);
        }
        const act = (await this.icu(`/activity/${id}`)) as any;
        meta = {
          id,
          name: act?.name ?? null,
          start: act?.start_date_local ?? null,
          description: act?.description ?? null,
        };
        const raw = (await this.icu(`/activity/${id}/streams.json?types=latlng,heartrate,distance,time,cadence,velocity_smooth,fixed_altitude,altitude,stance_time,vertical_oscillation,step_length`)) as any;
        const list: any[] = Array.isArray(raw) ? raw : Object.entries(raw ?? {}).map(([type, v]: [string, any]) => ({ type, ...(v ?? {}) }));
        const get = (t: string) => list.find((s) => s && s.type === t);
        const ll = get("latlng"), hr = get("heartrate"), dist = get("distance"), tm = get("time");
        const cad = get("cadence"), vel = get("velocity_smooth"), alt = get("fixed_altitude") ?? get("altitude"), gct = get("stance_time"), vosc = get("vertical_oscillation"), stl = get("step_length");
        const at = (st: any, i: number, k = 1) => (st?.data?.[i] == null ? null : r(st.data[i], k));
        const lat: number[] = ll?.data ?? [], lng: number[] = ll?.data2 ?? [];
        const n = Math.min(lat.length, lng.length);
        const d: number[] = dist?.data ?? [];
        const total = d.length ? d[d.length - 1] : 0;
        const keep: number[] = [];
        for (let i = 0; i < n; i++) {
          if (lat[i] == null || lng[i] == null) continue;
          if (d.length && (d[i] < trimMeters || d[i] > total - trimMeters)) continue;
          keep.push(i);
        }
        const step = Math.max(1, Math.ceil(keep.length / maxPoints));
        const r = (x: number, k: number) => (x == null ? null : Math.round(x * 10 ** k) / 10 ** k);
        const points = keep
          .filter((_, j) => j % step === 0)
          .map((i) => ({ lat: r(lat[i], 5), lng: r(lng[i], 5), hr: hr?.data?.[i] ?? null, dist_m: d.length ? Math.round(d[i]) : null, t_s: tm?.data?.[i] ?? null, speed_ms: at(vel, i, 2), cadence_spm: cad?.data?.[i] == null ? null : Math.round(cad.data[i] * 2), alt_m: at(alt, i, 1), gct_ms: at(gct, i, 0), vert_osc_mm: at(vosc, i, 0), step_len_mm: at(stl, i, 0) }));
        return { content: [{ type: "text", text: JSON.stringify({ ...meta, trimmed_m: trimMeters, points }) }] };
      },
    );

    this.server.tool(
      "setActivityDescription",
      {
        activityId: z.string().regex(/^i?[0-9]{1,15}$/).describe("Activity id from getRecentActivities"),
        description: z.string().max(4000).describe("New description (e.g. a run analysis). Replaces the existing description."),
      },
      async ({ activityId, description }) => {
        const data = await this.icu(`/activity/${activityId}`, { method: "PUT", body: JSON.stringify({ description }) });
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, id: activityId, description: (data as any)?.description ?? description }) }] };
      },
    );

    this.server.tool(
      "getActivityIntervals",
      {
        activityId: z.string().regex(/^i?[0-9]{1,15}$/).describe("Activity id from getRecentActivities"),
      },
      async ({ activityId }) => {
        const data = (await this.icu(`/activity/${activityId}/intervals`)) as any;
        const list: any[] = Array.isArray(data?.icu_intervals) ? data.icu_intervals : Array.isArray(data) ? data : [];
        const keys = [
          "type", "label", "start_index", "end_index", "start_time", "elapsed_time", "moving_time", "distance",
          "average_heartrate", "max_heartrate", "min_heartrate", "average_speed", "max_speed", "gap",
          "average_cadence", "average_stride", "average_stance_time", "average_vertical_oscillation",
          "average_step_length", "total_elevation_gain", "zone", "intensity", "training_load", "decoupling",
        ];
        const intervals = list.map((iv) => Object.fromEntries(keys.filter((k) => iv?.[k] !== undefined).map((k) => [k, iv[k]])));
        return { content: [{ type: "text", text: JSON.stringify({ id: activityId, count: intervals.length, intervals }) }] };
      },
    );

    // ---- Garmin Connect Personal API (read-only) ----
    const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    const ranged: Record<string, (s: string, e: string) => [string, Record<string, string>]> = {
      sleepSummaries: (s, e) => ["/sleep-service/sleep/dailySleepSummariesByDate", { startDate: s, endDate: e }],
      stress: (s, e) => [`/usersummary-service/stats/stress/daily/${s}/${e}`, {}],
      bodyBattery: (s, e) => ["/wellness-service/wellness/bodyBattery/reports/daily", { startDate: s, endDate: e }],
      dailySummaries: (s, e) => ["/usersummary-service/v2/dailysummaries", { startDate: s, endDate: e }],
      hrvSummaries: (s, e) => [`/hrv-service/hrv/daily/${s}/${e}`, {}],
      vo2max: (s, e) => [`/metrics-service/metrics/maxmet/daily/${s}/${e}`, {}],
      steps: (s, e) => [`/usersummary-service/stats/steps/daily/${s}/${e}`, {}],
      weight: (s, e) => [`/weight-service/weight/range/${s}/${e}`, {}],
      hydration: (s, e) => [`/usersummary-service/stats/hydration/daily/${s}/${e}`, {}],
    };
    const single: Record<string, (d: string) => [string, Record<string, string>]> = {
      sleep: (d) => ["/sleep-service/sleep/dailySleep", { date: d }],
      hrv: (d) => [`/hrv-service/hrv/${d}`, {}],
      heartRate: (d) => ["/wellness-service/wellness/dailyHeartRate", { date: d }],
      spo2: (d) => [`/wellness-service/wellness/daily/spo2acclimation/${d}`, {}],
      fitnessAge: (d) => [`/fitnessage-service/fitnessage/v2/${d}`, {}],
    };
    // Long time series (per-minute samples) are thinned to about maxSamples items so answers stay readable.
    const thin = (v: any, max: number): any => {
      if (Array.isArray(v)) {
        const step = v.length > max ? Math.ceil(v.length / max) : 1;
        const out = v.filter((_, i) => i % step === 0).map((x) => thin(x, max));
        return step > 1 ? { _thinned: true, originalLength: v.length, every: step, items: out } : out;
      }
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, thin(x, max)]));
      return v;
    };

    this.server.tool(
      "garminHealth",
      {
        metric: z
          .enum(["heartRateZones", ...Object.keys(single), ...Object.keys(ranged)] as [string, ...string[]])
          .describe(
            "Garmin Connect data. Per day (use date): sleep (stages, score, skin temp if present), hrv, heartRate (all-day), spo2, fitnessAge. " +
              "Per range (startDate/endDate, max 31 days): sleepSummaries, stress, bodyBattery, dailySummaries, hrvSummaries, vo2max, steps, weight, hydration. " +
              "No dates: heartRateZones.",
          ),
        date: day.optional().describe("YYYY-MM-DD, for per-day metrics"),
        startDate: day.optional().describe("YYYY-MM-DD, for range metrics"),
        endDate: day.optional().describe("YYYY-MM-DD, for range metrics (inclusive)"),
        maxSamples: z.number().int().min(10).max(2000).optional().describe("Thin long time series to about this many items, default 120"),
      },
      async ({ metric, date, startDate, endDate, maxSamples = 120 }) => {
        let path: string, params: Record<string, string>;
        if (metric in single) {
          if (!date) throw new Error(`${metric} needs date`);
          [path, params] = single[metric](date);
        } else if (metric in ranged) {
          if (!startDate || !endDate) throw new Error(`${metric} needs startDate and endDate`);
          if ((Date.parse(endDate) - Date.parse(startDate)) / 86400000 > 31) throw new Error("range is limited to 31 days");
          [path, params] = ranged[metric](startDate, endDate);
        } else {
          [path, params] = ["/biometric-service/heartRateZones/v2", {}];
        }
        const data = await this.garmin(path, params);
        return { content: [{ type: "text", text: JSON.stringify({ metric, data: thin(data, maxSamples) }) }] };
      },
    );
  }
}

function esc(s: string) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${esc(error)}</p>
  <form method="post">
    <input type="hidden" name="state" value="${esc(state)}">
    <input type="password" name="password" placeholder="Password" autofocus
           style="width:100%;padding:.5rem;margin-bottom:.5rem">
    <button style="width:100%;padding:.5rem">Authorize</button>
  </form></body>`;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const html = { "content-type": "text/html;charset=utf-8" };

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: html });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (String(body.get("password")) !== env.MCP_PASSWORD) {
      return new Response(loginPage(state, "Wrong password"), { status: 401, headers: html });
    }

    const info = JSON.parse(atob(state));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
