// Auto-refresh every 5 minutes
const AUTO_REFRESH_INTERVAL = 5 * 60 * 1000;

let autoRefreshTimer = null;

// The Sonarr button only makes sense from the tailnet. A tailnet-only hostname (resolves
// through Headscale DNS only) is probed from the browser; if it answers, the visitor is on
// Tailscale and the buttons are revealed (CSS hides .download-btn until body.tailnet).
// Any tailnet-only host works here; change it if this one is ever retired.
const TAILNET_PROBE_URL = 'https://prometheus.tech-ra.net/-/healthy';

async function detectTailnet() {
    try {
        const cached = sessionStorage.getItem('onTailnet');
        if (cached !== null) return cached === '1';
    } catch (e) { /* storage blocked: probe every time */ }
    let reachable = false;
    try {
        // no-cors: we only care that the connection succeeds, not about the response body
        await fetch(TAILNET_PROBE_URL, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(3000) });
        reachable = true;
    } catch (e) { /* DNS failure / unreachable / timeout: not on the tailnet */ }
    try { sessionStorage.setItem('onTailnet', reachable ? '1' : '0'); } catch (e) { /* ignore */ }
    return reachable;
}

detectTailnet().then(onTailnet => document.body.classList.toggle('tailnet', onTailnet));

// ---- Filter state (mirrored in the URL so views are linkable) ----
const state = {
    range: 'week',       // week | month | year | all | y2025 (calendar year)
    platforms: new Set(),
    q: '',
    view: 'releases',    // releases | shows
    sort: 'latest',
    page: 1,
    hasMore: false
};

function loadStateFromUrl() {
    const p = new URLSearchParams(location.search);
    if (p.get('range')) state.range = p.get('range');
    if (p.get('platform')) state.platforms = new Set(p.get('platform').split(',').filter(Boolean));
    state.q = p.get('q') || '';
    if (p.get('view') === 'shows') state.view = 'shows';
    if (p.get('sort') === 'name') state.sort = 'name';
}

function saveStateToUrl() {
    const p = new URLSearchParams();
    if (state.range !== 'week') p.set('range', state.range);
    if (state.platforms.size) p.set('platform', [...state.platforms].join(','));
    if (state.q) p.set('q', state.q);
    if (state.view !== 'releases') p.set('view', state.view);
    if (state.view === 'shows' && state.sort !== 'latest') p.set('sort', state.sort);
    const qs = p.toString();
    history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : ''));
}

function filterParams() {
    const p = new URLSearchParams();
    if (/^y\d{4}$/.test(state.range)) p.set('year', state.range.slice(1));
    else p.set('range', state.range);
    if (state.platforms.size) p.set('platform', [...state.platforms].join(','));
    if (state.q) p.set('q', state.q);
    return p;
}

// Admin mode: visit /?admin once to enter the token; it's kept in this browser.
// Without it no remove buttons are shown (the server also enforces the token).
let adminToken = '';
try {
    if (new URLSearchParams(location.search).has('admin')) {
        const entered = prompt('Admin token (leave blank to turn admin mode off):');
        if (entered !== null) {
            if (entered) localStorage.setItem('adminToken', entered);
            else localStorage.removeItem('adminToken');
        }
        history.replaceState(null, '', location.pathname);
    }
    adminToken = localStorage.getItem('adminToken') || '';
} catch (e) { /* storage blocked: admin mode unavailable */ }


const els = {
    loading: document.getElementById('loading'),
    error: document.getElementById('error'),
    releases: document.getElementById('releases'),
    none: document.getElementById('noReleases'),
    loadMore: document.getElementById('loadMoreBtn'),
    summary: document.getElementById('resultSummary'),
    chips: document.getElementById('platformChips'),
    range: document.getElementById('rangeSelect'),
    search: document.getElementById('searchInput'),
    showTools: document.getElementById('showTools'),
    showSort: document.getElementById('showSort')
};

