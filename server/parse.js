// Title parsing for the historical r/Animedubs rows (ids "t3_...") kept from before the
// tracker switched to the MyAnimeList list (see mal.js). Titles look like
//   "Reincarnated As A Sword - Season 2, Episode 7 - Dub Now Available On HiDive"
//   "Fool Night - Episodes 1-12 (FULL SEASON) - Dub Available Now on Netflix"
// Platforms in those titles are no longer read: only "CineClark" is tracked.

// Bump when parsing rules change; the server re-derives stored rows on startup.
const PARSER_VERSION = 7;

// Not a streaming service: added automatically to releases of shows that are in our
// Sonarr library (see sonarr.js).
const LIBRARY_PLATFORM = 'CineClark';

// Platform names are always listed alphabetically.
const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

// Key used to group the same show across slightly different titles.
function showKey(name) {
  return name
    .toLowerCase()
    .replace(/½/g, '1/2')
    .replace(/[^a-z0-9]+/g, '');
}

function parseTitle(title) {
  const epMatch = title.match(/^(.*?)\s+-\s+(?:Season\s+(\d+),\s*)?Episodes?\s+(\d+(?:\.\d+)?(?:\s*-\s*\d+(?:\.\d+)?)?)/i);
  if (!epMatch) return { show: title.split(' - ')[0].trim(), season: null, episode: null };
  return {
    show: epMatch[1].trim(),
    season: epMatch[2] ? Number(epMatch[2]) : null,
    episode: epMatch[3].replace(/\s+/g, '')
  };
}

module.exports = { PARSER_VERSION, LIBRARY_PLATFORM, byName, parseTitle, showKey };
