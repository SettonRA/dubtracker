// Title parsing for r/Animedubs release posts, e.g.
//   "Reincarnated As A Sword - Season 2, Episode 7 - Dub Now Available On HiDive"
//   "BLEACH: Thousand Year Blood War - Season 4, Episode 10 (50) (FINALE) - Dub Available Now on Hulu/Disney+"
//   "Fool Night - Episodes 1-12 (FULL SEASON) - Dub Available Now on Netflix"

// Bump when parsing rules change; the server re-derives stored rows on startup.
const PARSER_VERSION = 6;

function isDubRelease(title) {
  const lc = title.toLowerCase();
  const hasEpisode = /\bepisodes?\b/.test(lc);
  const hasAvailable = lc.includes('available');
  return (hasEpisode && hasAvailable) || lc.includes('full release');
}

// The platforms we track. Posts are matched to these (typos tolerated, regions and notes
// ignored); anything that matches none of them is "Unknown" and can be assigned by hand
// in admin mode. To track a new platform, add it here and bump PARSER_VERSION.
// `aliases` are lowercase letters/digits only (typos allowed); "Disney+" is matched as "disney".
const PLATFORMS = [
  { name: 'Crunchyroll', aliases: ['crunchyroll'] },
  { name: 'HiDive', aliases: ['hidive'] },
  { name: 'Netflix', aliases: ['netflix'] },
  { name: 'Amazon Prime Video', aliases: ['amazon', 'prime', 'primevideo', 'amazonprime'] },
  { name: 'Hulu', aliases: ['hulu'] },
  { name: 'Disney+', aliases: ['disney'] },
  { name: 'OceanVeil', aliases: ['oceanveil'] },
  { name: 'YouTube', aliases: ['youtube'] },
  // `exact` words must match letter for letter (too short/common to allow typos: "asian")
  { name: 'Amasian TV', aliases: ['amasiantv'], exact: ['amasian'] },
  // Not a streaming service: added automatically to releases of shows that are in our
  // Sonarr library (see sonarr.js), so it has nothing to match in a post title.
  { name: 'CineClark', aliases: [] }
];
const LIBRARY_PLATFORM = 'CineClark';
// Platform names are always listed alphabetically.
const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
const PLATFORM_NAMES = PLATFORMS.map(p => p.name).sort(byName);

function editDistance(a, b) {
  if (a === b) return 0;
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

// Typos allowed by alias length: short words must match exactly so ordinary words
// ("prime", "hulu") aren't confused with them.
const tolerance = alias => (alias.length >= 7 ? 2 : alias.length === 6 ? 1 : 0);

function matchPlatform(word) {
  if (word.length < 4) return null;
  for (const platform of PLATFORMS) {
    if (platform.exact && platform.exact.includes(word)) return platform.name;
    for (const alias of platform.aliases) {
      if (Math.abs(word.length - alias.length) <= tolerance(alias) && editDistance(word, alias) <= tolerance(alias)) {
        return platform.name;
      }
    }
  }
  return null;
}

// "Crunchyroll/Netflix/Prime Video", "Crunchyroll & Hulu (US Only)", "Cruuchyroll",
// "Prime Video; Available Next Day On Crunchyroll" -> canonical names, in order, no repeats.
// Regions and other notes are ignored; text that matches no tracked platform gives [].
function parsePlatforms(raw) {
  if (!raw) return [];
  const words = raw
    .replace(/\bamazon\s+channels?\b/gi, ' ') // "Crunchyroll's Amazon Channel" is still Crunchyroll
    .toLowerCase()
    .match(/[a-z0-9]+/g) || [];
  const found = [];
  const add = name => { if (name && !found.includes(name)) found.push(name); };
  for (let i = 0; i < words.length; i++) {
    const single = matchPlatform(words[i]);
    if (single) { add(single); continue; }
    // "Hi Dive", "Ocean Veil"
    const pair = i + 1 < words.length ? matchPlatform(words[i] + words[i + 1]) : null;
    if (pair) { add(pair); i++; }
  }
  return found.sort(byName);
}

// Key used to group the same show across slightly different post titles.
function showKey(name) {
  return name
    .toLowerCase()
    .replace(/½/g, '1/2')
    .replace(/[^a-z0-9]+/g, '');
}

function parseTitle(title) {
  const epMatch = title.match(/^(.*?)\s+-\s+(?:Season\s+(\d+),\s*)?Episodes?\s+(\d+(?:\.\d+)?(?:\s*-\s*\d+(?:\.\d+)?)?)/i);
  let show;
  let season = null;
  let episode = null;
  if (epMatch) {
    show = epMatch[1].trim();
    season = epMatch[2] ? Number(epMatch[2]) : null;
    episode = epMatch[3].replace(/\s+/g, '');
  } else {
    show = title.split(' - ')[0].trim();
  }
  // Platforms are named somewhere after the show ("Available Now On X", "available in X",
  // "Dub Available (US) on Hulu", "later today on X"), so scan everything after the show
  // name; searching the show itself could match a title that happens to contain a platform.
  // (If the episode pattern didn't match we can't tell where the show ends: scan it all.)
  const platforms = parsePlatforms(epMatch ? title.slice(show.length) : title);
  return { show, season, episode, platforms };
}

module.exports = { PARSER_VERSION, PLATFORM_NAMES, LIBRARY_PLATFORM, byName, isDubRelease, parseTitle, showKey, parsePlatforms };
