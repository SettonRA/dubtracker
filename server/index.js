const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();

const PORT = process.env.PORT || 3000;
// Reddit blocks unauthenticated RSS/JSON from server IPs (429/404) and no longer
// approves new API apps, so posts come from the Arctic Shift community archive.
const ARCHIVE_API = process.env.ARCHIVE_API || 'https://arctic-shift.photon-reddit.com/api';
const SUBREDDIT = 'Animedubs';
const REQUEST_HEADERS = {
  'User-Agent': 'dubtracker/1.0 (+https://dubs.cineclark.studio)'
};

// Release list. Kept in memory for serving; persisted to a JSON file on the
// bind-mounted ./data dir so it survives restarts.
let dubReleases = [];

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '../data');
const STORE_FILE = path.join(DATA_DIR, 'releases.json');
const REMOVED_FILE = path.join(DATA_DIR, 'removed.json');

// Manual removal is gated by a shared token (the site itself is public).
// If ADMIN_TOKEN is unset, removal is disabled entirely.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

// IDs removed by hand — kept so the next fetch doesn't re-add them.
let removedIds = new Set();

function loadRemoved() {
  try {
    const parsed = JSON.parse(fs.readFileSync(REMOVED_FILE, 'utf8'));
    if (Array.isArray(parsed)) removedIds = new Set(parsed);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not load removed list:', err.message);
  }
}

function saveRemoved() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(REMOVED_FILE, JSON.stringify([...removedIds]), 'utf8');
  } catch (err) {
    console.error('Could not save removed list:', err.message);
  }
}

function loadReleases() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (Array.isArray(parsed)) {
      dubReleases = parsed;
      console.log(`Loaded ${dubReleases.length} release(s) from ${STORE_FILE}`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not load stored releases:', err.message);
  }
}

let saveTimer = null;
function saveReleases() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STORE_FILE, JSON.stringify(dubReleases), 'utf8');
    } catch (err) {
      console.error('Could not save releases:', err.message);
    }
  }, 1000);
}

// Function to check if a post is about a dub release
function isDubRelease(title, author) {
  const lc = title.toLowerCase();
  const hasEpisode = /\bepisodes?\b/.test(lc);
  const hasAvailable = lc.includes('available');
  return (hasEpisode && hasAvailable) || lc.includes('full release');
}

function normalizeRedditId(id) {
  if (!id) return id;
  if (/^t3_[a-z0-9]+$/i.test(id)) return id;
  const urlMatch = id.match(/\/comments\/([a-z0-9]+)\//i);
  if (urlMatch) return `t3_${urlMatch[1]}`;
  return id;
}

function extractPostFullname(release) {
  // Check if id is already a Reddit fullname (t3_xxxxx)
  if (release.id && /^t3_[a-z0-9]+$/i.test(release.id)) {
    return release.id;
  }
  // Extract post ID from the link URL
  const match = release.link && release.link.match(/\/comments\/([a-z0-9]+)\//i);
  if (match) return `t3_${match[1]}`;
  return null;
}

async function checkForDeletedPosts() {
  if (dubReleases.length === 0) return 0;

  // Only check posts older than 24 hours
  const cutoff = Date.now() - (24 * 60 * 60 * 1000);
  const ids = dubReleases
    .filter(r => r.timestamp < cutoff)
    .map(r => extractPostFullname(r))
    .filter(Boolean)
    .map(fn => fn.replace(/^t3_/, ''));
  if (ids.length === 0) return 0;

  const deletedFullnames = new Set();

  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    try {
      const response = await fetch(`${ARCHIVE_API}/posts/ids?ids=${batch.join(',')}`, { headers: REQUEST_HEADERS });
      if (!response.ok) continue;
      const { data } = await response.json();
      for (const post of data || []) {
        if (post.author === '[deleted]' || post.removed_by_category) {
          deletedFullnames.add(`t3_${post.id}`);
        }
      }
    } catch (err) {
      // Skip on network error, will retry next cleanup cycle
    }
  }

  if (deletedFullnames.size > 0) {
    const before = dubReleases.length;
    dubReleases = dubReleases.filter(release => {
      const fn = extractPostFullname(release);
      return !fn || !deletedFullnames.has(fn);
    });
    const removed = before - dubReleases.length;
    console.log(`Removed ${removed} deleted/removed post(s) from the list`);
    if (removed > 0) saveReleases();
    return removed;
  }

  return 0;
}

function mergeReleases(releases) {
  const merged = [...releases, ...dubReleases].filter(r => !removedIds.has(r.id));
  const deduped = [];
  const seenIds = new Set();

  for (const release of merged) {
    if (!seenIds.has(release.id)) {
      seenIds.add(release.id);
      deduped.push(release);
    }
  }

  dubReleases = deduped
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 100);

  saveReleases();
}