// Build the time-range dropdown; calendar years come from how far back the data goes.
let rangeBuilt = false;
function buildRangeOptions(oldestMs) {
    const options = [
        ['week', 'Last week'], ['month', 'Last month'], ['year', 'Last 12 months'], ['all', 'All time']
    ];
    if (oldestMs) {
        const thisYear = new Date().getUTCFullYear();
        for (let y = thisYear; y >= new Date(oldestMs).getUTCFullYear(); y--) options.push([`y${y}`, String(y)]);
    }
    els.range.innerHTML = '';
    for (const [value, label] of options) {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = label;
        els.range.appendChild(opt);
    }
    if (!options.some(o => o[0] === state.range)) state.range = 'week';
    els.range.value = state.range;
}

function renderChips(platforms) {
    els.chips.innerHTML = '';
    const counts = new Map(platforms.map(p => [p.name, p.count]));
    // Keep selected platforms visible even if the current range has none
    for (const name of state.platforms) if (!counts.has(name)) counts.set(name, 0);
    for (const [name, count] of counts) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'chip' + (state.platforms.has(name) ? ' active' : '');
        chip.innerHTML = `${escapeHtml(name)}<span class="count">${count}</span>`;
        chip.addEventListener('click', () => {
            if (state.platforms.has(name)) state.platforms.delete(name);
            else state.platforms.add(name);
            loadResults();
        });
        els.chips.appendChild(chip);
    }
}

async function loadFacets() {
    // Facets ignore the platform filter so chips stay clickable
    const p = filterParams();
    p.delete('platform');
    const response = await fetch(`/api/facets?${p}`);
    if (!response.ok) throw new Error('Failed to fetch facets');
    const facets = await response.json();
    if (!rangeBuilt) { buildRangeOptions(facets.oldest); rangeBuilt = true; }
    renderChips(facets.platforms);
}

function syncControls() {
    els.search.value = state.q;
    els.range.value = state.range;
    els.showSort.value = state.sort;
    document.getElementById('viewReleases').classList.toggle('active', state.view === 'releases');
    document.getElementById('viewShows').classList.toggle('active', state.view === 'shows');
    els.showTools.style.display = state.view === 'shows' ? '' : 'none';
}

// Load results for the current filters from page 1
async function loadResults() {
    state.page = 1;
    saveStateToUrl();
    syncControls();
    els.loading.style.display = 'block';
    els.error.style.display = 'none';
    els.none.style.display = 'none';
    els.loadMore.style.display = 'none';
    els.releases.innerHTML = '';
    els.releases.className = state.view === 'shows' ? 'releases-container shows-container' : 'releases-container';

    try {
        await loadFacets();
        if (state.view === 'shows') await loadShows();
        else await loadReleasePage();
        resetAutoRefresh();
    } catch (error) {
        console.error('Error loading results:', error);
        els.error.style.display = 'block';
    } finally {
        els.loading.style.display = 'none';
    }
}

async function loadReleasePage() {
    const p = filterParams();
    p.set('page', state.page);
    const response = await fetch(`/api/releases?${p}`);
    if (!response.ok) throw new Error('Failed to fetch');
    const data = await response.json();

    updateLastUpdated(data.lastUpdated);
    els.summary.textContent = `${data.total} release${data.total === 1 ? '' : 's'}`;
    if (data.total === 0) {
        els.none.style.display = 'block';
        return;
    }
    data.releases.forEach(r => els.releases.appendChild(createReleaseCard(r)));
    state.hasMore = data.hasMore;
    els.loadMore.style.display = data.hasMore ? '' : 'none';
}

async function loadShows() {
    const p = filterParams();
    p.set('sort', state.sort);
    const response = await fetch(`/api/shows?${p}`);
    if (!response.ok) throw new Error('Failed to fetch');
    const data = await response.json();

    updateLastUpdated(new Date().toISOString());
    els.summary.textContent = `${data.showCount} show${data.showCount === 1 ? '' : 's'} \u00b7 ${data.releaseCount} release${data.releaseCount === 1 ? '' : 's'}`;
    currentShows = data.shows;
    if (data.shows.length === 0) {
        els.none.style.display = 'block';
        return;
    }
    data.shows.forEach(show => els.releases.appendChild(createShowCard(show)));
}

let currentShows = [];

function episodeLabel(item) {
    if (!item.episode) return 'Release';
    const season = item.season ? `S${item.season} ` : '';
    return `${season}E${item.episode}`;
}

