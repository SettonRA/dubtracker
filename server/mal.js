// Source of truth: the "Upcoming Dubbed Anime" MyAnimeList forum thread kept by Kenny_Stryker
// (https://myanimelist.net/forum/?topicid=1692966). Its first post lists every currently
// streaming simuldub by weekday with a dubbed-episode counter, e.g. "(Episodes: 9/12)", plus
// the upcoming simuldubs. The counter going up is how a new episode is detected.
//
// The post is hand-written HTML with unclosed <li> tags, so it is split on tags rather than
// walked as a DOM tree. A layout change makes parseList throw instead of returning junk.
const { normalizeTitle } = require('./sonarr');

const FORUM_URL = process.env.MAL_FORUM_URL || 'https://myanimelist.net/forum/?topicid=1692966';
const REQUEST_HEADERS = { 'User-Agent': 'dubtracker/2.0 (+https://dubs.cineclark.studio)' };
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–',
  eacute: 'é', Eacute: 'É', egrave: 'è', aacute: 'á', oacute: 'ó',
  uuml: 'ü', ouml: 'ö', auml: 'ä', hellip: '…', times: '×',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“'
};

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

const toText = html => decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// Everything before the next <br>, <ul> or </ul>: one list entry's own line.
const firstLine = chunk => chunk.split(/<br\s*\/?>|<\/?ul>/i)[0] ?? '';

// Splits the post into { heading, body } on its <b>...</b> headings.
function sections(postHtml) {
  const headings = [...postHtml.matchAll(/<b>(.*?)<\/b>/gis)];
  return headings.map((h, i) => ({
    heading: toText(h[1]),
    body: postHtml.slice(h.index + h[0].length, headings[i + 1] ? headings[i + 1].index : postHtml.length)
  }));
}

function parseList(pageHtml) {
  // The first message on the page is the list itself.
  const start = pageHtml.search(/<table[^>]*id="message\d+"[^>]*>\s*<tr>\s*<td>/i);
  if (start < 0) throw new Error('MAL forum layout changed: first post not found');
  const rest = pageHtml.slice(start);
  const end = rest.search(/<\/td>\s*<\/tr>\s*<\/table>/i);
  const postHtml = end < 0 ? rest : rest.slice(0, end);

  const streaming = [];
  const upcoming = [];

  for (const { heading, body } of sections(postHtml)) {
    if (/^Currently Streaming SimulDubbed Anime/i.test(heading)) {
      let weekday = null;
      for (const chunk of body.split(/<li>/i).slice(1)) {
        const line = firstLine(chunk);
        const text = toText(line);
        if (WEEKDAYS.includes(text)) { weekday = text; continue; }
        const link = line.match(/<a [^>]*href="https?:\/\/myanimelist\.net\/anime\/(\d+)[^"]*"[^>]*>(.*?)<\/a>/is);
        if (!weekday || !link) continue;
        const eps = text.match(/\(Episodes:\s*(\d+)\s*\/\s*(\d+|\?*)\s*\)/i);
        streaming.push({
          malId: Number(link[1]),
          title: toText(link[2]),
          dubbed: eps ? Number(eps[1]) : 0,
          total: eps && /^\d+$/.test(eps[2]) ? Number(eps[2]) : null,
          suspended: /\)\s*\*\*/.test(text),
          weekday
        });
      }
      continue;
    }

    // Only the simuldub sections: "Upcoming Dubbed Anime" (movies / home releases) and
    // "Released ... Awaiting Streaming" are a different thing and are left out.
    const season = heading.match(/^Upcoming SimulDubbed Anime for (.+?)\s*-\s*\d+$/i);
    if (season) {
      for (const chunk of body.split(/<li>/i).slice(1)) {
        const text = toText(firstLine(chunk));
        if (!text) continue;
        const confirmed = !text.endsWith('*');
        const clean = text.replace(/\*+$/, '').trim();
        const dated = clean.match(/^(.*?)\s+-\s+([A-Z][a-z]+ \d{1,2}, \d{4})$/);
        const dateText = dated ? dated[2] : null;
        const dateMs = dateText ? Date.parse(`${dateText} 12:00:00 UTC`) : NaN;
        upcoming.push({
          title: dated ? dated[1] : clean,
          season: season[1].trim(),
          dateText,
          dateMs: Number.isFinite(dateMs) ? dateMs : null,
          confirmed
        });
      }
    }
  }

  if (streaming.length < 5) {
    throw new Error(`MAL forum layout changed: only ${streaming.length} streaming dubs found`);
  }
  const updated = postHtml.match(/Last Updated:\s*<b>([^<]+)<\/b>/i);
  return { listUpdated: updated ? updated[1].trim() : null, streaming, upcoming };
}

async function fetchList() {
  const response = await fetch(FORUM_URL, { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`MAL returned ${response.status}`);
  return parseList(await response.text());
}

// ---- Matching show names written by hand in different places ----

const ROMAN = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
function seasonNumber(name) {
  const s = String(name || '').toLowerCase();
  const m = s.match(/(\d+)(?:st|nd|rd|th)\s+season|season\s+(\d+)|\bs(\d+)\b|\bpart\s+(\d+)/);
  if (m) return Number(m[1] || m[2] || m[3] || m[4]);
  const roman = s.match(/\b(ii|iii|iv|vi?)\s*$/);
  return roman ? ROMAN[roman[1]] : 1;
}

// Same show and same season ("Black Clover Season 2" is not "Black Clover Season 3").
function sameSeason(a, b) {
  const ka = normalizeTitle(a);
  return ka.length >= 3 && ka === normalizeTitle(b) && seasonNumber(a) === seasonNumber(b);
}

// Same show, season ignored; one name may also be a longer form of the other
// ("Tokyo Revengers" / "Tokyo Revengers: War of the Three Titan Arc").
function sameShow(a, b) {
  const ka = normalizeTitle(a);
  const kb = normalizeTitle(b);
  if (ka.length < 3 || kb.length < 3) return false;
  if (ka === kb) return true;
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  return short.length >= 6 && long.includes(short);
}

module.exports = { FORUM_URL, WEEKDAYS, parseList, fetchList, sameSeason, sameShow, seasonNumber };
