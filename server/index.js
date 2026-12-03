const express = require('express');
const path = require('path');
const db = require('./db');
const sonarr = require('./sonarr');
const { isDubRelease, showKey, PLATFORM_NAMES } = require('./parse');

const app = express();

const PORT = process.env.PORT || 3000;
// Reddit blocks unauthenticated RSS/JSON from server IPs (429/404) and no longer
// approves new API apps, so posts come from the Arctic Shift community archive.
const ARCHIVE_API = process.env.ARCHIVE_API || 'https://arctic-shift.photon-reddit.com/api';
const SUBREDDIT = 'Animedubs';
const REQUEST_HEADERS = {
  'User-Agent': 'dubtracker/1.0 (+https://dubs.cineclark.studio)'
};

// How far back the one-time archive backfill reaches (0 disables), and how far back
// the periodic deleted-post check looks.
const BACKFILL_DAYS = Number(process.env.BACKFILL_DAYS ?? 365);
const DELETE_CHECK_DAYS = Number(process.env.DELETE_CHECK_DAYS ?? 90);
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

// Polling: a fixed interval, and after a failed fetch (the archive sometimes answers
// "422 Timeout. Maybe slow down a bit") a few quick retries instead of waiting a full interval.
const FETCH_INTERVAL_MINUTES = Number(process.env.FETCH_INTERVAL_MINUTES ?? 15);
const RETRY_DELAY_SECONDS = Number(process.env.RETRY_DELAY_SECONDS ?? 120);
const MAX_RETRIES = 3;

const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 200;

function mapPostToRelease(post) {
  const ms = post.created_utc * 1000;
  return {
    id: `t3_${post.id}`,
    title: post.title,
    link: `https://www.reddit.com${post.permalink}`,
    author: `/u/${post.author || 'Unknown'}`,
    contentSnippet: post.selftext || '',
    timestamp: ms
  };
}

async function checkForDeletedPosts() {
  const now = Date.now();
  // Only check posts older than 24 hours, within the look-back window
  const rows = db.idsOlderThan(now - DAY_MS, now - DELETE_CHECK_DAYS * DAY_MS);
  const ids = rows.map(id => (/^t3_/i.test(id) ? id.slice(3) : null)).filter(Boolean);
  if (ids.length === 0) return 0;

  const deleted = [];
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    try {
      const response = await fetch(`${ARCHIVE_API}/posts/ids?ids=${batch.join(',')}`, { headers: REQUEST_HEADERS });
      if (!response.ok) continue;
      const { data } = await response.json();
      for (const post of data || []) {
        if (post.author === '[deleted]' || post.removed_by_category) deleted.push(`t3_${post.id}`);
      }
    } catch (err) {
      // Skip on network error, will retry next cleanup cycle
    }
  }

  const removed = db.deleteReleases(deleted);
  if (removed > 0) console.log(`Removed ${removed} deleted/removed post(s) from the list`);
  return removed;
}

