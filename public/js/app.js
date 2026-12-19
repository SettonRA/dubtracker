// Auto-refresh every 5 minutes
const AUTO_REFRESH_INTERVAL = 5 * 60 * 1000;

let autoRefreshTimer = null;

// Tailnet-only features (Sonarr buttons, admin mode). The server decides: tailnet visitors
// reach this site through split DNS (Headscale -> Proxy01's tailnet IP), so their request
// arrives from a 100.64.0.0/10 address. CSS hides .download-btn / #adminBtn until
// body.tailnet is set; the server also enforces it for admin actions.
let onTailnet = false;
const tailnetReady = fetch('/api/whoami', { cache: 'no-store' })
    .then(response => response.json())
    .then(data => { onTailnet = !!data.tailnet; })
    .catch(() => { onTailnet = false; })
    .then(() => document.body.classList.toggle('tailnet', onTailnet));

// ---- Filter state (mirrored in the URL so views are linkable) ----
const state = {
    range: 'week',       // today | week | month | year | all | y2025 (calendar year)
    platforms: new Set(),
    q: '',
    view: 'releases',    // releases | shows | upcoming
    sort: 'latest',
    page: 1,
    hasMore: false
};

function loadStateFromUrl() {
    const p = new URLSearchParams(location.search);
    if (p.get('range')) state.range = p.get('range');
    if (p.get('platform')) state.platforms = new Set(p.get('platform').split(',').filter(Boolean));
    state.q = p.get('q') || '';
    if (p.get('view') === 'shows' || p.get('view') === 'upcoming') state.view = p.get('view');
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
    if (state.range === 'today') p.set('since', new Date().setHours(0, 0, 0, 0)); // local midnight
    if (state.platforms.size) p.set('platform', [...state.platforms].join(','));
    if (state.q) p.set('q', state.q);
    return p;
}

// Admin mode: the footer Admin button (tailnet only) toggles it, remembered in this browser.
// Remove buttons show only on the tailnet with admin mode on; the server independently
// refuses admin actions from anywhere but the tailnet.
let adminMode = false;
try { adminMode = localStorage.getItem('adminMode') === '1'; } catch (e) { /* storage blocked: stays off after reload */ }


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
        ['today', 'Today'], ['week', 'Last week'], ['month', 'Last month'], ['year', 'Last 12 months'], ['all', 'All time']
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
    document.getElementById('viewUpcoming').classList.toggle('active', state.view === 'upcoming');
    els.showTools.style.display = state.view === 'shows' ? '' : 'none';
    // Upcoming shows have no release date yet, so the time range and platform chips don't apply
    els.range.style.display = state.view === 'upcoming' ? 'none' : '';
    els.chips.style.display = state.view === 'upcoming' ? 'none' : '';
}

