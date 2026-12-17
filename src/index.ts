import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";

const BASE = "https://intervals.icu/api/v1";

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Intervals.icu", version: "1.2.2" });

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

  // Harry's comments on one activity (intervals.icu keeps them in a per-activity chat).
  // Never throws: a failure comes back as a single { error } entry so the caller carries on.
  // Raw message fields confirmed 29 Nov 2026: `content` (text), `name` (author), `created`.
  private async activityNotes(activityId: string) {
    try {
      const data: any = await this.icu(`/activity/${encodeURIComponent(activityId)}/messages`);
      const list: any[] = Array.isArray(data) ? data : data?.messages ?? [];
      return list.map((m) => ({
        created: m.created ?? null,
        from: m.name ?? m.athlete_id ?? null,
        text: m.content ?? m.message ?? m.text ?? null,
      }));
    } catch (e) {
      return [{ error: String(e) }];
    }
  }

  // Attach notes to every activity that has a comment thread. One at a time, to stay well
  // inside intervals.icu's rate limit; a failed fetch only affects that activity.
  private async attachNotes(acts: any[]) {
    for (const a of acts) {
      if (a?.icu_chat_id) a.notes = await this.activityNotes(a.id);
    }
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;

    this.server.tool(
      "getRecentActivities",
      "Completed activities. Window: last `days` days, or `oldest`/`newest` dates (YYYY-MM-DD) for any " +
        "period (no 3-4 week limit). `compact` (default true) keeps only the fields used for coaching " +
        "(~10x smaller); compact:false returns the full intervals.icu records. `type` filters by sport " +
        "(substring, e.g. Run, Ride, Swim). Activities with comments get a `notes` array.",
      {
        days: z.number().optional().describe("Days back, default 14 (ignored if oldest is given)"),
        oldest: z.string().optional().describe("Start date YYYY-MM-DD"),
        newest: z.string().optional().describe("End date YYYY-MM-DD (inclusive), default today"),
        type: z.string().optional().describe("Sport filter, substring match on type, e.g. Run, Ride, Swim"),
        compact: z.boolean().optional().describe("Core coaching fields only (default true)"),
        notes: z.boolean().optional().describe("Attach activity comments as `notes` (default true)"),
      },
      async ({ days = 14, oldest, newest, type, compact = true, notes = true }) => {
        const from = oldest ?? new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const q = `oldest=${from}` + (newest ? `&newest=${newest}T23:59:59` : "");
        let data: any = await this.icu(`/athlete/${athlete}/activities?${q}`);
        if (!Array.isArray(data)) return { content: [{ type: "text", text: JSON.stringify(data) }] };
        if (type) data = data.filter((a: any) => String(a.type ?? "").toLowerCase().includes(type.toLowerCase()));
        if (notes) await this.attachNotes(data);
        const out = compact ? data.map(compactActivity) : data;
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getWellness",
      "Daily wellness (CTL/ATL fitness-fatigue, resting HR, HRV, sleep, weight, nutrition and custom " +
        "fields). Window: last `days` days or `oldest`/`newest` dates. `fields` keeps only the named " +
        "fields (the date `id` is always kept).",
      {
        days: z.number().optional().describe("Days back, default 7 (ignored if oldest is given)"),
        oldest: z.string().optional().describe("Start date YYYY-MM-DD"),
        newest: z.string().optional().describe("End date YYYY-MM-DD (inclusive)"),
        fields: z.array(z.string()).optional().describe('e.g. ["ctl","atl","restingHR","hrv","sleepSecs","weight"]'),
      },
      async ({ days = 7, oldest, newest, fields }) => {
        const from = oldest ?? new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const q = `oldest=${from}` + (newest ? `&newest=${newest}` : "");
        let data: any = await this.icu(`/athlete/${athlete}/wellness?${q}`);
        if (fields?.length && Array.isArray(data)) {
          data = data.map((d: any) => Object.fromEntries([["id", d.id], ...fields.map((f) => [f, d[f] ?? null])]));
        }
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      "Planned workouts/events from the intervals.icu calendar, from `daysBack` days ago to `days` days " +
        "ahead. `compact` (default true) drops the parsed step/zone data; use compact:false to inspect " +
        "workout_doc.",
      {
        days: z.number().optional().describe("Days ahead, default 14"),
        daysBack: z.number().optional().describe("Days back to include, default 0"),
        compact: z.boolean().optional().describe("Drop workout_doc and zone data (default true)"),
      },
      async ({ days = 14, daysBack = 0, compact = true }) => {
        const oldest = new Date(Date.now() - daysBack * 86400000).toISOString().slice(0, 10);
        const newest = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        const data: any = await this.icu(`/athlete/${athlete}/events?oldest=${oldest}&newest=${newest}T23:59:59`);
        const out = compact && Array.isArray(data) ? data.map(compactEvent) : data;
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getWeekSummary",
      "Mon-Sun weekly summaries: hours/km/load per sport done vs planned, KEY sessions planned/done, " +
        "end-of-week CTL/ATL (projected CTL for future weeks), average resting HR/HRV/sleep/weight. " +
        "Covers `weeksBack` complete weeks before the current week, the current week, and `weeksAhead` " +
        "weeks after it. `sessions` adds one compact row per activity (with notes).",
      {
        weeksBack: z.number().min(0).max(26).optional().describe("Weeks before the current one, default 1"),
        weeksAhead: z.number().min(0).max(8).optional().describe("Weeks after the current one, default 0"),
        sessions: z.boolean().optional().describe("Include per-activity rows (default false)"),
      },
      async ({ weeksBack = 1, weeksAhead = 0, sessions = false }) => {
        try {
          const data = await this.weekSummary(athlete, weeksBack, weeksAhead, sessions);
          return { content: [{ type: "text", text: JSON.stringify(data) }] };
        } catch (e) {
          return { content: [{ type: "text", text: `getWeekSummary failed: ${String(e)}` }], isError: true };
        }
      },
    );

    this.server.tool(
      "getAthleteSettings",
      "Read-only: current athlete settings from intervals.icu: weight, resting HR, and per-sport FTP, " +
        "LTHR, max HR, threshold pace and zones. Use to check thresholds/zones after tests.",
      {},
      async () => {
        const a: any = await this.icu(`/athlete/${athlete}`);
        const out = {
          weight: a.icu_weight ?? a.weight ?? null,
          restingHR: a.icu_resting_hr ?? null,
          sportSettings: (a.sportSettings ?? []).map((s: any) => ({
            types: s.types ?? null,
            ftp: s.ftp ?? null,
            lthr: s.lthr ?? null,
            max_hr: s.max_hr ?? null,
            threshold_pace: s.threshold_pace ?? null,
            pace_units: s.pace_units ?? null,
            sweet_spot_min: s.sweet_spot_min ?? null,
            sweet_spot_max: s.sweet_spot_max ?? null,
            power_zones: s.power_zones ?? null,
            power_zone_names: s.power_zone_names ?? null,
            hr_zones: s.hr_zones ?? null,
            hr_zone_names: s.hr_zone_names ?? null,
            pace_zones: s.pace_zones ?? null,
            pace_zone_names: s.pace_zone_names ?? null,
          })),
        };
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getGear",
      "Read-only: gear from intervals.icu (bikes, shoes, wetsuits...) with distance (km), hours, " +
        "activity count, components and service reminders. Retired gear is left out unless " +
        "includeRetired. `raw` returns the first two items unchanged (for checking field names).",
      {
        includeRetired: z.boolean().optional().describe("Include retired gear (default false)"),
        raw: z.boolean().optional().describe("Return the first two raw intervals.icu items (default false)"),
      },
      async ({ includeRetired = false, raw = false }) => {
        try {
          const data: any = await this.icu(`/athlete/${athlete}/gear`);
          const list: any[] = Array.isArray(data) ? data : data?.gear ?? [];
          if (raw) return { content: [{ type: "text", text: JSON.stringify(list.slice(0, 2)) }] };
          const byId = new Map(list.map((g) => [String(g?.id), g]));
          let top = list.filter((g) => !g?.component);
          if (!includeRetired) top = top.filter((g) => !isRetired(g));
          const out = top.map((g) => {
            const c = compactGear(g, byId);
            if (!includeRetired) c.components = c.components.filter((x) => !isRetired(x));
            return c;
          });
          return { content: [{ type: "text", text: JSON.stringify(out) }] };
        } catch (e) {
          return { content: [{ type: "text", text: `getGear failed: ${String(e)}` }], isError: true };
        }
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
      "getActivityIntervals",
      "Per-interval (lap/set) data for one activity: distance, time, pace, cadence/stroke rate, " +
        "distance per stroke, HR, power. Pass an activity id from getRecentActivities, e.g. 'i197095279'.",
      { activityId: z.string().describe("intervals.icu activity id, e.g. i197095279") },
      async ({ activityId }) => {
        const data: any = await this.icu(`/activity/${encodeURIComponent(activityId)}/intervals`);
        // keep only non-null scalar fields so the result stays small
        const out = {
          id: data.id ?? activityId,
          intervals: (data.icu_intervals ?? []).map(slimScalars),
          groups: (data.icu_groups ?? []).map(slimScalars),
        };
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getActivityMessages",
      "Harry's comments/notes on one activity (the intervals.icu comments box). Pass an activity id " +
        "from getRecentActivities, e.g. 'i197095279'. Only activities with icu_chat_id set have any.",
      { activityId: z.string().describe("intervals.icu activity id, e.g. i197095279") },
      async ({ activityId }) => {
        const notes = await this.activityNotes(activityId);
        return { content: [{ type: "text", text: JSON.stringify({ id: activityId, notes }) }] };
      },
    );

    this.server.tool(
      "getCalendarEvents",
      "Upcoming events from Harry's public iCloud calendars (Home, Work, Harry): titles, UK-local times, " +
        "locations, recurring events expanded. Use for training planning.",
      {
        days: z.number().min(1).max(60).optional().describe("Days ahead from today, default 21"),
        calendar: z.string().optional().describe("Only this calendar name, e.g. Home"),
      },
      async ({ days = 21, calendar }) => {
        let urls: Record<string, string>;
        try {
          urls = JSON.parse(this.env.CALENDAR_URLS);
        } catch {
          return {
            content: [{ type: "text", text: "CALENDAR_URLS secret is missing or not valid JSON" }],
            isError: true,
          };
        }
        const from = calTodayStart();
        const to = from + days * CAL_DAY;
        const wanted = Object.entries(urls).filter(
          ([name]) => !calendar || name.toLowerCase() === calendar.toLowerCase(),
        );
        const results = await Promise.all(
          wanted.map(async ([name, url]) => {
            try {
              const res = await fetch(url.replace(/^webcal:\/\//i, "https://"));
              if (!res.ok) return { name, error: `HTTP ${res.status}`, events: [] as any[] };
              return { name, error: "", events: calEventsFromIcs(await res.text(), name, from, to) };
            } catch (e) {
              return { name, error: String(e), events: [] as any[] };
            }
          }),
        );
        const events = results.flatMap((r) => r.events).sort((a, b) => a._t - b._t);
        events.forEach((e) => delete e._t);
        const errors = results.filter((r) => r.error).map((r) => `${r.name}: ${r.error}`);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                window: `${calFmt(from, true)} to ${calFmt(to - CAL_DAY, true)}`,
                events,
                ...(errors.length ? { errors } : {}),
              }),
            },
          ],
        };
      },
    );

    this.server.tool(
      "getPoolTimetable",
      "Leys Pools (Oxford) lane-swimming slots for the days ahead, from the More Leisure timetable page " +
        "(~31 days published). Use when planning swims.",
      {
        days: z.number().min(1).max(31).optional().describe("Days ahead, default 14"),
        activity: z.string().optional().describe('Session name filter, default "Lane Swimming"'),
      },
      async ({ days = 14, activity = "Lane Swimming" }) => {
        try {
          const data = await poolTimetable(days, activity);
          return { content: [{ type: "text", text: JSON.stringify(data) }] };
        } catch (e) {
          return { content: [{ type: "text", text: `getPoolTimetable failed: ${String(e)}` }], isError: true };
        }
      },
    );

    this.server.tool(
      "getWeather",
      "Daily weather forecast for the Oxford–Harwell commute (Open-Meteo): rain, snow, wind, temps, " +
        "sunrise/sunset, plus 06:00, 08:00 and 18:00 snapshots. Use when deciding commute rides vs KICKR.",
      { days: z.number().min(1).max(16).optional().describe("Days ahead, default 7") },
      async ({ days = 7 }) => {
        try {
          const data = await weatherForecast(days);
          return { content: [{ type: "text", text: JSON.stringify(data) }] };
        } catch (e) {
          return { content: [{ type: "text", text: `getWeather failed: ${String(e)}` }], isError: true };
        }
      },
    );

    this.server.tool(
      "getClubRides",
      "Upcoming Cowley Road Condors club rides from the public ride list (~next few days): date, time, " +
        "type, title, speed on flat (kph), distance, elevation, riders signed up, start, route and details " +
        "links. Use on Thu/Fri to pick a weekend long ride. Read-only: cannot join or book.",
      {
        type: z.enum(["road", "offroad", "all"]).optional().describe('Ride type filter, default "road"'),
        minKm: z.number().optional().describe("Only rides at least this long"),
      },
      async ({ type = "road", minKm }) => {
        try {
          const res = await fetch(CONDORS_URL, {
            headers: { "User-Agent": "Mozilla/5.0 (compatible; harry-training-planner)" },
          });
          if (!res.ok) throw new Error(`ride.cowleyroadcondors.cc returned HTTP ${res.status}`);
          let rides = parseClubRides(tokeniseRidesHtml(await res.text()));
          const parsedCount = rides.length;
          if (type !== "all") {
            rides = rides.filter((r) =>
              type === "road" ? /road ride/i.test(r.type ?? "") : /off/i.test(r.type ?? ""),
            );
          }
          if (minKm) rides = rides.filter((r) => (r.distanceKm ?? 0) >= minKm);
          const note =
            parsedCount === 0 ? "No rides parsed: the page may be empty this week, or its layout changed." : undefined;
          return { content: [{ type: "text", text: JSON.stringify({ source: CONDORS_URL, note, rides }) }] };
        } catch (e) {
          return { content: [{ type: "text", text: `getClubRides failed: ${String(e)}` }], isError: true };
        }
      },
    );
  }

  // Weekly summaries for getWeekSummary (and the progress dashboard). Weeks run Mon-Sun, UK time.
  private async weekSummary(athlete: string, weeksBack: number, weeksAhead: number, sessions: boolean) {
    const today = calTodayStart();
    const thisMonday = today - ((new Date(today).getUTCDay() + 6) % 7) * CAL_DAY;
    const start = thisMonday - weeksBack * 7 * CAL_DAY;
    const end = thisMonday + (weeksAhead + 1) * 7 * CAL_DAY - CAL_DAY; // last day, inclusive
    const oldest = calFmt(start, true);
    const newest = calFmt(end, true);

    const [actsRaw, eventsRaw, wellRaw] = await Promise.all([
      this.icu(`/athlete/${athlete}/activities?oldest=${oldest}&newest=${newest}T23:59:59`),
      this.icu(`/athlete/${athlete}/events?oldest=${oldest}&newest=${newest}T23:59:59`),
      this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}&newest=${newest}`),
    ]);
    const acts: any[] = Array.isArray(actsRaw) ? actsRaw : [];
    const events: any[] = (Array.isArray(eventsRaw) ? eventsRaw : []).filter((e) => e.category === "WORKOUT");
    const well: any[] = Array.isArray(wellRaw) ? wellRaw : [];
    if (sessions) await this.attachNotes(acts);

    const todayStr = calFmt(today, true);
    const weeks: any[] = [];
    for (let w = start; w <= end; w += 7 * CAL_DAY) {
      const ws = calFmt(w, true);
      const we = calFmt(w + 6 * CAL_DAY, true);
      const inWeek = (d: any) => {
        const s = String(d ?? "").slice(0, 10);
        return s >= ws && s <= we;
      };
      const wa = acts.filter((a) => inWeek(a.start_date_local));
      const wp = events.filter((e) => inWeek(e.start_date_local));
      const wwell = well.filter((x) => inWeek(x.id)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const status = we < todayStr ? "past" : ws > todayStr ? "future" : "current";

      // intervals.icu doesn't always pair an activity with its planned event (e.g. done at a
      // different time of day), so also accept an unpaired same-day, same-sport match.
      const day = (d: any) => String(d ?? "").slice(0, 10);
      const matchedEvent = (e: any) =>
        !!e.paired_activity_id ||
        wa.some((a) => !a.paired_event_id && day(a.start_date_local) === day(e.start_date_local) && sportOf(a.type) === sportOf(e.type));
      const matchedActivity = (a: any) =>
        !!a.paired_event_id ||
        wp.some((e) => !e.paired_activity_id && day(e.start_date_local) === day(a.start_date_local) && sportOf(e.type) === sportOf(a.type));
      const key = wp.filter((e) => /\bKEY\b/.test(e.name ?? ""));
      const keyDone = key.filter(matchedEvent);
      // actual CTL/ATL = latest wellness day up to today; later days are intervals.icu projections
      const lastWell = [...wwell].reverse().find((x) => typeof x.ctl === "number" && String(x.id) <= todayStr);
      const lastProj = [...wwell].reverse().find((x) => typeof x.ctl === "number");
      const lastPlanned = [...wp].reverse().find((e) => typeof e.icu_ctl === "number");
      const avg = (k: string, scale = 1) => {
        const v = wwell.map((x) => x[k]).filter((n) => typeof n === "number");
        return v.length ? round((v.reduce((s, n) => s + n, 0) / v.length) * scale, 1) : null;
      };

      weeks.push({
        week: ws,
        end: we,
        status,
        done: status === "future" ? null : sportTotals(wa),
        planned: sportTotals(wp),
        draftsPlanned: wp.filter((e) => /^DRAFT/i.test(e.name ?? "")).length,
        key: {
          planned: key.length,
          done: keyDone.length,
          // only sessions whose day has passed count as missed
          missed: key
            .filter((e) => !matchedEvent(e) && day(e.start_date_local) < todayStr)
            .map((e) => e.name),
        },
        ctl: lastWell ? round(lastWell.ctl, 1) : null,
        atl: lastWell && typeof lastWell.atl === "number" ? round(lastWell.atl, 1) : null,
        // end-of-week projection: intervals.icu's projected wellness CTL, else the last planned event's
        projectedCtl:
          status === "past" ? null : lastProj ? round(lastProj.ctl, 1) : lastPlanned ? round(lastPlanned.icu_ctl, 1) : null,
        restingHR: avg("restingHR"),
        hrv: avg("hrv"),
        sleepHours: avg("sleepSecs", 1 / 3600),
        weight: avg("weight"),
        ...(sessions ? { sessions: wa.map((a) => ({ ...sessionRow(a), planned: matchedActivity(a) })) } : {}),
      });
    }
    return { window: `${oldest} to ${newest}`, today: todayStr, weeks };
  }
}

// ---------------------------------------------------------------------
// Compact shapes and weekly totals (getRecentActivities, listUpcomingEvents, getWeekSummary)
// ---------------------------------------------------------------------
const ACTIVITY_FIELDS = [
  "id", "start_date_local", "type", "name", "description", "trainer", "commute", "race",
  "moving_time", "elapsed_time", "distance", "total_elevation_gain",
  "icu_training_load", "icu_ctl", "icu_atl", "icu_intensity",
  "average_heartrate", "max_heartrate", "icu_average_watts", "icu_weighted_avg_watts",
  "icu_variability_index", "decoupling", "icu_efficiency_factor", "icu_power_hr",
  "average_speed", "pace", "gap", "average_cadence", "average_stride",
  "lengths", "pool_length", "kg_lifted", "carbs_used", "carbs_ingested",
  "icu_rpe", "feel", "session_rpe", "compliance", "paired_event_id",
  "device_name", "average_temp", "icu_chat_id", "interval_summary",
  "icu_hr_zone_times", "notes",
];

// Gear: field names not yet confirmed against a live response (check with getGear raw:true),
// so every field falls back through likely names and ends at null.
function num1(v: unknown, div = 1) {
  const n = typeof v === "number" ? v : v == null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? Math.round((n / div) * 10) / 10 : null;
}

function isRetired(g: any) {
  const r = g?.retired ?? g?.retired_date ?? null;
  return r === true || (typeof r === "string" && r !== "") || (typeof r === "number" && r > 0);
}

function gearKm(g: any) {
  return num1(g?.distance ?? g?.distance_m ?? null, 1000);
}

// intervals.icu gear `time` is in seconds.
function gearHours(g: any) {
  return num1(g?.time ?? null, 3600);
}

// activity_filters → short text, e.g. [{field_id:"type",value:["Run"]},{field_id:"race",value:["race"],not:true}]
// → "Run, not race".
function gearUsedFor(filters: unknown) {
  if (!Array.isArray(filters) || !filters.length) return null;
  const parts = filters
    .map((f: any) => {
      const v = Array.isArray(f?.value) ? f.value.join("/") : f?.value ?? f?.field_id ?? "";
      const s = String(v).trim();
      return s ? (f?.not ? `not ${s}` : s) : "";
    })
    .filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

// A reminder limit of 0 means "not used": its limit/used pair is left out.
function compactGearReminder(r: any) {
  const out: Record<string, unknown> = {
    name: r?.name ?? null,
    percentUsed: r?.percent_used ?? null,
  };
  if (Number(r?.distance) > 0) {
    out.limitKm = num1(r.distance, 1000);
    out.usedKm = num1(r?.distance_used ?? null, 1000);
  }
  if (Number(r?.days) > 0) {
    out.limitDays = r.days;
    out.usedDays = r?.days_used ?? null;
  }
  out.lastReset = r?.last_reset ?? null;
  return out;
}

function gearReminders(g: any) {
  return (Array.isArray(g?.reminders) ? g.reminders : []).map(compactGearReminder);
}

function compactGear(g: any, byId: Map<string, any>) {
  let comps: any[] = Array.isArray(g?.components) ? g.components : [];
  if (!comps.length && Array.isArray(g?.component_ids)) {
    comps = g.component_ids.map((id: any) => byId.get(String(id))).filter(Boolean);
  }
  return {
    id: g?.id ?? null,
    name: g?.name ?? null,
    type: g?.type ?? null,
    km: gearKm(g),
    hours: gearHours(g),
    activities: g?.activities ?? g?.activity_count ?? null,
    retired: g?.retired ?? null,
    purchased: g?.purchased ?? null,
    usedFor: gearUsedFor(g?.activity_filters),
    components: comps.map((c: any) => ({
      name: c?.name ?? null,
      type: c?.type ?? null,
      km: gearKm(c),
      hours: gearHours(c),
      retired: c?.retired ?? null,
      reminders: gearReminders(c),
    })),
    reminders: gearReminders(g),
  };
}

function compactActivity(a: any) {
  const out: Record<string, unknown> = {};
  for (const f of ACTIVITY_FIELDS) if (a[f] !== null && a[f] !== undefined) out[f] = a[f];
  // power zone times come as [{id, secs}]; keep them as a small {Z1: secs, ...} map
  if (Array.isArray(a.icu_zone_times)) {
    out.power_zone_secs = Object.fromEntries(a.icu_zone_times.map((z: any) => [z.id, z.secs]));
  }
  return out;
}

const EVENT_FIELDS = [
  "id", "start_date_local", "category", "type", "name", "description",
  "moving_time", "distance", "icu_training_load", "icu_ctl", "icu_atl", "paired_activity_id",
];

function compactEvent(e: any) {
  const out: Record<string, unknown> = {};
  for (const f of EVENT_FIELDS) if (e[f] !== null && e[f] !== undefined) out[f] = e[f];
  if (e.workout_doc) {
    out.parsed = { duration: e.workout_doc.duration ?? null, distance: e.workout_doc.distance ?? null };
  }
  return out;
}

function sportOf(type: string) {
  const t = String(type ?? "");
  if (/ride/i.test(t)) return "bike";
  if (/run/i.test(t)) return "run";
  if (/swim/i.test(t)) return "swim";
  if (/weight|strength/i.test(t)) return "strength";
  return "other";
}

function round(n: number, dp = 0) {
  const k = 10 ** dp;
  return Math.round(n * k) / k;
}

// hours, km and load per sport plus a total; works for activities and planned events
function sportTotals(items: any[]) {
  const by: Record<string, { n: number; hours: number; km: number; load: number }> = {};
  const total = { n: 0, hours: 0, km: 0, load: 0 };
  for (const x of items) {
    const s = sportOf(x.type);
    by[s] ??= { n: 0, hours: 0, km: 0, load: 0 };
    const h = (x.moving_time ?? 0) / 3600;
    const km = (x.distance ?? 0) / 1000;
    const load = x.icu_training_load ?? 0;
    for (const t of [by[s], total]) {
      t.n += 1;
      t.hours += h;
      t.km += km;
      t.load += load;
    }
  }
  const tidy = (t: { n: number; hours: number; km: number; load: number }) => ({
    n: t.n, hours: round(t.hours, 2), km: round(t.km, 1), load: Math.round(t.load),
  });
  return { total: tidy(total), ...Object.fromEntries(Object.entries(by).map(([k, v]) => [k, tidy(v)])) };
}

function sessionRow(a: any) {
  return {
    id: a.id,
    date: String(a.start_date_local ?? "").slice(0, 16),
    type: a.type,
    name: a.name,
    min: a.moving_time ? Math.round(a.moving_time / 60) : null,
    km: a.distance ? round(a.distance / 1000, 1) : null,
    load: a.icu_training_load ?? null,
    avgHr: a.average_heartrate ?? null,
    avgW: a.icu_average_watts ?? null,
    np: a.icu_weighted_avg_watts ?? null,
    vi: a.icu_variability_index ? round(a.icu_variability_index, 2) : null,
    decoupling: typeof a.decoupling === "number" ? round(a.decoupling, 1) : null,
    rpe: a.icu_rpe ?? null,
    feel: a.feel ?? null,
    planned: a.paired_event_id ? true : false,
    ...(a.notes ? { notes: a.notes } : {}),
  };
}

// Keep only non-null scalar fields (numbers, strings, booleans) so results stay small.
function slimScalars(o: any) {
  return Object.fromEntries(
    Object.entries(o ?? {}).filter(
      ([, v]) => v !== null && ["number", "string", "boolean"].includes(typeof v),
    ),
  );
}

function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${error}</p>
  <form method="post">
    <input type="hidden" name="state" value="${state}">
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

// ---------------------------------------------------------------------
// Calendar helpers (used by getCalendarEvents)
// Times are held as UK-local wall-clock milliseconds, so recurring events
// keep their local time when the clocks change.
// ---------------------------------------------------------------------
const CAL_DAY = 86400000;

function calLondonParts(d: Date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value])
  );
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
}

function calTodayStart() {
  const now = calLondonParts(new Date());
  return now - (now % CAL_DAY);
}

function calFmt(t: number, dateOnly = false) {
  const s = new Date(t).toISOString();
  return dateOnly ? s.slice(0, 10) : s.slice(0, 16).replace("T", " ");
}

// value like 20261015T183000Z, 20261015T183000, 20261015
function calParseDate(value: string, params: string) {
  const v = value.trim();
  const y = +v.slice(0, 4), mo = +v.slice(4, 6) - 1, d = +v.slice(6, 8);
  if (/VALUE=DATE(?!-)/i.test(params) || v.length === 8) {
    return { t: Date.UTC(y, mo, d), allDay: true };
  }
  const h = +v.slice(9, 11), mi = +v.slice(11, 13), s = +v.slice(13, 15) || 0;
  if (v.endsWith("Z")) return { t: calLondonParts(new Date(Date.UTC(y, mo, d, h, mi, s))), allDay: false };
  return { t: Date.UTC(y, mo, d, h, mi, s), allDay: false }; // TZID / floating: taken as UK local
}

function calUnescape(s: string) {
  return s.replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\").trim();
}

function calEventsFromIcs(text: string, calName: string, from: number, to: number) {
  const lines = text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
  const evs: any[] = [];
  let cur: any = null;
  let depth = 0; // >0 while inside a nested block (e.g. VALARM)
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = { exdates: new Set<number>() }; continue; }
    if (!cur) continue;
    if (line.startsWith("BEGIN:")) { depth++; continue; }
    if (line.startsWith("END:") && depth > 0) { depth--; continue; }
    if (depth > 0) continue;
    if (line === "END:VEVENT") { evs.push(cur); cur = null; continue; }
    const c = line.indexOf(":");
    if (c < 0) continue;
    const head = line.slice(0, c), value = line.slice(c + 1);
    const semi = head.indexOf(";");
    const name = (semi < 0 ? head : head.slice(0, semi)).toUpperCase();
    const params = semi < 0 ? "" : head.slice(semi + 1);
    switch (name) {
      case "UID": cur.uid = value; break;
      case "SUMMARY": cur.summary = calUnescape(value); break;
      case "LOCATION": cur.location = calUnescape(value); break;
      case "STATUS": cur.status = value.toUpperCase(); break;
      case "DTSTART": { const p = calParseDate(value, params); cur.start = p.t; cur.allDay = p.allDay; break; }
      case "DTEND": cur.end = calParseDate(value, params).t; break;
      case "DURATION": cur.durationStr = value; break;
      case "RRULE":
        cur.rrule = Object.fromEntries(value.split(";").map((kv) => kv.split("=") as [string, string]));
        break;
      case "EXDATE":
        for (const v of value.split(",")) cur.exdates.add(calParseDate(v, params).t);
        break;
      case "RECURRENCE-ID": cur.recurrenceId = calParseDate(value, params).t; break;
    }
  }

  // durations
  for (const e of evs) {
    if (e.start === undefined) continue;
    if (e.end === undefined && e.durationStr) {
      const m = e.durationStr.match(/P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/);
      const ms = m ? (((+m[1] || 0) * 7 + (+m[2] || 0)) * 24 * 3600 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0)) * 1000 : 0;
      e.end = e.start + ms;
    }
    if (e.end === undefined) e.end = e.start + (e.allDay ? CAL_DAY : 0);
  }

  // instances replaced by edited one-offs (RECURRENCE-ID)
  const overridden = new Map<string, Set<number>>();
  for (const e of evs) {
    if (e.recurrenceId !== undefined && e.uid) {
      if (!overridden.has(e.uid)) overridden.set(e.uid, new Set());
      overridden.get(e.uid)!.add(e.recurrenceId);
    }
  }

  const out: any[] = [];
  for (const e of evs) {
    if (e.start === undefined || e.status === "CANCELLED") continue;
    const dur = e.end - e.start;
    const skip = (e.recurrenceId === undefined && overridden.get(e.uid)) || new Set<number>();
    for (const t of calExpand(e, from, to)) {
      if (skip.has(t)) continue;
      out.push({
        _t: t,
        calendar: calName,
        title: e.summary ?? "(no title)",
        start: calFmt(t, e.allDay),
        end: e.allDay ? calFmt(t + dur - CAL_DAY, true) : calFmt(t + dur),
        ...(e.allDay ? { allDay: true } : {}),
        ...(e.location ? { location: e.location } : {}),
      });
    }
  }
  return out;
}

function calExpand(e: any, from: number, to: number): number[] {
  const dur = Math.max(e.end - e.start, 1);
  const inWindow = (t: number) => t < to && t + dur > from;
  if (!e.rrule || e.recurrenceId !== undefined) return inWindow(e.start) ? [e.start] : [];

  const r = e.rrule;
  const interval = parseInt(r.INTERVAL || "1", 10);
  const count = r.COUNT ? parseInt(r.COUNT, 10) : Infinity;
  const until = r.UNTIL ? calParseDate(r.UNTIL, "").t : Infinity;
  const tod = e.start % CAL_DAY;
  const out: number[] = [];
  let n = 0;
  let stop = false;
  // returns false once the series has ended or passed the window
  const take = (t: number) => {
    if (t < e.start) return true;
    if (t > until || n >= count || t >= to) { stop = true; return false; }
    n++;
    if (!e.exdates.has(t) && inWindow(t)) out.push(t);
    return true;
  };
  const DOW: Record<string, number> = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 }; // Monday-based

  for (let k = 0; k < 5000 && !stop; k++) {
    if (r.FREQ === "DAILY") {
      take(e.start + k * interval * CAL_DAY);
    } else if (r.FREQ === "WEEKLY") {
      const dayStart = e.start - tod;
      const monday = dayStart - ((new Date(dayStart).getUTCDay() + 6) % 7) * CAL_DAY;
      const weekStart = monday + k * interval * 7 * CAL_DAY;
      const days = r.BYDAY
        ? r.BYDAY.split(",").map((d: string) => DOW[d.replace(/[^A-Z]/g, "")]).filter((d: number) => d !== undefined).sort()
        : [(new Date(dayStart).getUTCDay() + 6) % 7];
      for (const d of days) if (!take(weekStart + d * CAL_DAY + tod)) break;
    } else if (r.FREQ === "MONTHLY") {
      const s = new Date(e.start);
      const y = s.getUTCFullYear(), m = s.getUTCMonth() + k * interval;
      const nth = r.BYDAY && r.BYDAY.match(/^(-?\d)([A-Z]{2})$/);
      if (nth) {
        const want = DOW[nth[2]], which = +nth[1];
        let t: number;
        if (which > 0) {
          const first = Date.UTC(y, m, 1);
          const off = (want - ((new Date(first).getUTCDay() + 6) % 7) + 7) % 7;
          t = first + (off + (which - 1) * 7) * CAL_DAY;
        } else {
          const last = Date.UTC(y, m + 1, 0);
          const off = (((new Date(last).getUTCDay() + 6) % 7) - want + 7) % 7;
          t = last - (off + (-which - 1) * 7) * CAL_DAY;
        }
        if (new Date(t).getUTCMonth() === new Date(Date.UTC(y, m, 1)).getUTCMonth()) take(t + tod);
        else if (Date.UTC(y, m, 1) >= to) stop = true;
      } else {
        const t = Date.UTC(y, m, s.getUTCDate()) + tod;
        if (new Date(t).getUTCDate() === s.getUTCDate()) take(t);
        else if (Date.UTC(y, m, 1) >= to) stop = true;
      }
    } else if (r.FREQ === "YEARLY") {
      const s = new Date(e.start);
      take(Date.UTC(s.getUTCFullYear() + k * interval, s.getUTCMonth(), s.getUTCDate()) + tod);
    } else {
      return inWindow(e.start) ? [e.start] : [];
    }
  }
  return out;
}

// ---------------------------------------------------------------------
// Pool timetable helpers (used by getPoolTimetable)
// The More Leisure page embeds ~31 days of sessions as JSON in a `data-days`
// attribute on <div data-timetable-component-mount data-title="Swim timetable">.
// ---------------------------------------------------------------------
const LEYS_URL = "https://www.moreleisure.com/leys-pools-leisure-centre/timetables/";

function htmlDecode(s: string) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// "6:30 AM" -> "06:30"
function to24h(t: string) {
  const m = String(t).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return t;
  let h = parseInt(m[1], 10) % 12;
  if (m[3].toUpperCase() === "PM") h += 12;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

async function poolTimetable(days: number, activity: string) {
  const res = await fetch(LEYS_URL, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; harry-training-planner)" },
  });
  if (!res.ok) throw new Error(`moreleisure.com returned HTTP ${res.status}`);

  // HTMLRewriter streams the ~1 MB page rather than holding it all as a string.
  const mounts: { title: string; days: string }[] = [];
  await new HTMLRewriter()
    .on("div[data-timetable-component-mount]", {
      element(el) {
        mounts.push({
          title: el.getAttribute("data-title") ?? "",
          days: el.getAttribute("data-days") ?? "[]",
        });
      },
    })
    .transform(res)
    .arrayBuffer();

  const swim = mounts.find((m) => /swim timetable/i.test(m.title));
  if (!swim) throw new Error("Swim timetable block not found on page (layout changed?)");

  const raw = swim.days.includes("&quot;") ? htmlDecode(swim.days) : swim.days;
  const parsed: { date: string; classes: any[] }[] = JSON.parse(raw);
  const from = calTodayStart();
  const today = calFmt(from, true);
  const end = calFmt(from + days * CAL_DAY, true);
  const want = activity.toLowerCase();

  return {
    pool: "Leys Pools & Leisure Centre",
    activity,
    window: `${today} to ${end}`,
    days: parsed
      .filter((d) => d.date >= today && d.date <= end)
      .map((d) => ({
        date: d.date,
        weekday: new Date(`${d.date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" }),
        slots: (d.classes ?? [])
          .filter((c) => String(c.name ?? "").toLowerCase().includes(want))
          .map((c) => ({ start: to24h(c.timeStart), end: to24h(c.timeEnd), spaces: c.spaces })),
      })),
  };
}

// ---------------------------------------------------------------------
// Weather helpers (used by getWeather) — Open-Meteo, free, no key.
// Centred on Abingdon, midpoint of the Oxford–Harwell commute.
// ---------------------------------------------------------------------
const WX_LAT = 51.67, WX_LON = -1.28;

async function weatherForecast(days: number) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${WX_LAT}&longitude=${WX_LON}` +
    `&timezone=Europe%2FLondon&forecast_days=${Math.min(days, 16)}&wind_speed_unit=kmh` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,` +
    `precipitation_probability_max,snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max,sunrise,sunset` +
    `&hourly=temperature_2m,apparent_temperature,precipitation,precipitation_probability,` +
    `snowfall,wind_speed_10m,wind_gusts_10m,wind_direction_10m`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Open-Meteo returned HTTP ${r.status}`);
  const w: any = await r.json();
  const h = w.hourly;

  const at = (date: string, hh: string) => {
    const i = h.time.indexOf(`${date}T${hh}:00`);
    if (i < 0) return null;
    return {
      temp: h.temperature_2m[i],
      feels: h.apparent_temperature[i],
      rain_mm: h.precipitation[i],
      rain_pct: h.precipitation_probability[i],
      snow_cm: h.snowfall[i],
      wind: h.wind_speed_10m[i],
      gusts: h.wind_gusts_10m[i],
      wind_dir: h.wind_direction_10m[i],
    };
  };

  const d = w.daily;
  return {
    location: "Abingdon (Oxford–Harwell commute midpoint)",
    units: "°C, mm, cm, km/h; weather_code is WMO",
    days: d.time.map((date: string, i: number) => ({
      date,
      code: d.weather_code[i],
      tmin: d.temperature_2m_min[i],
      tmax: d.temperature_2m_max[i],
      rain_mm: d.precipitation_sum[i],
      rain_pct: d.precipitation_probability_max[i],
      snow_cm: d.snowfall_sum[i],
      wind_max: d.wind_speed_10m_max[i],
      gust_max: d.wind_gusts_10m_max[i],
      sunrise: String(d.sunrise[i]).slice(11),
      sunset: String(d.sunset[i]).slice(11),
      at_0600: at(date, "06"),
      commute_am_0800: at(date, "08"),
      commute_pm_1800: at(date, "18"),
    })),
  };
}

// ---------------------------------------------------------------------
// Club rides helpers (used by getClubRides) — Cowley Road Condors public ride list.
// Next.js page with no API/feed: fetch the server-rendered HTML, flatten <main> to text
// tokens (links kept as "@@HREF <url>"), then walk date headers and HH:MM ride starts.
// Parser tested 17 Dec 2026 against the live page. /rides/future needs a sign-in.
// ---------------------------------------------------------------------

const CONDORS_URL = "https://ride.cowleyroadcondors.cc/rides/upcoming";
const CONDORS_BASE = "https://ride.cowleyroadcondors.cc";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RIDE_LABELS = ["speed on flat", "distance", "riders", "start", "elevation"];

type ClubRide = {
  date: string;            // YYYY-MM-DD (year inferred)
  weekday?: string;
  time: string;            // HH:MM
  type?: string;           // "Road ride" | "Off road"
  title?: string;
  speedOnFlat?: string;    // free text as posted, e.g. "28 kph", "35-37 kph", "Some kph"
  speedKph?: number | null; // parsed; midpoint for a range
  distanceKm?: number | null;
  elevationM?: number | null;
  riders?: number | null;
  start?: string;
  routeUrl?: string;       // Komoot / Strava / RideWithGPS
  detailsUrl?: string;
};

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

function tokeniseRidesHtml(html: string): string[] {
  const a = html.indexOf("<main");
  const b = html.indexOf("</main>");
  let m = a >= 0 && b > a ? html.slice(a, b) : html;
  m = m
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "");
  m = m.replace(/<a\b[^>]*?href="([^"]*)"[^>]*>/gi, (_x, h) => `\n@@HREF ${decodeEntities(h)}\n`);
  m = m.replace(/<!--[\s\S]*?-->/g, "\n").replace(/<[^>]+>/g, "\n");
  return m
    .split("\n")
    .map((t) => decodeEntities(t).trim())
    .filter(Boolean);
}

const isDateHeader = (t: string[], i: number) =>
  /^\d{1,2}$/.test(t[i]) && MONTHS.includes((t[i + 1] || "").toLowerCase());

function parseRideBlock(date: string, weekday: string | undefined, time: string, block: string[]): ClubRide {
  const r: ClubRide = { date, weekday, time };
  const hrefs = block.filter((x) => x.startsWith("@@HREF ")).map((x) => x.slice(7));
  const details = hrefs.find((h) => h.startsWith("/rides/"));
  r.detailsUrl = details ? CONDORS_BASE + details : undefined;
  for (let k = 0; k < block.length - 1; k++) {
    if (block[k].startsWith("@@HREF ") && block[k + 1] === "Route") r.routeUrl = block[k].slice(7);
  }
  const text = block.filter((x) => !x.startsWith("@@HREF "));
  r.type = text[0];
  r.title = text[1];
  const field = (label: string): string | undefined => {
    const idx = text.findIndex((x) => x.toLowerCase() === label);
    if (idx < 0) return undefined;
    const vals: string[] = [];
    for (let k = idx + 1; k < text.length; k++) {
      const lo = text[k].toLowerCase();
      if (RIDE_LABELS.includes(lo) || lo === "details" || lo === "route") break;
      vals.push(text[k]);
    }
    return vals.join(" ").trim();
  };
  const num = (s?: string) => {
    const m = s?.match(/\d+(\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  };
  r.speedOnFlat = field("speed on flat");
  const sp = r.speedOnFlat?.match(/(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?/);
  r.speedKph = sp ? (sp[2] ? (parseFloat(sp[1]) + parseFloat(sp[2])) / 2 : parseFloat(sp[1])) : null;
  r.distanceKm = num(field("distance"));
  r.elevationM = num(field("elevation"));
  r.riders = num(field("riders"));
  r.start = field("start");
  return r;
}

function parseClubRides(tokens: string[], today = new Date()): ClubRide[] {
  const rides: ClubRide[] = [];
  let curDate: string | null = null;
  let curWeekday: string | undefined;
  let i = 0;
  while (i < tokens.length) {
    if (isDateHeader(tokens, i)) {
      const day = parseInt(tokens[i], 10);
      const mon = MONTHS.indexOf(tokens[i + 1].toLowerCase());
      let year = today.getUTCFullYear();
      if (mon < today.getUTCMonth() - 6) year += 1; // Dec -> Jan rollover
      curDate = `${year}-${String(mon + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      curWeekday = /day$/i.test(tokens[i + 2] || "") ? tokens[i + 2] : undefined;
      i += curWeekday ? 3 : 2;
      continue;
    }
    if (curDate && /^\d{2}:\d{2}$/.test(tokens[i])) {
      const time = tokens[i];
      const block: string[] = [];
      i++;
      while (i < tokens.length && !/^\d{2}:\d{2}$/.test(tokens[i]) && !isDateHeader(tokens, i)) {
        block.push(tokens[i]);
        i++;
      }
      rides.push(parseRideBlock(curDate, curWeekday, time, block));
      continue;
    }
    i++;
  }
  return rides;
}
