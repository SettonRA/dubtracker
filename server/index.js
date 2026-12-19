const express = require('express');
const path = require('path');
const db = require('./db');
const sonarr = require('./sonarr');
const mal = require('./mal');
const { showKey } = require('./parse');

const app = express();

const PORT = process.env.PORT || 3000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Only Proxy01 (NPM) is trusted to tell us the visitor's address via X-Forwarded-For.
// Anything else that reaches this port directly (e.g. another LAN host sending a fake
// header) is judged by its own socket address, so it can't pretend to be on the tailnet.
app.set('trust proxy', process.env.TRUST_PROXY || '192.168.1.110');

// Tailscale/Headscale tailnet addresses: 100.64.0.0/10 (CGNAT) and fd7a:115c:a1e0::/48.
// Tailnet visitors reach the site via split DNS (Headscale extra_records -> Proxy01's
// tailnet IP), so their request arrives with a tailnet source address; public visitors
// come through Cloudflare and never do.
function isTailnetIp(ip) {
  if (!ip) return false;
  const v4 = ip.replace(/^::ffff:/i, '');
  const m = v4.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (m) return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
  return /^fd7a:115c:a1e0:/i.test(ip);
}
const isTailnet = req => isTailnetIp(req.ip);

// Polling: a fixed interval, and after a failed fetch a few quick retries instead of
// waiting a full interval.
const FETCH_INTERVAL_MINUTES = Number(process.env.FETCH_INTERVAL_MINUTES ?? 15);
const RETRY_DELAY_SECONDS = Number(process.env.RETRY_DELAY_SECONDS ?? 120);
const MAX_RETRIES = 3;

const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 200;

// Fetch the MAL list and turn counter increases into releases.
// Returns the number of new releases, or null if the fetch failed.
async function fetchDubReleases() {
  try {
    console.log('Fetching the MAL dub list...');
    const list = await mal.fetchList();
    const added = db.recordMalList(list);
    console.log(`Fetched ${list.streaming.length} streaming dub(s), ${list.upcoming.length} upcoming; list updated ${list.listUpdated || 'unknown'}`);
    if (added > 0) console.log(`Found ${added} new dub release(s)`);
    return added;
  } catch (error) {
    console.error('Error fetching the MAL list:', error.message);
    return null;
  }
}

// ---- Filters -------------------------------------------------------------

// Query params -> { from, to, platforms[], q }. `to` is exclusive (ms epoch).
//   range=today|week|month|year|all (default week) — rolling windows ending now; today = since
//                                             `since` (the visitor's local midnight, ms epoch)
//   year=2025                                 — that calendar year (UTC), wins over range
//   platform=CineClark                        — comma separated (CineClark is the only platform)
//   q=text                                    — title substring
function parseFilter(query) {
  const now = Date.now();
  let from = null;
  let to = null;
  const year = /^\d{4}$/.test(query.year || '') ? Number(query.year) : null;
  if (year) {
    from = Date.UTC(year, 0, 1);
    to = Date.UTC(year + 1, 0, 1);
  } else {
    const days = { week: 7, month: 30, year: 365 }[query.range || 'week'];
    if (query.range === 'today') {
      // The browser knows where its own midnight is; ignore anything implausible
      const since = Number(query.since);
      from = Number.isFinite(since) && since > now - 2 * DAY_MS && since <= now ? since : now - DAY_MS;
    } else if (query.range !== 'all') from = now - (days || 7) * DAY_MS;
  }
  const platforms = String(query.platform || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return { from, to, platforms, q: String(query.q || '').trim().slice(0, 100) };
}

app.use(express.static(path.join(__dirname, '../public'), {
  setHeaders: res => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
}));

// Lets the page know whether to show tailnet-only features (Sonarr + admin buttons)
app.get('/api/whoami', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ tailnet: isTailnet(req) });
});

// Paged, filtered list of releases (newest first)
app.get('/api/releases', (req, res) => {
  const filter = parseFilter(req.query);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || PAGE_SIZE_DEFAULT, 1), PAGE_SIZE_MAX);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const { total, releases } = db.queryReleases(filter, limit, (page - 1) * limit);
  res.json({
    releases,
    total,
    page,
    pageSize: limit,
    hasMore: page * limit < total,
    lastUpdated: new Date().toISOString()
  });
});

// Upcoming simuldubs (not started yet), soonest first
app.get('/api/upcoming', (req, res) => {
  const items = db.queryUpcoming(String(req.query.q || '').trim().slice(0, 100));
  res.json({ items, total: items.length });
});