// Load results for the current filters from page 1
async function loadResults() {
    state.page = 1;
    saveStateToUrl();
    syncControls();
    els.loading.style.display = 'block';
    els.error.style.display = 'none';
    els.none.style.display = 'none';
    els.none.textContent = 'No dub releases match these filters.';
    els.loadMore.style.display = 'none';
    els.releases.innerHTML = '';
    els.releases.className = state.view === 'shows' ? 'releases-container shows-container' : 'releases-container';

    try {
        if (state.view === 'upcoming') {
            await loadUpcoming();
        } else {
            await loadFacets();
            if (state.view === 'shows') await loadShows();
            else await loadReleasePage();
        }
        loadStatus();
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

async function loadUpcoming() {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    const response = await fetch(`/api/upcoming?${p}`);
    if (!response.ok) throw new Error('Failed to fetch');
    const data = await response.json();

    updateLastUpdated(new Date().toISOString());
    els.summary.textContent = `${data.total} upcoming show${data.total === 1 ? '' : 's'}`;
    if (data.items.length === 0) {
        els.none.textContent = 'No upcoming dubs match.';
        els.none.style.display = 'block';
        return;
    }
    data.items.forEach(item => els.releases.appendChild(createUpcomingCard(item)));
}

// When it's due: the date, "Date TBA", or "Unconfirmed" (the list marks those with a *)
function upcomingTiming(item) {
    if (item.date) return item.confirmed ? item.date : `${item.date} (unconfirmed)`;
    return item.confirmed ? 'Date TBA' : 'Unconfirmed';
}

function createUpcomingCard(item) {
    const card = document.createElement('div');
    card.className = 'release-card';
    card.innerHTML = `
        <div class="release-header">
            <div class="release-title">
                <h2>${escapeHtml(item.title)}</h2>
            </div>
        </div>
        <div class="release-meta">
            <div class="meta-item">
                <span>\ud83d\udcc5</span>
                <span>${escapeHtml(upcomingTiming(item))}</span>
            </div>
            <div class="meta-item platform-badges">${platformBadges(item)}</div>
            <button class="download-btn" data-title="${escapeHtml(item.title)}" title="Add to Sonarr">
                \u2b07\ufe0f
            </button>
        </div>
    `;
    const btn = card.querySelector('.download-btn');
    btn.addEventListener('click', () => openInSonarr(btn));
    return card;
}

// Footer: where the data comes from and how fresh the list is
async function loadStatus() {
    try {
        const response = await fetch('/api/status', { cache: 'no-store' });
        if (!response.ok) return;
        const s = await response.json();
        const updated = s.listUpdated ? ` \u2022 list last updated ${escapeHtml(s.listUpdated)}` : '';
        document.getElementById('sourceInfo').innerHTML =
            `Episodes from the <a href="${escapeHtml(s.sourceUrl)}" target="_blank" rel="noopener noreferrer">MyAnimeList dub list</a>${updated} \u2022 Checked every 15 minutes`;
    } catch (error) { /* footer is cosmetic */ }
}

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
                    <a href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">MyAnimeList</a>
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

// The title as stored ("Show - Episode 9"), minus the old Reddit "- Dub Available On <platform>" tail.
function displayTitle(release) {
    let title = release.title.replace(/\s+-\s+(?:dub\s+)?(?:now\s+)?available\b.*$/i, '').trim() || release.title;
    // Episode 1 is the premiere (the card is also coloured green); finales already say "(FINALE)"
    if (String(release.episode) === '1' && !/premiere/i.test(title)) title += ' (PREMIERE)';
    // Episodes in the season, when the list knows it: "Firefly Wedding - Episode 9 - (12)".
    // Left off the finale, which is already marked "(FINALE)" and is the last episode by definition.
    const isFinale = release.total && String(release.episode) === String(release.total);
    return release.total && !isFinale ? `${title} - (${release.total})` : title;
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
                <span${timeAgo === 'Today' ? ' class="is-today"' : ''}>${timeAgo}</span>
            </div>
            <div class="meta-item">
                <span>\ud83d\udcc5</span>
                <span>${publishedDate.toLocaleDateString()}</span>
            </div>
            <div class="meta-item platform-badges">${platformBadges(release)}</div>
            <button class="download-btn" data-title="${escapeHtml(release.title)}" title="Add to Sonarr">
                \u2b07\ufe0f
            </button>
            ${onTailnet && adminMode ? '<button class="remove-btn" title="Remove this entry">\ud83d\uddd1\ufe0f</button>' : ''}
        </div>
    `;

    const downloadBtn = card.querySelector('.download-btn');
    downloadBtn.addEventListener('click', () => openInSonarr(downloadBtn));

    const removeBtn = card.querySelector('.remove-btn');
    if (removeBtn) removeBtn.addEventListener('click', () => removeRelease(release));

    return card;
}

// CineClark badge (the only platform) when the show is in our library
function platformBadges(release) {
    return (release.platforms || []).map(name => `<span class="platform-badge">${escapeHtml(name)}</span>`).join('');
}

// Remove an entry after confirmation
async function removeRelease(release) {
    if (!confirm(`Remove this entry?

${release.title}

It won't come back on the next refresh.`)) return;
    try {
        const response = await fetch(`/api/releases/${encodeURIComponent(release.id)}`, {
            method: 'DELETE'
        });
        if (response.status === 403) {
            alert('Admin actions are only available from the tailnet.');
        } else if (!response.ok && response.status !== 404) {
            alert('Could not remove the entry.');
        }
    } catch (error) {
        alert('Could not remove the entry.');
    }
    loadResults();
}

// How long ago, by calendar day only: the list is edited by hand, so the hour isn't reliable.
function getTimeAgo(date) {
    const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);
    if (days <= 0) return 'Today';
    if (days === 1) return 'Yesterday';
    if (days < 7) return `${days} days ago`;
    const intervals = [['year', 365], ['month', 30], ['week', 7]];
    for (const [unit, size] of intervals) {
        const n = Math.floor(days / size);
        if (n >= 1) return `${n} ${unit}${n > 1 ? 's' : ''} ago`;
    }
    return `${days} days ago`;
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
document.getElementById('viewUpcoming').addEventListener('click', () => {
    state.view = 'upcoming';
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

// Admin button (footer, tailnet only): toggles admin mode on/off
const adminBtn = document.getElementById('adminBtn');
function updateAdminButton() {
    adminBtn.textContent = adminMode ? '\ud83d\udd13 Admin: on' : '\ud83d\udd12 Admin: off';
    adminBtn.classList.toggle('active', adminMode);
    adminBtn.setAttribute('aria-pressed', String(adminMode));
}
adminBtn.addEventListener('click', () => {
    adminMode = !adminMode;
    try { localStorage.setItem('adminMode', adminMode ? '1' : '0'); } catch (e) { /* ignore */ }
    updateAdminButton();
    loadResults(); // re-render so the remove buttons appear/disappear
});
updateAdminButton();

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
tailnetReady.then(loadResults);
