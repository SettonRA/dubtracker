# Anime Dub Tracker

Lightweight web app that lists new English-dub episodes as they release. Served at
**https://dubs.cineclark.studio**.

## How it works

1. The source is the "Upcoming Dubbed Anime" thread on MyAnimeList
   ([forum topic 1692966](https://myanimelist.net/forum/?topicid=1692966), kept by Kenny_Stryker).
   Its first post lists every currently streaming simuldub by weekday with a dubbed-episode
   counter, e.g. `(Episodes: 9/12)`, plus the upcoming simuldubs.
2. Every 15 min (`FETCH_INTERVAL_MINUTES`; a failed fetch is retried 3 times, 2 min apart) the page is
   parsed (`server/mal.js`) and compared with the last copy (table `mal_state`). Each episode the counter
   moved past becomes a release (`mal:<malId>:<episode>`), stamped with the time it was noticed and linked
   to the show's MAL page. A counter that jumps by more than 3 is treated as a correction and adds only the
   latest episode. A show that just joined the list adds its latest episode.
3. The first run has nothing to compare with, so it catches up: shows released after the newest old Reddit
   row get their current episode, dated at their last release day (an estimate, in `LIST_TIMEZONE`, default
   America/Denver), skipping episodes the old rows already cover.
4. The only platform is **CineClark**, added automatically to releases of shows in the Sonarr library
   (`server/sonarr.js`). The thread doesn't say where an episode streams.
5. Serves a REST API + static frontend (auto-refreshes every 5 min).

Rows from before the switch (r/Animedubs via the Arctic Shift archive, ids `t3_...`) are kept as history:
their platforms were reduced to CineClark and their links point to a MAL search for the show. Reddit is no
longer used: its archive stalled on 2026-12-17 and Reddit blocks server-side access. Bump `PARSER_VERSION`
in `server/parse.js` after changing how those old titles are parsed.

Limits: the thread is edited by hand, so a release shows up when the maintainer bumps the counter (minutes
to hours late, and the time shown is when the tracker noticed it). If MAL changes the post layout, parsing
throws and the log says so instead of storing junk; the page footer shows the thread's "Last Updated" date.

## Using the UI

- **Time range:** last week (default), last month, last 12 months, all time, or any calendar year that has data.
- **CineClark chip:** only releases of shows already in our Sonarr library.
- **Search:** title substring.
- **Releases / Shows / Upcoming toggle:** *Shows* lists each show that had releases in the filtered window, with
  its episodes, and a **Copy list** button for the plain show names. *Upcoming* lists simuldubs that haven't
  started, soonest first, with the release timing under each name (a date, "Date TBA" or "Unconfirmed"); a show
  leaves the tab once it has a released episode. Movies and home releases in the thread are not listed.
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
- `GET /api/upcoming` - upcoming simuldubs, soonest first (`q=text`)
- `GET /api/facets` - CineClark count + data span for the filter
- `GET /api/status` - the MAL list's "last updated" date and the last successful fetch
- `GET /api/refresh` - force a fetch now

Filter parameters (releases/shows/facets): `range=week|month|year|all` (default `week`), `year=2025`
(calendar year, overrides `range`), `platform=CineClark`, `q=text`. Releases also take `page` and `limit`.
Shows takes `sort=latest|name`.

## License

MIT
