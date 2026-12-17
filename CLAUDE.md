# garmin-claude-mcp — notes for Claude Code

Remote MCP server (Cloudflare Worker) that connects Harry's intervals.icu account (Garmin data, planned workouts) and a few public sources to Claude. It is used by the "Triathlon" project in claude.ai (training coach for Ironman Les Sables, 27 Jun 2027) and by a live progress dashboard that calls these tools.

## Layout
- `src/index.ts` — the whole server: tool definitions (`this.server.tool(...)`), intervals.icu calls (`this.icu(path)`), helpers (compact shapes, week summaries, calendar, pool, weather, club rides), OAuth login page.
- `wrangler.jsonc` — Worker config. Secrets (not in the repo): `INTERVALS_API_KEY`, `INTERVALS_ATHLETE_ID`, `MCP_PASSWORD`, `CALENDAR_URLS`.
- Deployed at `garmin-claude-mcp.harryllamas-mcp.workers.dev`; **every push to `main` auto-deploys** via Cloudflare.

## Working rules
- Harry is on Windows; files use CRLF line endings. Keep them.
- Check types before committing: `npx tsc --noEmit`. Three existing errors about `Env` (`INTERVALS_API_KEY`, `INTERVALS_ATHLETE_ID`, `CALENDAR_URLS`) are expected (secrets aren't in the generated types); don't add new ones.
- Bump the server version string (`new McpServer({ name: "Intervals.icu", version: "x.y.z" })`) with each release.
- Tools are read-only unless they're the workout tools (`createWorkout`, `updateWorkout`, `deleteEvent`). Keep new tools read-only unless Harry asks otherwise.
- Keep results small: Claude reads every byte. Prefer compact, whitelisted fields over raw intervals.icu records.
- Changing a tool's behaviour takes effect on deploy. **Adding a tool or changing its parameters** needs the connector reconnected in claude.ai (Settings → Connectors) before Claude sees it.
- Commit messages: short, say what changed for the user of the tool.

## Backlog
The source of truth for planned changes is `claude/tooling-backlog.md` in the claude.ai Triathlon project (Claude Code can't read it). Harry will paste the item he wants built. Release history so far: v1.1.0 (week summary, club rides, athlete settings, date windows/filters, compact modes), v1.1.1 (week-summary CTL/pairing fixes, slimmer athlete settings).

## intervals.icu API notes
- `newest=YYYY-MM-DDT23:59:59` works on activities/events (tested).
- `/athlete/{id}` returns `sportSettings` with `power_zones`, `hr_zones`, run `pace_zones`; swim pace zones are null.
- Wellness rows for future dates carry intervals.icu's projected CTL/ATL from planned workouts.
- Activities aren't always paired to their planned event (`paired_event_id`); fall back to same-day, same-sport matching.