// Where the data comes from and how fresh it is
app.get('/api/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lastOk = Number(db.getMeta('mal_last_ok')) || null;
  res.json({ listUpdated: db.getMeta('mal_list_updated') || null, lastFetch: lastOk, sourceUrl: mal.FORUM_URL });
});

// Platform counts + data span, for building the filter UI
app.get('/api/facets', (req, res) => {
  res.json(db.queryFacets(parseFilter(req.query)));
});

// Releases grouped by show within the filter — "what had new episodes in this period?"
app.get('/api/shows', (req, res) => {
  const rows = db.queryAll(parseFilter(req.query));
  const groups = new Map();
  for (const r of rows) {
    const key = showKey(r.show || r.title);
    let g = groups.get(key);
    if (!g) {
      g = { name: r.show || r.title, platforms: new Set(), items: [], seen: new Set(), latest: r.timestamp, first: r.timestamp };
      groups.set(key, g);
    }
    // Cross-posts of the same episode on the same platform count once
    const dedupKey = `${r.season}|${r.episode}`;
    if (r.episode && g.seen.has(dedupKey)) continue;
    g.seen.add(dedupKey);
    r.platforms.forEach(name => g.platforms.add(name));
    g.items.push({
      id: r.id, link: r.link, title: r.title, season: r.season, episode: r.episode,
      platforms: r.platforms, timestamp: r.timestamp, published: r.published
    });
    g.latest = Math.max(g.latest, r.timestamp);
    g.first = Math.min(g.first, r.timestamp);
  }
  let shows = [...groups.values()].map(g => ({
    name: g.name,
    platforms: [...g.platforms].sort(),
    count: g.items.length,
    latest: g.latest,
    first: g.first,
    items: g.items // already newest first
  }));
  shows.sort(req.query.sort === 'name'
    ? (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    : (a, b) => b.latest - a.latest);
  res.json({ shows, showCount: shows.length, releaseCount: shows.reduce((n, s) => n + s.count, 0) });
});

// Manually remove an entry. Admin actions are gated by being on the tailnet (the site
// itself is public). DELETE needs a CORS preflight, so other websites can't trigger it
// from a tailnet visitor's browser.
app.delete('/api/releases/:id', (req, res) => {
  if (!isTailnet(req)) return res.status(403).json({ error: 'Admin actions are only available from the tailnet' });
  if (!db.removeRelease(req.params.id)) return res.status(404).json({ error: 'Not found' });
  console.log(`Manually removed ${req.params.id}`);
  res.json({ success: true, remaining: db.totalCount() });
});

// API endpoint to manually trigger refresh
app.get('/api/refresh', async (req, res) => {
  const added = await fetchDubReleases();
  res.json({ success: added !== null, added: added ?? 0, count: db.totalCount() });
});

// Tag releases of shows that are in the Sonarr library with "CineClark". A failed sync
// keeps the tags from the last good one.
async function syncLibrary() {
  if (!sonarr.enabled) return;
  try {
    const { matcher, seriesCount } = await sonarr.fetchLibraryMatcher();
    const changed = db.applyLibrary(matcher);
    if (changed > 0) console.log(`Sonarr sync: ${seriesCount} series, ${changed} release(s) re-tagged`);
  } catch (error) {
    console.error('Sonarr sync failed:', error.message);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One scheduled/startup fetch, retried quickly on failure.
async function fetchWithRetry() {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (await fetchDubReleases() !== null) return true;
    if (attempt < MAX_RETRIES) {
      console.log(`Fetch failed - retrying in ${RETRY_DELAY_SECONDS}s (${attempt + 1}/${MAX_RETRIES})`);
      await sleep(RETRY_DELAY_SECONDS * 1000);
    }
  }
  console.log(`Fetch still failing - next scheduled attempt in ${FETCH_INTERVAL_MINUTES} min`);
  return false;
}

// Fixed interval between fetches (measured from the end of the previous one)
function scheduleFetch() {
  console.log(`Next fetch in ${FETCH_INTERVAL_MINUTES} minutes.`);
  setTimeout(async () => {
    console.log('Running scheduled fetch...');
    await syncLibrary(); // first, so new posts are tagged as they come in
    await fetchWithRetry();
    scheduleFetch();
  }, FETCH_INTERVAL_MINUTES * 60 * 1000);
}

console.log(`Database ready: ${db.totalCount()} release(s)`);
syncLibrary().then(fetchWithRetry).then(scheduleFetch);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Anime Dub Tracker running on http://0.0.0.0:${PORT}`);
});
