# Anime Dub Tracker

Lightweight web app that watches [r/Animedubs](https://www.reddit.com/r/Animedubs/)
for new English-dub release announcements and lists them in a clean UI.
Served at **https://dubs.cineclark.studio**.

## How it works

1. Stores every release in a SQLite database, `./data/dubtracker.db` (Node's built-in
   `node:sqlite`, no extra dependency). Nothing is trimmed: history grows over time.
2. Polls the r/Animedubs **Arctic Shift archive** (Reddit blocks server-side RSS) every 15 min (`FETCH_INTERVAL_MINUTES`; a failed fetch is retried 3 times, 2 min apart),
   keeps posts that look like dub releases, and parses show / season / episode / platform out of
   the title (`server/parse.js`).
3. On startup, backfills older history from the archive (`BACKFILL_DAYS`, default 365) in the
   background. Progress is saved, so it resumes after a restart; raise the value to reach further back.
4. Every 2 h, checks posts from the last `DELETE_CHECK_DAYS` (default 90) and drops any that were deleted/removed.
5. Serves a REST API + static frontend (auto-refreshes every 5 min).

On first start with the new database, an existing `releases.json` / `removed.json` is imported once
and then left in place as a backup. Bump `PARSER_VERSION` in `server/parse.js` after changing the
parsing rules; stored rows are re-derived on the next start.

## Using the UI

- **Time range:** last week (default), last month, last 12 months, all time, or any calendar year that has data.
- **Platform chips:** Crunchyroll, HiDive, Netflix, Amazon Prime Video, etc., multi-select, with counts for the current range.
  Posts listing several platforms count under each.
- **Search:** title substring.
- **Releases / Shows toggle:** *Shows* lists each show that had releases in the filtered window, with its episodes,
  and a **Copy list** button for the plain show names (e.g. everything released in 2026).
- Filters are kept in the URL, so a view can be bookmarked or shared.

## Deployment (Docker01)

Runs as a compose stack under the standard layout — `/opt/docker/dubtracker/`
(this repo mirrors that dir 1:1). Image is built + pushed to
`ghcr.io/settonra/dubtracker:latest` by GitHub Actions on every push to `main`.

```bash
cd /opt/docker/dubtracker
docker compose pull && docker compose up -d
docker compose logs -f
```

- **Port:** host `3001` → container `3000`
- **Persistence:** bind mount `./data` (gitignored), holds `dubtracker.db` (+ `-wal`/`-shm` while running). Back up = `tar` the stack dir.
- **NPM:** proxy host 19 (`dubs.cineclark.studio`) → `http://192.168.1.111:3001`.

## Local dev

```bash
npm install && npm run dev            # http://localhost:3000
# or containerised:
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

## API

- `GET /api/releases` - paged, filtered releases (newest first)
- `GET /api/shows` - filtered releases grouped by show
- `GET /api/facets` - platform counts + data span for the filter
- `GET /api/refresh` - force a fetch now
- `GET /api/cleanup` - force the deleted-post check now

Filter parameters (releases/shows/facets): `range=week|month|year|all` (default `week`), `year=2025`
(calendar year, overrides `range`), `platform=Crunchyroll,HiDive`, `q=text`. Releases also take `page` and `limit`.
Shows takes `sort=latest|name`.

## License

MIT
