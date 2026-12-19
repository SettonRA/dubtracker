// Compares tracked shows with the Sonarr (anime) library so releases can be tagged
// "CineClark" when we already have the show. Title-level only: no episode matching.
//
// Disabled unless SONARR_URL and SONARR_API_KEY are set.

const SONARR_URL = (process.env.SONARR_URL || '').replace(/\/+$/, '');
const SONARR_API_KEY = process.env.SONARR_API_KEY || '';
// A series that was added but has nothing downloaded yet isn't "on CineClark" (set to 0
// to count every series Sonarr knows about).
const MIN_EPISODE_FILES = Number(process.env.SONARR_MIN_EPISODE_FILES ?? 1);

const enabled = Boolean(SONARR_URL && SONARR_API_KEY);

// Trailing season markers: "Season 2", "2nd Season", "The Final Season", "S2", "Part 2",
// "Cour 2", and roman numerals ("II"). Sonarr lists the show once, whatever the season.
const SEASON_SUFFIX = /\s+(?:(?:the\s+)?final\s+season|(?:\d+(?:st|nd|rd|th)\s+)?season(?:\s+\d+)?|s\d+|part\s+\d+|cour\s+\d+|ii|iii|iv|vi?)\s*$/i;

// Normalise a show name so Reddit's and Sonarr's spellings line up: case, punctuation,
// "½", a leading "The", "(2026)" / "(Eng Dub)" suffixes and trailing season markers.
function normalizeTitle(name) {
  let text = String(name || '')
    .toLowerCase()
    .replace(/½/g, '1/2')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/&/g, ' and ')
    .trim();
  for (let i = 0; i < 2; i++) {
    const stripped = text.replace(SEASON_SUFFIX, '');
    if (stripped === text || stripped.replace(/[^a-z0-9]/g, '').length < 3) break;
    text = stripped;
  }
  return text.replace(/^\s*the\s+/, '').replace(/[^a-z0-9]+/g, '');
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Spelling slips ("Saintness"/"Saintess") are tolerated only on longer names, so different
// short titles ("Overflow"/"Overlord") are never confused.
const typosAllowed = length => (length >= 20 ? 2 : length >= 10 ? 1 : 0);

// Build a matcher from the /api/v3/series response: show name -> is it in the library?
// Results are cached per name for the life of the matcher.
function buildMatcher(series) {
  const keys = new Set();
  for (const s of series) {
    if ((s.statistics?.episodeFileCount ?? 0) < MIN_EPISODE_FILES) continue;
    for (const title of [s.title, s.sortTitle, ...(s.alternateTitles || []).map(a => a.title)]) {
      const key = normalizeTitle(title);
      if (key.length >= 3) keys.add(key);
    }
  }
  const list = [...keys];
  const cache = new Map();

  const lookup = key => {
    if (key.length < 3) return false;
    if (keys.has(key)) return true;
    const tolerance = typosAllowed(key.length);
    return tolerance > 0 && list.some(other => Math.abs(other.length - key.length) <= tolerance && editDistance(key, other) <= tolerance);
  };

  return show => {
    const key = normalizeTitle(show);
    if (key.length < 3) return false;
    if (cache.has(key)) return cache.get(key);
    let found = lookup(key);
    // MyAnimeList names a cour by its arc ("Tokyo Revengers: War of the Three Titan Arc") while
    // Sonarr lists the show once under its main title, so try the name before the subtitle.
    // The base must be long enough ("Fate", "Re") that it can't match unrelated shows.
    if (!found) {
      const base = normalizeTitle(String(show || '').split(/\s*:\s*|\s+-\s+/)[0]);
      if (base !== key && base.length >= 8) found = lookup(base);
    }
    // ...or the show is a library title with an arc appended and no separator
    // ("MASHLE: MAGIC AND MUSCLES The Tri-Magicathlon ... Arc"). Long titles only, so a short
    // one can't match everything that starts with it.
    if (!found) found = list.some(other => other.length >= 10 && key.startsWith(other));
    cache.set(key, found);
    return found;
  };
}

// Fetch the series list. Throws on failure (callers keep the previous result).
async function fetchLibraryMatcher() {
  const response = await fetch(`${SONARR_URL}/api/v3/series`, {
    headers: { 'X-Api-Key': SONARR_API_KEY },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error(`Sonarr returned ${response.status}`);
  const series = await response.json();
  if (!Array.isArray(series)) throw new Error('Unexpected Sonarr response');
  return { matcher: buildMatcher(series), seriesCount: series.length };
}

module.exports = { enabled, normalizeTitle, buildMatcher, fetchLibraryMatcher };
