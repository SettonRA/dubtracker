// Title parsing for r/Animedubs release posts, e.g.
//   "Reincarnated As A Sword - Season 2, Episode 7 - Dub Now Available On HiDive"
//   "BLEACH: Thousand Year Blood War - Season 4, Episode 10 (50) (FINALE) - Dub Available Now on Hulu/Disney+"
//   "Fool Night - Episodes 1-12 (FULL SEASON) - Dub Available Now on Netflix"

// Bump when parsing rules change; the server re-derives stored rows on startup.
const PARSER_VERSION = 2;

function isDubRelease(title) {
  const lc = title.toLowerCase();
  const hasEpisode = /\bepisodes?\b/.test(lc);
  const hasAvailable = lc.includes('available');
  return (hasEpisode && hasAvailable) || lc.includes('full release');
}

// Canonical platform names, keyed by a loosely-normalised form of what people type.
const PLATFORM_ALIASES = {
  crunchyroll: 'Crunchyroll',
  hidive: 'HiDive',
  netflix: 'Netflix',
  hulu: 'Hulu/Disney+',
  huludisney: 'Hulu/Disney+',
  disney: 'Hulu/Disney+',
  primevideo: 'Amazon Prime Video',
  amazonprimevideo: 'Amazon Prime Video',
  amazonprime: 'Amazon Prime Video',
  amazon: 'Amazon Prime Video',
  youtube: 'YouTube',
  oceanveil: 'OceanVeil',
  tubi: 'Tubi',
  max: 'Max',
  hbomax: 'Max',
  funimation: 'Funimation',
  retrocrush: 'RetroCrush'
};

function normalizePlatform(raw) {
  if (!raw) return null;
  const cleaned = raw.replace(/[!.\s]+$/g, '').trim();
  if (!cleaned) return null;
  const key = cleaned.toLowerCase().replace(/[^a-z0-9]/g, '');
  const plusKey = key.replace(/plus$/, '');
  return PLATFORM_ALIASES[key] || PLATFORM_ALIASES[plusKey] || cleaned;
}

// "Crunchyroll/Netflix/Prime Video", "Crunchyroll & Hulu", "Prime Video; Available Next Day On Crunchyroll"
// -> ['Crunchyroll', 'Netflix', 'Amazon Prime Video']
function parsePlatforms(raw) {
  if (!raw) return [];
  const protectedRaw = raw.replace(/hulu\s*\/\s*disney\+?/gi, 'Hulu~Disney+');
  const parts = protectedRaw
    .split(/\s*(?:[\/&,;]|\band\b|\bavailable(?:\s+(?:next\s+day|now))?\s+on\b|\bthen\b)\s*/i)
    .map(part => normalizePlatform(part.replace(/~/g, '/')))
    .filter(Boolean);
  return [...new Set(parts)];
}

// Key used to group the same show across slightly different post titles.
function showKey(name) {
  return name
    .toLowerCase()
    .replace(/½/g, '1/2')
    .replace(/[^a-z0-9]+/g, '');
}

function parseTitle(title) {
  const platformMatch = title.match(/\bavailable(?:\s+now)?\s+on\s+(.+?)\s*$/i);
  const platforms = parsePlatforms(platformMatch && platformMatch[1]);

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
  return { show, season, episode, platforms };
}

module.exports = { PARSER_VERSION, isDubRelease, parseTitle, showKey, normalizePlatform, parsePlatforms };