function createShowCard(show) {
    const card = document.createElement('details');
    card.className = 'show-card';
    const platforms = show.platforms.join(', ');
    const latest = new Date(show.latest).toLocaleDateString();
    card.innerHTML = `
        <summary>
            <span class="show-name">${escapeHtml(show.name)}</span>
            <span class="show-info">${show.count} release${show.count === 1 ? '' : 's'}${platforms ? ' \u00b7 ' + escapeHtml(platforms) : ''} \u00b7 latest ${latest}</span>
            <button class="download-btn" data-title="${escapeHtml(show.name)}" title="Add to Sonarr">\u2b07\ufe0f</button>
        </summary>
        <ul class="show-items">
            ${show.items.map(item => `
                <li>
                    <span class="ep">${escapeHtml(episodeLabel(item))}</span>
                    <a href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.platform || 'Unknown platform')}</a>
                    <span class="when">${new Date(item.timestamp).toLocaleDateString()}</span>
                </li>`).join('')}
        </ul>
    `;
    const btn = card.querySelector('.download-btn');
    btn.addEventListener('click', event => {
        event.preventDefault(); // don't toggle the <details>
        openInSonarr(btn);
    });
    return card;
}

// Drop the trailing "- Dub Now Available On <platform>" text; the platform badge covers it.
function displayTitle(release) {
    if (!release.platform) return release.title;
    const trimmed = release.title.replace(/\s+-\s+(?:dub\s+)?(?:now\s+)?available\b.*$/i, '').trim();
    return trimmed || release.title;
}

// Display a single release card
function createReleaseCard(release) {
    const publishedDate = new Date(release.published);
    const timeAgo = getTimeAgo(publishedDate);

    // Check for special episode types. Look only at the part after the show name so a
    // show called "Final Fantasy ..." or an episode title with "Final" in it isn't flagged.
    const rest = (release.show && release.title.startsWith(release.show)
        ? release.title.slice(release.show.length) : release.title).toUpperCase();
    // Match "Episode 1" but not 10-19: word boundary after the 1 ensures "Episode 10" won't match
    const isEpisodeOne = /\bEPISODE\s+1\b/.test(rest);
    const isPremiere = /\bPREMIERE\b/.test(rest) || isEpisodeOne;
    const isFinale = /\bFINALE\b|[(\[]\s*FINAL\s*[)\]]|\bFINAL EPISODE\b/.test(rest);
    const isFullRelease = rest.includes('FULL RELEASE');
    const titleClass = isPremiere ? 'premiere' : (isFinale ? 'finale' : (isFullRelease ? 'full-release' : ''));

    const card = document.createElement('div');
    card.className = `release-card ${titleClass}`;

    card.innerHTML = `
        <div class="release-header">
            <div class="release-title ${titleClass}">
                <h2><a href="${escapeHtml(release.link)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(release.title)}">${escapeHtml(displayTitle(release))}</a></h2>
            </div>
        </div>
        <div class="release-meta">
            <div class="meta-item">
                <span>\ud83d\udd52</span>
                <span>${timeAgo}</span>
            </div>
            <div class="meta-item">
                <span>\ud83d\udcc5</span>
                <span>${publishedDate.toLocaleDateString()}</span>
            </div>
            ${release.platform ? `<div class="meta-item"><span class="platform-badge">${escapeHtml(release.platform)}</span></div>` : ''}
            <button class="download-btn" data-title="${escapeHtml(release.title)}" title="Add to Sonarr">
                \u2b07\ufe0f
            </button>
            ${adminToken ? '<button class="remove-btn" title="Remove this entry">\ud83d\uddd1\ufe0f</button>' : ''}
        </div>
    `;

    const downloadBtn = card.querySelector('.download-btn');
    downloadBtn.addEventListener('click', () => openInSonarr(downloadBtn));

    const removeBtn = card.querySelector('.remove-btn');
    if (removeBtn) removeBtn.addEventListener('click', () => removeRelease(release));

    return card;
}