function mapPostToRelease(post) {
  const ms = post.created_utc * 1000;
  return {
    id: `t3_${post.id}`,
    title: post.title,
    link: `https://www.reddit.com${post.permalink}`,
    published: new Date(ms).toISOString(),
    author: `/u/${post.author || 'Unknown'}`,
    contentSnippet: post.selftext || '',
    timestamp: ms
  };
}

// Fetch recent r/Animedubs posts from the Arctic Shift archive
async function fetchDubReleases() {
  try {
    console.log('Fetching recent posts from Arctic Shift...');
    const url = `${ARCHIVE_API}/posts/search?subreddit=${SUBREDDIT}&limit=100&sort=desc`;
    const response = await fetch(url, { headers: REQUEST_HEADERS });
    if (!response.ok) throw new Error(`Status code ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body.data)) throw new Error(body.error || 'Unexpected response');

    const newReleases = body.data
      .filter(post => isDubRelease(post.title, post.author))
      .map(mapPostToRelease)
      .sort((a, b) => b.timestamp - a.timestamp);

    const countBefore = dubReleases.length;
    mergeReleases(newReleases);
    const addedCount = dubReleases.length - countBefore;
    console.log(`Fetched ${body.data.length} post(s), ${newReleases.length} match the dub filter`);

    if (addedCount > 0) {
      console.log(`Found ${addedCount} new dub release(s)`);
    }

    return newReleases;
  } catch (error) {
    console.error('Error fetching posts:', error.message);
    return [];
  }
}

// Serve static files from public directory with cache control
app.use(express.static(path.join(__dirname, '../public'), {
  setHeaders: (res, path) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
}));

// API endpoint to get dub releases
app.get('/api/releases', (req, res) => {
  res.json({
    releases: dubReleases,
    lastUpdated: new Date().toISOString()
  });
});

// Manually remove an entry (requires the admin token)
app.delete('/api/releases/:id', (req, res) => {
  if (!ADMIN_TOKEN) return res.status(403).json({ error: 'Removal is disabled' });
  const given = Buffer.from(req.get('x-admin-token') || '');
  const expected = Buffer.from(ADMIN_TOKEN);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(401).json({ error: 'Invalid token' });
  }
  const id = req.params.id;
  const before = dubReleases.length;
  dubReleases = dubReleases.filter(r => r.id !== id);
  if (dubReleases.length === before) return res.status(404).json({ error: 'Not found' });
  removedIds.add(id);
  saveRemoved();
  saveReleases();
  console.log(`Manually removed ${id}`);
  res.json({ success: true, remaining: dubReleases.length });
});

// API endpoint to manually trigger refresh
app.get('/api/refresh', async (req, res) => {
  await fetchDubReleases();
  res.json({ success: true, count: dubReleases.length });
});

// API endpoint to manually check for and remove deleted posts
app.get('/api/cleanup', async (req, res) => {
  const removed = await checkForDeletedPosts();
  res.json({ success: true, removed, remaining: dubReleases.length });
});

// Load the persisted list, then top it up from the archive — retrying a few times so a
// transient network/DNS hiccup on boot doesn't leave the list stale.
async function bootstrapReleases() {
  loadRemoved();
  loadReleases();
  for (let attempt = 1; attempt <= 5; attempt++) {
    const items = await fetchDubReleases();
    if (items.length > 0 || dubReleases.length > 0) return;
    console.log(`Startup fetch empty (attempt ${attempt}/5) — retrying in 30s`);
    await new Promise(resolve => setTimeout(resolve, 30000));
  }
}

// Schedule to check every 15-25 minutes
function scheduleRandomFetch() {
  const min = 15, max = 25; // minutes
  const interval = Math.floor(Math.random() * (max - min + 1)) + min;
  console.log(`Next fetch in ${interval} minutes.`);
  setTimeout(async () => {
    console.log('Running scheduled fetch...');
    await fetchDubReleases();
    scheduleRandomFetch();
  }, interval * 60 * 1000);
}

// Separate cleanup schedule — every 2 hours, using individual post checks
function scheduleCleanup() {
  setTimeout(async () => {
    console.log('Running scheduled deleted-post cleanup...');
    await checkForDeletedPosts();
    scheduleCleanup();
  }, 2 * 60 * 60 * 1000);
}

bootstrapReleases().then(() => {
  scheduleRandomFetch();
  scheduleCleanup();
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Anime Dub Tracker running on http://0.0.0.0:${PORT}`);
  console.log(`Checking r/Animedubs every 20-40 minutes for new dub releases`);
});
