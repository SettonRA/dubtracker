const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { PARSER_VERSION, LIBRARY_PLATFORM, parseTitle, showKey, byName } = require('./parse');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '../data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'dubtracker.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS releases (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    link TEXT,
    author TEXT,
    snippet TEXT,
    timestamp INTEGER NOT NULL,
    show TEXT,
    season INTEGER,
    episode TEXT,
    platform TEXT -- '|Crunchyroll|Netflix|' (delimited so each platform can be matched)
  );
  CREATE INDEX IF NOT EXISTS idx_releases_ts ON releases(timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_releases_platform ON releases(platform);
  CREATE TABLE IF NOT EXISTS removed_ids (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`);

// Stored sorted, so the same set of platforms always looks the same (display + dedupe).
const packPlatforms = list => (list.length ? `|${[...list].sort(byName).join('|')}|` : null);
const unpackPlatforms = packed => (packed ? packed.split('|').filter(Boolean) : []);

// `dup` = 1 hides a repost of an episode we already have (see markDuplicates).
const hasColumn = name => db.prepare('PRAGMA table_info(releases)').all().some(c => c.name === name);
if (!hasColumn('dup')) {
  db.exec('ALTER TABLE releases ADD COLUMN dup INTEGER NOT NULL DEFAULT 0');
}
// Hand-assigned platforms (admin edit). NULL = none, use the parsed value in `platform`;
// '' = explicitly Unknown; '|A|B|' = those platforms. A parser re-run never overwrites it.
if (!hasColumn('platform_manual')) {
  db.exec('ALTER TABLE releases ADD COLUMN platform_manual TEXT');
}

// Releases of shows that are in the Sonarr library also get the "CineClark" platform.
// The matcher (show name -> boolean) is installed by applyLibrary() after each Sonarr sync.
let libraryMatcher = null;
// While no matcher exists yet (Sonarr unreachable since startup), a row that already has
// the tag keeps it instead of losing it when the row is re-saved.
const withLibrary = (platforms, show, existingPacked = null) => {
  const tagged = libraryMatcher ? libraryMatcher(show) : unpackPlatforms(existingPacked).includes(LIBRARY_PLATFORM);
  return tagged ? [...platforms, LIBRARY_PLATFORM] : platforms;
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
  upsert: db.prepare(`
    INSERT INTO releases (id, title, link, author, snippet, timestamp, show, season, episode, platform)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title, link = excluded.link, author = excluded.author,
      snippet = excluded.snippet, show = excluded.show, season = excluded.season,
      episode = excluded.episode,
      platform = CASE WHEN releases.platform_manual IS NULL THEN excluded.platform ELSE releases.platform END
  `),
  isRemoved: db.prepare('SELECT 1 FROM removed_ids WHERE id = ?'),
  existingPlatform: db.prepare('SELECT platform FROM releases WHERE id = ?'),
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


// The same episode is often posted more than once with slightly different titles
// ("[FINALE]" vs "(FINALE)", "Season 2, Episode 6" vs "Episode 6"). Posts with the same
// show + episode + platform within DUP_WINDOW_MS are one release: keep the one that has a
// season number (else the earliest) and hide the rest. Rows are kept so a repost can
// never reappear on the next fetch. Must run inside a transaction.
const DUP_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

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

// Insert/update releases (skipping manually removed ones). Returns how many were new.
function upsertReleases(releases) {
  return transaction(() => {
    const before = stmts.count.get().n;
    for (const r of releases) {
      if (stmts.isRemoved.get(r.id)) continue;
      const p = parseTitle(r.title);
      const existing = stmts.existingPlatform.get(r.id);
      stmts.upsert.run(
        r.id, r.title, r.link || null, r.author || null, r.contentSnippet || '',
        r.timestamp, p.show, p.season, p.episode, packPlatforms(withLibrary(p.platforms, p.show, existing && existing.platform))
      );
    }
    markDuplicates();
    return stmts.count.get().n - before;
  });
}

// Admin edit: set a release's platforms by hand (list, [] = Unknown), or pass null to go
// back to the parsed value. Returns the updated release, or null if it doesn't exist.
function setPlatforms(id, list) {
  return transaction(() => {
    const row = db.prepare('SELECT title FROM releases WHERE id = ?').get(id);
    if (!row) return null;
    if (list === null) {
      db.prepare('UPDATE releases SET platform_manual = NULL, platform = ? WHERE id = ?')
        .run(packPlatforms(withLibrary(parseTitle(row.title).platforms, parseTitle(row.title).show)), id);
    } else {
      db.prepare('UPDATE releases SET platform_manual = ?, platform = ? WHERE id = ?')
        .run(packPlatforms(list) || '', packPlatforms(list), id);
    }
    markDuplicates();
    return rowToRelease(db.prepare('SELECT * FROM releases WHERE id = ?').get(id));
  });
}

// Install a new library matcher and re-tag every release that isn't hand-assigned.
// Returns how many releases changed.
function applyLibrary(matcher) {
  libraryMatcher = matcher;
  return transaction(() => {
    const rows = db.prepare('SELECT id, show, platform FROM releases WHERE platform_manual IS NULL').all();
    const update = db.prepare('UPDATE releases SET platform = ? WHERE id = ?');
    let changed = 0;
    for (const row of rows) {
      const list = unpackPlatforms(row.platform).filter(name => name !== LIBRARY_PLATFORM);
      if (matcher(row.show || '')) list.push(LIBRARY_PLATFORM);
      const packed = packPlatforms(list);
      if (packed !== row.platform) { update.run(packed, row.id); changed++; }
    }
    if (changed) markDuplicates();
    return changed;
  });
}

function removeRelease(id) {
  return transaction(() => {
    const res = stmts.deleteRelease.run(id);
    if (res.changes > 0) stmts.addRemoved.run(id);
    markDuplicates();
    return res.changes > 0;
  });
}

function deleteReleases(ids) {
  if (!ids.length) return 0;
  return transaction(() => {
    let n = 0;
    for (const id of ids) n += Number(stmts.deleteRelease.run(id).changes);
    markDuplicates();
    return n;
  });
}

// One-time import of the old JSON files into the database.
function migrateFromJson() {
  if (getMeta('json_migrated')) return;
  const readJson = file => {
    try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8')); }
    catch (err) {
      if (err.code !== 'ENOENT') console.error(`Could not read ${file}:`, err.message);
      return null;
    }
  };
  const removed = readJson('removed.json');
  if (Array.isArray(removed)) {
    transaction(() => removed.forEach(id => stmts.addRemoved.run(id)));
  }
  const releases = readJson('releases.json');
  if (Array.isArray(releases)) {
    const added = upsertReleases(releases);
    console.log(`Migrated ${added} release(s) and ${removed ? removed.length : 0} removal(s) from JSON`);
  }
  setMeta('json_migrated', new Date().toISOString());
}

// Re-derive show/season/episode/platform for every row when the parser changes.
function reparseIfNeeded() {
  if (getMeta('parser_version') === String(PARSER_VERSION)) return;
  const rows = db.prepare('SELECT id, title, platform FROM releases').all();
  const update = db.prepare('UPDATE releases SET show = ?, season = ?, episode = ?, platform = CASE WHEN platform_manual IS NULL THEN ? ELSE platform END WHERE id = ?');
  transaction(() => {
    for (const row of rows) {
      const p = parseTitle(row.title);
      update.run(p.show, p.season, p.episode, packPlatforms(withLibrary(p.platforms, p.show, row.platform)), row.id);
    }
  });
  // Hand-assigned platforms aren't re-parsed, but they follow renames: the old combined
  // "Hulu/Disney+" tag (v5 and earlier) becomes Hulu + Disney+; lists are re-sorted.
  const manual = db.prepare('SELECT id, platform_manual FROM releases WHERE platform_manual IS NOT NULL').all();
  const fixManual = db.prepare('UPDATE releases SET platform_manual = ?, platform = ? WHERE id = ?');
  transaction(() => {
    for (const row of manual) {
      const list = unpackPlatforms(row.platform_manual).flatMap(name => (name === 'Hulu/Disney+' ? ['Hulu', 'Disney+'] : [name]));
      fixManual.run(packPlatforms([...new Set(list)]) || '', packPlatforms([...new Set(list)]), row.id);
    }
  });
  setMeta('parser_version', PARSER_VERSION);
  console.log(`Re-parsed ${rows.length} release(s) (parser v${PARSER_VERSION})`);
}

function rowToRelease(row) {
  return {
    id: row.id,
    title: row.title,
    link: row.link,
    published: new Date(row.timestamp).toISOString(),
    author: row.author,
    contentSnippet: row.snippet,
    timestamp: row.timestamp,
    show: row.show,
    season: row.season,
    episode: row.episode,
    platform: unpackPlatforms(row.platform).join(', ') || null,
    platforms: unpackPlatforms(row.platform),
    platformManual: row.platform_manual != null
  };
}

// Build a WHERE clause from the filter object: { from, to, platforms[], q }.
// `to` is exclusive.
function buildWhere({ from, to, platforms, includeUnknown, q }, { skipPlatform = false } = {}) {
  const where = ['dup = 0'];
  const params = [];
  if (from != null) { where.push('timestamp >= ?'); params.push(from); }
  if (to != null) { where.push('timestamp < ?'); params.push(to); }
  if (!skipPlatform && ((platforms && platforms.length) || includeUnknown)) {
    const parts = platforms.map(() => "platform LIKE ? ESCAPE '\\'");
    params.push(...platforms.map(name => `%|${name.replace(/[\\%_]/g, '\\$&')}|%`));
    if (includeUnknown) parts.push('platform IS NULL');
    where.push(`(${parts.join(' OR ')})`);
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

// Platform counts for the date range + search (ignoring the platform filter itself).
function queryFacets(filter) {
  const { sql, params } = buildWhere(filter, { skipPlatform: true });
  const counts = new Map();
  for (const row of db.prepare(`SELECT platform FROM releases ${sql}`).all(...params)) {
    const list = unpackPlatforms(row.platform);
    for (const name of list.length ? list : ['Unknown']) counts.set(name, (counts.get(name) || 0) + 1);
  }
  const platforms = [...counts].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const span = db.prepare('SELECT MIN(timestamp) AS oldest, MAX(timestamp) AS newest, COUNT(*) AS total FROM releases').get();
  return { platforms, oldest: span.oldest, newest: span.newest, total: Number(span.total) };
}

function idsOlderThan(cutoffMs, floorMs) {
  return db
    .prepare('SELECT id FROM releases WHERE timestamp < ? AND timestamp >= ?')
    .all(cutoffMs, floorMs)
    .map(r => r.id);
}

function totalCount() {
  return Number(stmts.count.get().n);
}

migrateFromJson();
reparseIfNeeded();
transaction(markDuplicates);

module.exports = {
  getMeta, setMeta, upsertReleases, removeRelease, deleteReleases, setPlatforms, applyLibrary,
  queryReleases, queryAll, queryFacets, idsOlderThan, totalCount
};