// Remove an entry after confirmation
async function removeRelease(release) {
    if (!confirm(`Remove this entry?

${release.title}

It won't come back on the next refresh.`)) return;
    try {
        const response = await fetch(`/api/releases/${encodeURIComponent(release.id)}`, {
            method: 'DELETE',
            headers: { 'X-Admin-Token': adminToken }
        });
        if (response.status === 401) {
            localStorage.removeItem('adminToken');
            adminToken = '';
            alert('Admin token was rejected. Visit /?admin to enter it again.');
        } else if (!response.ok && response.status !== 404) {
            alert('Could not remove the entry.');
        }
    } catch (error) {
        alert('Could not remove the entry.');
    }
    loadResults();
}

// Calculate time ago
function getTimeAgo(date) {
    const seconds = Math.floor((new Date() - date) / 1000);
    
    const intervals = {
        year: 31536000,
        month: 2592000,
        week: 604800,
        day: 86400,
        hour: 3600,
        minute: 60
    };

    for (const [unit, secondsInUnit] of Object.entries(intervals)) {
        const interval = Math.floor(seconds / secondsInUnit);
        if (interval >= 1) {
            return `${interval} ${unit}${interval > 1 ? 's' : ''} ago`;
        }
    }

    return 'Just now';
}

// Update last updated timestamp
function updateLastUpdated(timestamp) {
    const lastUpdatedEl = document.getElementById('lastUpdated');
    const date = new Date(timestamp);
    lastUpdatedEl.textContent = `Last updated: ${date.toLocaleTimeString()}`;
}

// Escape HTML to prevent XSS
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// Open show in Sonarr
function openInSonarr(button) {
    const fullTitle = button.getAttribute('data-title');
    // Extract just the show title (everything before " - Episode", " - Season", or " - Dub")
    const title = fullTitle.split(' - ')[0];

    // URL encode the title for the search parameter
    const encodedTitle = encodeURIComponent(title);
    const sonarrUrl = `https://anime.cineclark.studio/add/new?term=${encodedTitle}`;

    // Open in new tab
    window.open(sonarrUrl, '_blank', 'noopener,noreferrer');

    // Visual feedback
    const originalText = button.textContent;
    button.textContent = '\u2705';
    button.style.background = 'var(--success)';

    setTimeout(() => {
        button.textContent = originalText;
        button.style.background = '';
    }, 1500);
}

// Reset auto-refresh timer (skipped while paging deep or browsing open show lists)
function resetAutoRefresh() {
    if (autoRefreshTimer) clearTimeout(autoRefreshTimer);
    autoRefreshTimer = setTimeout(() => {
        const busy = state.page > 1 || document.querySelector('.show-card[open]');
        if (!busy) loadResults();
        else resetAutoRefresh();
    }, AUTO_REFRESH_INTERVAL);
}

// ---- Controls ----
let searchTimer = null;
els.search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
        state.q = els.search.value.trim();
        loadResults();
    }, 300);
});

els.range.addEventListener('change', () => {
    state.range = els.range.value;
    loadResults();
});

els.showSort.addEventListener('change', () => {
    state.sort = els.showSort.value;
    loadResults();
});

document.getElementById('viewReleases').addEventListener('click', () => {
    state.view = 'releases';
    loadResults();
});
document.getElementById('viewShows').addEventListener('click', () => {
    state.view = 'shows';
    loadResults();
});

els.loadMore.addEventListener('click', async () => {
    els.loadMore.disabled = true;
    state.page++;
    try {
        await loadReleasePage();
    } catch (error) {
        state.page--;
        els.error.style.display = 'block';
    }
    els.loadMore.disabled = false;
});

document.getElementById('copyShows').addEventListener('click', async event => {
    const btn = event.currentTarget;
    const text = currentShows.map(s => s.name).join('\n');
    try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied!';
    } catch (error) {
        btn.textContent = 'Copy failed';
    }
    setTimeout(() => { btn.textContent = 'Copy list'; }, 1500);
});

// Manual refresh button
document.getElementById('refreshBtn').addEventListener('click', async () => {
    const btn = document.getElementById('refreshBtn');
    btn.disabled = true;
    btn.textContent = '\ud83d\udd04 Refreshing...';
    await loadResults();
    btn.disabled = false;
    btn.textContent = '\ud83d\udd04 Refresh';
});

// Initial load
loadStateFromUrl();
loadResults();
