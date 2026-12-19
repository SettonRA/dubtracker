const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { PARSER_VERSION, LIBRARY_PLATFORM, parseTitle, showKey, byName } = require('./parse');
const { sameSeason, sameShow } = require('./mal');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '../data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DAY_MS = 24 * 60 * 60 * 1000;

const db = new DatabaseSync(path.join(DATA_DIR, 'dubtracker.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS releases (
    id TEXT PRIMARY KEY, -- "mal:<malId>:<episode>" (MyAnimeList list) or "t3_..." (old Reddit rows)
    title TEXT NOT NULL,
    link TEXT,
    author TEXT,
    snippet TEXT,
    timestamp INTEGER NOT NULL,
    show TEXT,
    season INTEGER,
    episode TEXT,
    platform TEXT -- '|CineClark|' or NULL (CineClark is the only platform tracked)
  );
  CREATE INDEX IF NOT EXISTS idx_releases_ts ON releases(timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_releases_platform ON releases(platform);
  CREATE TABLE IF NOT EXISTS removed_ids (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  -- Last seen state of every show on the MAL "currently streaming" list. A rising
  -- dubbed-episode counter is what produces a release.
  CREATE TABLE IF NOT EXISTS mal_state (
    mal_id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    dubbed INTEGER NOT NULL,
    total INTEGER,
    suspended INTEGER NOT NULL DEFAULT 0,
    weekday TEXT
  );
  -- The simuldubs that haven't started yet; replaced wholesale on every fetch.
  CREATE TABLE IF NOT EXISTS upcoming (
    title TEXT NOT NULL,
    season TEXT,
    date_text TEXT,
    date_ms INTEGER,
    confirmed INTEGER NOT NULL
  );
`);

// Stored sorted, so the same set of platforms always looks the same (display + dedupe).
const packPlatforms = list => (list.length ? `|${[...list].sort(byName).join('|')}|` : null);
const unpackPlatforms = packed => (packed ? packed.split('|').filter(Boolean) : []);

// `dup` = 1 hides a repost of an episode we already have (see markDuplicates).
const hasColumn = name => db.prepare('PRAGMA table_info(releases)').all().some(c => c.name === name);
if (!hasColumn('dup')) {
  db.exec('ALTER TABLE releases ADD COLUMN dup INTEGER NOT NULL DEFAULT 0');
}
// Episodes in the season, when the MAL list knows it (NULL = unknown, shown as nothing).
if (!hasColumn('total')) {
  db.exec('ALTER TABLE releases ADD COLUMN total INTEGER');
}
// Legacy: hand-assigned platforms used to be editable. Unused now, kept so old databases open.
if (!hasColumn('platform_manual')) {
  db.exec('ALTER TABLE releases ADD COLUMN platform_manual TEXT');
}

// Releases of shows that are in the Sonarr library get the "CineClark" platform.
// The matcher (show name -> boolean) is installed by applyLibrary() after each Sonarr sync.
let libraryMatcher = null;
// While no matcher exists yet (Sonarr unreachable since startup), a row that already has
// the tag keeps it instead of losing it when the row is re-saved.
const withLibrary = (show, existingPacked = null) => {
  const tagged = libraryMatcher ? libraryMatcher(show) : unpackPlatforms(existingPacked).includes(LIBRARY_PLATFORM);
  return tagged ? [LIBRARY_PLATFORM] : [];
};

function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const stmts = {
  insertRelease: db.prepare(`
    INSERT OR IGNORE INTO releases (id, title, link, author, snippet, timestamp, show, season, episode, platform, total)
    VALUES (?, ?, ?, NULL, '', ?, ?, NULL, ?, ?, ?)
  `),
  isRemoved: db.prepare('SELECT 1 FROM removed_ids WHERE id = ?'),
  addRemoved: db.prepare('INSERT OR IGNORE INTO removed_ids (id) VALUES (?)'),
  deleteRelease: db.prepare('DELETE FROM releases WHERE id = ?'),
  getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
  setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  count: db.prepare('SELECT COUNT(*) AS n FROM releases')
};

function getMeta(key) {
  const row = stmts.getMeta.get(key);
  return row ? row.value : null;
}

function setMeta(key, value) {
  stmts.setMeta.run(key, String(value));
}

// The same episode can end up twice (an old Reddit row and a MAL row, "Season 2, Episode 6"
// vs "Episode 6"). Rows with the same show + episode + platform within DUP_WINDOW_MS are one
// release: keep the one that has a season number (else the earliest) and hide the rest.
// Rows are kept so a repeat can never reappear. Must run inside a transaction.
const DUP_WINDOW_MS = 3 * DAY_MS;

function markDuplicates() {
  const rows = db
    .prepare('SELECT id, show, season, episode, platform, timestamp, dup FROM releases WHERE episode IS NOT NULL ORDER BY timestamp')
    .all();
  const groups = new Map();
  for (const r of rows) {
    const key = `${showKey(r.show || '')}|${r.episode}|${r.platform}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const hide = new Set();
  const settle = cluster => {
    if (cluster.length < 2) return;
    const seasons = new Set(cluster.map(r => r.season).filter(s => s != null));
    if (seasons.size > 1) return; // different seasons, not a repost
    const keep = cluster.find(r => r.season != null) || cluster[0];
    cluster.forEach(r => { if (r !== keep) hide.add(r.id); });
  };
  for (const list of groups.values()) {
    let cluster = [];
    for (const r of list) {
      if (cluster.length && r.timestamp - cluster[cluster.length - 1].timestamp > DUP_WINDOW_MS) {
        settle(cluster);
        cluster = [];
      }
      cluster.push(r);
    }
    settle(cluster);
  }

  const setDup = db.prepare('UPDATE releases SET dup = ? WHERE id = ?');
  for (const r of rows) {
    const want = hide.has(r.id) ? 1 : 0;
    if (r.dup !== want) setDup.run(want, r.id);
  }
}

// ---- MyAnimeList list -> releases ----------------------------------------

// Adds one release for an episode. A no-op for episodes already stored or manually removed.
function addMalRelease(show, episode, total, malId, timestamp) {
  const id = `mal:${malId}:${episode}`;
  if (stmts.isRemoved.get(id)) return false;
  const finale = total && episode === total ? ' (FINALE)' : '';
  const res = stmts.insertRelease.run(
    id, `${show} - Episode ${episode}${finale}`, `https://myanimelist.net/anime/${malId}`,
    timestamp, show, String(episode), packPlatforms(withLibrary(show)), total || null
  );
  return Number(res.changes) > 0;
}

// The list groups shows by the weekday they release, in the maintainer's (US) calendar.
const LIST_TIMEZONE = process.env.LIST_TIMEZONE || 'America/Denver';
const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: LIST_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const localWeekday = new Intl.DateTimeFormat('en-US', { timeZone: LIST_TIMEZONE, weekday: 'long' });

// Most recent day (today included, in LIST_TIMEZONE) that falls on the given weekday, as an
// afternoon timestamp that is never in the future. Only an estimate: the list says which day
// a show is released, not when.
function estimateRelease(weekday, now) {
  for (let back = 0; back < 7; back++) {
    const probe = now - back * DAY_MS;
    if (localWeekday.format(probe) !== weekday) continue;
    const [y, m, d] = localDate.format(probe).split('-').map(Number);
    return Math.min(Date.UTC(y, m - 1, d, 19), now); // 19:00 UTC = midday in Denver
  }
  return now;
}

// Compare a fresh copy of the MAL list with the last one: every episode the counter moved
// past becomes a release, stamped with the time it was noticed. Also refreshes the
// "upcoming" list. Returns the number of new releases.
//
// The very first run has nothing to compare with, so it catches up instead: for each show
// that released after the newest old Reddit row, the current episode becomes a release dated
// at its last release day, unless a Reddit row already covers that episode.
function recordMalList(list, now = Date.now()) {
  return transaction(() => {
    const prev = new Map(db.prepare('SELECT * FROM mal_state').all().map(r => [Number(r.mal_id), r]));
    const baseline = !getMeta('mal_baseline_done');
    let added = 0;

    const redditNewest = baseline
      ? Number(db.prepare("SELECT MAX(timestamp) AS t FROM releases WHERE id LIKE 't3\\_%' ESCAPE '\\'").get().t) || 0
      : 0;
    const recentOld = baseline
      ? db.prepare('SELECT show, episode FROM releases WHERE timestamp > ? AND episode IS NOT NULL').all(now - 14 * DAY_MS)
      : [];

    for (const s of list.streaming) {
      const p = prev.get(s.malId);
      if (p) {
        const jump = s.dubbed - Number(p.dubbed);
        // A counter that moves up by a lot is probably a correction, not a batch of releases.
        const first = jump > 3 ? s.dubbed : Number(p.dubbed) + 1;
        for (let ep = first; ep <= s.dubbed; ep++) {
          if (addMalRelease(s.title, ep, s.total, s.malId, now)) added++;
        }
      } else if (baseline) {
        const when = estimateRelease(s.weekday, now);
        const covered = recentOld.some(r => String(r.episode) === String(s.dubbed) && sameShow(r.show || '', s.title));
        if (s.dubbed > 0 && !s.suspended && when > redditNewest && !covered) {
          if (addMalRelease(s.title, s.dubbed, s.total, s.malId, when)) added++;
        }
      } else if (s.dubbed > 0) {
        // A show that just joined the list: its latest episode is the release.
        if (addMalRelease(s.title, s.dubbed, s.total, s.malId, now)) added++;
      }
    }

    const upsertState = db.prepare(`
      INSERT INTO mal_state (mal_id, title, dubbed, total, suspended, weekday) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(mal_id) DO UPDATE SET title = excluded.title, dubbed = excluded.dubbed,
        total = excluded.total, suspended = excluded.suspended, weekday = excluded.weekday
    `);
    // A total that was "?" and later gets filled in (or corrected) also updates the shows' earlier episodes.
    const setTotal = db.prepare("UPDATE releases SET total = ? WHERE id LIKE ? AND total IS NOT ?");
    for (const s of list.streaming) {
      upsertState.run(s.malId, s.title, s.dubbed, s.total, s.suspended ? 1 : 0, s.weekday);
      if (s.total) setTotal.run(s.total, `mal:${s.malId}:%`, s.total);
    }

    db.exec('DELETE FROM upcoming');
    const insertUpcoming = db.prepare('INSERT INTO upcoming (title, season, date_text, date_ms, confirmed) VALUES (?, ?, ?, ?, ?)');
    for (const u of list.upcoming) insertUpcoming.run(u.title, u.season, u.dateText, u.dateMs, u.confirmed ? 1 : 0);

    if (baseline) setMeta('mal_baseline_done', new Date(now).toISOString());
    setMeta('mal_list_updated', list.listUpdated || '');
    setMeta('mal_last_ok', now);
    if (added) markDuplicates();
    return added;
  });
}

// Upcoming simuldubs, soonest first (dated, then "date TBA", then unconfirmed). A show leaves
// the list as soon as it has released an episode, even if the MAL thread still lists it
// as upcoming: it's matched against the shows that have a dubbed episode on the streaming list.
function queryUpcoming(q) {
  const started = db.prepare('SELECT title FROM mal_state WHERE dubbed >= 1').all().map(r => r.title);
  const needle = (q || '').toLowerCase();
  const items = db.prepare('SELECT * FROM upcoming').all()
    .filter(u => !started.some(title => sameSeason(title, u.title)))
    .filter(u => !needle || u.title.toLowerCase().includes(needle))
    .map(u => ({
      title: u.title,
      season: u.season,
      date: u.date_text,
      dateMs: u.date_ms == null ? null : Number(u.date_ms),
      confirmed: Boolean(u.confirmed),
      // CineClark = an earlier season is already in our library
      platforms: withLibrary(u.title)
    }));
  const rank = u => (!u.confirmed ? 2 : u.dateMs == null ? 1 : 0);
  items.sort((a, b) => rank(a) - rank(b) || (a.dateMs ?? 0) - (b.dateMs ?? 0) || a.title.localeCompare(b.title));
  return items;
}

function removeRelease(id) {
  return transaction(() => {
    const res = stmts.deleteRelease.run(id);
    if (res.changes > 0) stmts.addRemoved.run(id);
    markDuplicates();
    return res.changes > 0;
  });
}

// Install a new library matcher and re-tag every release. Returns how many changed.
function applyLibrary(matcher) {
  libraryMatcher = matcher;
  return transaction(() => {
    const rows = db.prepare('SELECT id, show, platform FROM releases').all();
    const update = db.prepare('UPDATE releases SET platform = ? WHERE id = ?');
    let changed = 0;
    for (const row of rows) {
      const packed = packPlatforms(matcher(row.show || '') ? [LIBRARY_PLATFORM] : []);
      if (packed !== row.platform) { update.run(packed, row.id); changed++; }
    }
    if (changed) markDuplicates();
    return changed;
  });
}

// Re-derive show/season/episode (old Reddit rows) and platform (all rows) when the parser
// changes. v7 dropped every platform except CineClark.
function reparseIfNeeded() {
  if (getMeta('parser_version') === String(PARSER_VERSION)) return;
  const rows = db.prepare('SELECT id, title, show, platform FROM releases').all();
  const update = db.prepare('UPDATE releases SET show = ?, season = ?, episode = ?, platform = ?, platform_manual = NULL WHERE id = ?');
  const keepFields = db.prepare('SELECT season, episode FROM releases WHERE id = ?');
  transaction(() => {
    for (const row of rows) {
      let { show, season, episode } = row.id.startsWith('t3_')
        ? parseTitle(row.title)
        : { show: row.show, ...keepFields.get(row.id) };
      update.run(show, season ?? null, episode ?? null, packPlatforms(withLibrary(show, row.platform)), row.id);
    }
  });
  setMeta('parser_version', PARSER_VERSION);
  console.log(`Re-parsed ${rows.length} release(s) (parser v${PARSER_VERSION})`);
}

// Old Reddit rows link to a MAL search for the show instead of the Reddit post.
const REDDIT_LINK = /^https?:\/\/(?:www\.|old\.)?reddit\.com\//i;
function rowToRelease(row) {
  const link = REDDIT_LINK.test(row.link || '')
    ? `https://myanimelist.net/anime.php?cat=anime&q=${encodeURIComponent(row.show || row.title)}`
    : row.link;
  return {
    id: row.id,
    title: row.title,
    link,
    published: new Date(row.timestamp).toISOString(),
    timestamp: row.timestamp,
    show: row.show,
    season: row.season,
    episode: row.episode,
    total: row.total == null ? null : Number(row.total),
    platforms: unpackPlatforms(row.platform)
  };
}

// Build a WHERE clause from the filter object: { from, to, platforms[], q }. `to` is exclusive.
function buildWhere({ from, to, platforms, q }, { skipPlatform = false } = {}) {
  const where = ['dup = 0'];
  const params = [];
  if (from != null) { where.push('timestamp >= ?'); params.push(from); }
  if (to != null) { where.push('timestamp < ?'); params.push(to); }
  if (!skipPlatform && platforms && platforms.length) {
    where.push(`(${platforms.map(() => "platform LIKE ? ESCAPE '\\'").join(' OR ')})`);
    params.push(...platforms.map(name => `%|${name.replace(/[\\%_]/g, '\\$&')}|%`));
  }
  if (q) {
    where.push("title LIKE ? ESCAPE '\\'");
    params.push(`%${q.replace(/[\\%_]/g, '\\$&')}%`);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

function queryReleases(filter, limit, offset) {
  const { sql, params } = buildWhere(filter);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM releases ${sql}`).get(...params).n;
  const rows = db
    .prepare(`SELECT * FROM releases ${sql} ORDER BY timestamp DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { total, releases: rows.map(rowToRelease) };
}

function queryAll(filter) {
  const { sql, params } = buildWhere(filter);
  return db.prepare(`SELECT * FROM releases ${sql} ORDER BY timestamp DESC`).all(...params).map(rowToRelease);
}

// CineClark count for the date range + search (ignoring the platform filter itself).
function queryFacets(filter) {
  const { sql, params } = buildWhere(filter, { skipPlatform: true });
  let library = 0;
  for (const row of db.prepare(`SELECT platform FROM releases ${sql}`).all(...params)) {
    if (unpackPlatforms(row.platform).includes(LIBRARY_PLATFORM)) library++;
  }
  const span = db.prepare('SELECT MIN(timestamp) AS oldest, MAX(timestamp) AS newest, COUNT(*) AS total FROM releases').get();
  return {
    platforms: library ? [{ name: LIBRARY_PLATFORM, count: library }] : [],
    oldest: span.oldest, newest: span.newest, total: Number(span.total)
  };
}

function totalCount() {
  return Number(stmts.count.get().n);
}

reparseIfNeeded();
transaction(markDuplicates);

module.exports = {
  getMeta, setMeta, recordMalList, queryUpcoming, removeRelease, applyLibrary,
  queryReleases, queryAll, queryFacets, totalCount
};