// Fetch recent r/Animedubs posts from the Arctic Shift archive.
// Returns the matching posts, or null if the fetch failed.
async function fetchDubReleases() {
  try {
    console.log('Fetching recent posts from Arctic Shift...');
    const url = `${ARCHIVE_API}/posts/search?subreddit=${SUBREDDIT}&limit=100&sort=desc`;
    const response = await fetch(url, { headers: REQUEST_HEADERS });
    if (!response.ok) throw new Error(`Status code ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body.data)) throw new Error(body.error || 'Unexpected response');

    const matches = body.data.filter(post => isDubRelease(post.title)).map(mapPostToRelease);
    const added = db.upsertReleases(matches);
    console.log(`Fetched ${body.data.length} post(s), ${matches.length} match the dub filter`);
    if (added > 0) console.log(`Found ${added} new dub release(s)`);
    return matches;
  } catch (error) {
    console.error('Error fetching posts:', error.message);
    return null;
  }
}

// One-time-ish backfill: page backwards through the archive until BACKFILL_DAYS ago.
// Progress is stored in the DB, so it resumes after a restart and extends if
// BACKFILL_DAYS is raised later.
let backfillRunning = false;
async function backfillHistory() {
  if (backfillRunning || BACKFILL_DAYS <= 0) return;
  const target = Date.now() - BACKFILL_DAYS * DAY_MS;
  let floor = Number(db.getMeta('backfill_floor')) || Date.now();
  if (floor <= target) return;

  backfillRunning = true;
  console.log(`Backfilling history back to ${new Date(target).toISOString().slice(0, 10)}...`);
  let failures = 0;
  try {
    while (floor > target && failures < 6) {
      const url = `${ARCHIVE_API}/posts/search?subreddit=${SUBREDDIT}&limit=100&sort=desc&before=${encodeURIComponent(new Date(floor).toISOString())}`;
      try {
        const response = await fetch(url, { headers: REQUEST_HEADERS });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !Array.isArray(body.data)) {
          throw new Error(`${response.status} ${body.error || 'Unexpected response'}`);
        }
        failures = 0;
        if (body.data.length === 0) { floor = 0; db.setMeta('backfill_floor', floor); break; }

        db.upsertReleases(body.data.filter(post => isDubRelease(post.title)).map(mapPostToRelease));
        const oldest = Math.min(...body.data.map(p => p.created_utc)) * 1000;
        // Guard against a page that doesn't move the cursor
        floor = oldest < floor ? oldest : floor - 1000;
        db.setMeta('backfill_floor', floor);
      } catch (err) {
        failures++;
        console.error(`Backfill error (${failures}/6):`, err.message);
        await new Promise(resolve => setTimeout(resolve, 10000 * failures));
        continue;
      }
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    console.log(`Backfill ${floor <= target ? 'complete' : 'paused'}; ${db.totalCount()} release(s) stored`);
  } finally {
    backfillRunning = false;
  }
}

// ---- Filters -------------------------------------------------------------

// Query params -> { from, to, platforms[], q }. `to` is exclusive (ms epoch).
//   range=week|month|year|all (default week)  — rolling windows ending now
//   year=2025                                 — that calendar year (UTC), wins over range
//   platform=Crunchyroll,HiDive               — comma separated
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
    if (query.range !== 'all') from = now - (days || 7) * DAY_MS;
  }
  const platforms = String(query.platform || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => (s === 'Unknown' ? null : s));
  return {
    from,
    to,
    platforms: platforms.filter(Boolean),
    includeUnknown: platforms.includes(null),
    q: String(query.q || '').trim().slice(0, 100)
  };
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

// Platform counts + data span, for building the filter UI
app.get('/api/facets', (req, res) => {
  res.json({ ...db.queryFacets(parseFilter(req.query)), known: PLATFORM_NAMES });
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
    const dedupKey = `${r.season}|${r.episode}|${r.platform}`;
    if (r.episode && g.seen.has(dedupKey)) continue;
    g.seen.add(dedupKey);
    r.platforms.forEach(name => g.platforms.add(name));
    g.items.push({
      id: r.id, link: r.link, title: r.title, season: r.season, episode: r.episode,
      platform: r.platform, platforms: r.platforms, timestamp: r.timestamp, published: r.published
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

// Admin edit: assign platforms by hand. Body: { platforms: ["Netflix", ...] } (empty list =
// Unknown) or { platforms: null } to go back to the automatic match.
app.patch('/api/releases/:id/platforms', express.json(), (req, res) => {
  if (!isTailnet(req)) return res.status(403).json({ error: 'Admin actions are only available from the tailnet' });
  const { platforms } = req.body || {};
  const valid = platforms === null ||
    (Array.isArray(platforms) && platforms.every(name => PLATFORM_NAMES.includes(name)));
  if (!valid) return res.status(400).json({ error: 'platforms must be null or a list of known platform names' });
  const release = db.setPlatforms(req.params.id, platforms === null ? null : [...new Set(platforms)]);
  if (!release) return res.status(404).json({ error: 'Not found' });
  console.log(`Platforms for ${req.params.id} set to ${platforms === null ? 'auto' : JSON.stringify(platforms)}`);
  res.json({ release });
});

// API endpoint to manually trigger refresh
app.get('/api/refresh', async (req, res) => {
  await fetchDubReleases();
  res.json({ success: true, count: db.totalCount() });
});

// API endpoint to manually check for and remove deleted posts
app.get('/api/cleanup', async (req, res) => {
  const removed = await checkForDeletedPosts();
  res.json({ success: true, removed, remaining: db.totalCount() });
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

// Separate cleanup schedule — every 2 hours, using individual post checks
function scheduleCleanup() {
  setTimeout(async () => {
    console.log('Running scheduled deleted-post cleanup...');
    await checkForDeletedPosts();
    scheduleCleanup();
  }, 2 * 60 * 60 * 1000);
}

console.log(`Database ready: ${db.totalCount()} release(s)`);
syncLibrary().then(fetchWithRetry).then(() => {
  scheduleFetch();
  scheduleCleanup();
  backfillHistory();
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Anime Dub Tracker running on http://0.0.0.0:${PORT}`);
});
