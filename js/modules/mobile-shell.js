/**
 * 手机端壳层模块
 * 负责底栏四模块（发现 / 我的 / 关于 / 搜索）、发现页顶栏与分类面板、
 * 我的页豆瓣收藏统计与搜索页筛选面板。
 *
 * 设计约束（见 docs/DESIGN_BRIEF.md 与通用设计规范）：
 * - 固定浅色，不引入深色模式。
 * - 详情、预告片、分享复用既有实现（dossier.js / trailer-modal.js / share.js）。
 * - 搜索与评分筛选复用 filters.js，确保与桌面端严格同口径。
 */

import { CATEGORY_CONFIG, DOUBAN_STATUS_LABELS } from './config.js?v=20261223a';
import { extractDoubanSubjectId } from './catalog-normalizer.js?v=20261223a';
import { getModalHistory } from './modal-history.js?v=20261223a';
import { getDoubanStatuses } from './douban-sync.js?v=20261223a';
import { applyPosterWithFallback } from './poster-url.js?v=20261223a';
import {
    applyFilters,
    formatRatingLabel,
    getCurrentRatingConfig,
    getGenreDisplayName,
    getVerifiedDoubanRating
} from './filters.js?v=20261223a';
import { focusModal, syncBodyModalState, trapFocus } from './modal-state.js?v=20261223a';
import { getMobileMediaQuery, isMobileViewport } from './viewport.js?v=20261223a';

const VIEWS = ['discover', 'me', 'about', 'search'];
const CATEGORY_ORDER = ['tv_cn', 'tv_kr', 'tv_jp', 'tv_us', 'movie_cn', 'douban_top250', 'tv_cn_variety'];

let hooks = {};
let activeView = 'discover';
let pendingCategorySelection = null;
let filterMenuOpen = false;
let shellReady = false;
let viewSequence = 0;
let viewHistoryId = null;
let filterCategory = null;
let searchSignature = null;

// 搜索页筛选状态：评分直接存放 getCurrentRatingConfig 的 label（或 '不限'）
const searchFilters = {
    genre: '不限',
    rating: '不限',
    year: '不限',
    kind: '不限'
};

// 我的页缓存与并发锁
let meCache = null;
let meLoadPromise = null;
let collectionStatus = null;
let overviewScroll = 0;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function createPosterImg(posterPath) {
    if (!posterPath) {
        return null;
    }
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.alt = '';
    applyPosterWithFallback(img, posterPath, {
        onError: () => img.remove()
    });
    return img;
}

function appendPoster(container, posterPath) {
    const img = createPosterImg(posterPath);
    if (img) {
        container.appendChild(img);
    }
}

function ensureAllCategoriesLoaded() {
    if (meLoadPromise) {
        return meLoadPromise;
    }
    meLoadPromise = Promise.all(CATEGORY_ORDER.map((id) => hooks.ensureCategoryLoaded?.(id)))
        .finally(() => {
            meLoadPromise = null;
        });
    return meLoadPromise;
}

/* =====================================================
   豆瓣状态关联
   ===================================================== */

/**
 * 仅从已核验的豆瓣链接提取 subject ID，避免无豆瓣链接的 TMDB ID 误匹配收藏状态。
 * @param {object} item
 * @returns {string|null}
 */
export function resolveSubjectId(item) { // exported for tests
    if (!item || item.doubanVerified !== true) {
        return null;
    }
    return extractDoubanSubjectId(item.doubanLink || item.douban_link_google);
}

function collectCollectionItems() {
    const statuses = getDoubanStatuses();
    const buckets = { wishlist: [], watching: [], watched: [] };
    if (!statuses || typeof statuses !== 'object') {
        return buckets;
    }

    const allItems = hooks.getAllItems?.() || [];
    const seen = new Set();
    for (const item of allItems) {
        const subjectId = resolveSubjectId(item);
        if (!subjectId) {
            continue;
        }
        const status = statuses[subjectId]?.status;
        if (!status || !buckets[status]) {
            continue;
        }
        if (seen.has(subjectId)) {
            continue;
        }
        seen.add(subjectId);

        const genres = (item.genres || [])
            .map((genre) => getGenreDisplayName(genre))
            .filter(Boolean);

        buckets[status].push({
            title: item.title || '未命名',
            categoryId: item.categoryId || '',
            categoryLabel: CATEGORY_CONFIG[item.categoryId]?.label
                || (item.kind === 'movie' ? '电影' : ''),
            kind: item.kind || 'tv',
            posterPath: item.posterPath || '',
            rating: getVerifiedDoubanRating(item),
            date: item.date || '',
            markedAt: statuses[subjectId]?.updatedAt || '',
            genres: genres.slice(0, 3),
            primaryGenre: genres[0] || '未分类',
            subjectId,
            sourceItem: item
        });
    }

    buckets.watched.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    return buckets;
}

/* =====================================================
   发现页：顶栏与分类面板
   ===================================================== */

function renderCategoryPanel() {
    const host = $('#mobile-cat-list');
    if (!host) {
        return;
    }
    const focused = host.contains(document.activeElement) ? document.activeElement.dataset.category : null;
    const current = hooks.getCategoryId?.() || 'tv_cn';

    host.replaceChildren();
    for (const id of CATEGORY_ORDER) {
        const config = CATEGORY_CONFIG[id];
        if (!config) {
            continue;
        }
        const state = hooks.getCategoryState?.(id);
        const count = state?.completeLoaded ? state.items.length : '—';

        const button = document.createElement('button');
        button.className = 'mobile-cat-item';
        button.type = 'button';
        button.dataset.category = id;
        button.setAttribute('aria-pressed', String(id === current));

        const nameSpan = document.createElement('span');
        nameSpan.className = 'mobile-cat-name';
        nameSpan.textContent = config.label;

        const countSpan = document.createElement('span');
        countSpan.className = 'mobile-cat-count';
        countSpan.setAttribute('aria-label', count === '—' ? '总数未知' : `${count} 部`);
        countSpan.textContent = String(count);

        button.append(nameSpan, countSpan);
        host.appendChild(button);
    }

    if (focused && typeof CSS?.escape === 'function') {
        host.querySelector(`[data-category="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    }
}

function showCategoryMenu() {
    const menu = $('#mobile-cat-menu');
    if (!menu || menu.open || activeView !== 'discover' || !isMobileViewport()) {
        return;
    }
    renderCategoryPanel();
    menu.showModal();
    $('#mobile-cat-toggle')?.setAttribute('aria-expanded', 'true');
}

function finishCategoryMenu() {
    const menu = $('#mobile-cat-menu');
    if (menu?.open) {
        menu.close();
        if (activeView === 'discover') {
            $('#mobile-cat-toggle')?.focus({ preventScroll: true });
        }
    }
    $('#mobile-cat-toggle')?.setAttribute('aria-expanded', 'false');
    const selection = pendingCategorySelection;
    pendingCategorySelection = null;
    if (selection && selection !== hooks.getCategoryId?.()) {
        hooks.onCategorySelect?.(selection);
    }
}

function closeCategoryMenu({ syncHistory = true } = {}) {
    const menu = $('#mobile-cat-menu');
    if (!menu?.open) {
        return;
    }
    if (syncHistory && getModalHistory().close('category-menu')) {
        return;
    }
    finishCategoryMenu();
}

function updateDiscoverHeader() {
    const categoryId = hooks.getCategoryId?.() || 'tv_cn';
    const label = CATEGORY_CONFIG[categoryId]?.label || '片单';
    const title = $('#mobile-view-title');
    if (title) {
        title.textContent = label;
    }
    const searchInput = $('#mobile-search-input');
    if (searchInput) {
        searchInput.setAttribute('aria-label', `搜索${label}片单`);
        searchInput.placeholder = `搜索${label}片名、别名或关键词`;
    }
    $('#mobile-view-discover')?.setAttribute('aria-label', `${label}片单`);
}

/* =====================================================
   我的页
   ===================================================== */

function createTicketElement(item) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mobile-ticket';
    button.dataset.collectionSubject = item.subjectId;
    button.setAttribute('aria-label', `查看${item.title}详情`);

    const posterWrap = document.createElement('span');
    posterWrap.className = 'mobile-ticket-poster';
    appendPoster(posterWrap, item.posterPath);

    const body = document.createElement('span');
    body.className = 'mobile-ticket-body';

    const title = document.createElement('span');
    title.className = 'mobile-ticket-title';
    title.textContent = item.title;

    const genreMeta = document.createElement('span');
    genreMeta.className = 'mobile-ticket-meta';
    genreMeta.textContent = item.genres.join('、') || item.categoryLabel;

    const dateMeta = document.createElement('span');
    dateMeta.className = 'mobile-ticket-meta';
    dateMeta.textContent = item.date ? `${item.date} 上映` : '上映日期待定';

    const score = document.createElement('span');
    score.className = 'mobile-ticket-score';
    score.textContent = item.rating !== null ? `豆瓣 ★ ${item.rating.toFixed(1)}` : '暂无评分';

    body.append(title, genreMeta, dateMeta, score);

    const stub = document.createElement('span');
    stub.className = 'mobile-ticket-stub';
    stub.setAttribute('aria-hidden', 'true');
    const barcode = document.createElement('span');
    barcode.className = 'mobile-ticket-barcode';
    stub.appendChild(barcode);

    button.append(posterWrap, body, stub);
    return button;
}

function createStatElement(value, status, items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mobile-stat';
    button.dataset.collectionStatus = status;
    button.setAttribute('aria-label', `${DOUBAN_STATUS_LABELS[status]}，${value}部`);

    const valueEl = document.createElement('span');
    valueEl.className = 'mobile-stat-value';
    valueEl.textContent = String(value);

    const labelEl = document.createElement('span');
    labelEl.className = 'mobile-stat-label';
    labelEl.textContent = `${DOUBAN_STATUS_LABELS[status]} `;
    const arrow = document.createElement('span');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '→';
    labelEl.appendChild(arrow);

    const mini = document.createElement('span');
    mini.className = 'mobile-stat-mini';
    mini.setAttribute('aria-hidden', 'true');
    items.slice(0, 3).forEach((entry) => appendPoster(mini, entry.posterPath));

    button.append(valueEl, labelEl, mini);
    return button;
}

function renderCollection() {
    const status = collectionStatus;
    const meBody = $('#mobile-me-body');
    const screen = $('#mobile-collection-screen');
    const meTitle = $('#mobile-me-title');
    const meScroll = $('#mobile-me-scroll');
    const countEl = $('#mobile-collection-count');
    const listEl = $('#mobile-collection-list');

    if (meBody) meBody.hidden = Boolean(status);
    if (screen) screen.hidden = !status;
    if (meTitle) meTitle.textContent = status ? DOUBAN_STATUS_LABELS[status] : '我的';
    if (meScroll) meScroll.setAttribute('aria-label', status ? `${DOUBAN_STATUS_LABELS[status]}列表` : '我的统计');
    if (!status || !listEl) {
        return;
    }

    const items = meCache?.[status] || [];
    if (countEl) {
        countEl.textContent = `${items.length} 部`;
    }

    listEl.replaceChildren();
    if (!items.length) {
        const empty = document.createElement('p');
        empty.className = 'mobile-empty';
        empty.textContent = `还没有标记「${DOUBAN_STATUS_LABELS[status]}」的作品`;
        listEl.appendChild(empty);
        return;
    }

    for (const item of items) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mobile-result-row';
        row.dataset.collectionSubject = item.subjectId;
        row.setAttribute('aria-label', `查看${item.title}详情`);

        const poster = document.createElement('span');
        poster.className = 'mobile-result-poster';
        appendPoster(poster, item.posterPath);

        const body = document.createElement('span');
        body.className = 'mobile-result-body';

        const title = document.createElement('span');
        title.className = 'mobile-collection-title';
        title.textContent = item.title;

        const meta = document.createElement('span');
        meta.className = 'mobile-result-meta';
        meta.textContent = [item.date, ...item.genres].filter(Boolean).join(' · ');

        const score = document.createElement('span');
        score.className = 'mobile-result-score';
        score.textContent = item.rating !== null ? `豆瓣 ${item.rating.toFixed(1)}` : '暂无评分';

        body.append(title, meta, score);
        row.append(poster, body);
        listEl.appendChild(row);
    }
}

function showCollection(status) {
    collectionStatus = status;
    renderCollection();
    $('#mobile-me-scroll')?.scrollTo({ top: 0 });
    $('#mobile-me-title')?.focus({ preventScroll: true });
}

function restoreOverview() {
    const previous = collectionStatus;
    collectionStatus = null;
    renderCollection();
    $('#mobile-me-scroll')?.scrollTo({ top: overviewScroll });
    if (previous) {
        $(`#mobile-me-body [data-collection-status="${CSS.escape(previous)}"]`)?.focus({ preventScroll: true });
    }
}

function renderYearChart(host, watched) {
    if (!host) {
        return;
    }
    host.replaceChildren();
    const buckets = new Map();
    for (const item of watched) {
        const marked = String(item.markedAt || '').slice(0, 4);
        const fallback = String(item.date || '').slice(0, 4);
        const year = /^\d{4}$/.test(marked) ? marked : fallback;
        if (!/^\d{4}$/.test(year)) {
            continue;
        }
        buckets.set(year, (buckets.get(year) || 0) + 1);
    }
    const rows = [...buckets.entries()]
        .filter(([, count]) => count >= 2)
        .sort((a, b) => b[0].localeCompare(a[0]));
    if (!rows.length) {
        const empty = document.createElement('p');
        empty.className = 'mobile-empty';
        empty.textContent = '暂无时间数据';
        host.appendChild(empty);
        return;
    }

    const max = Math.max(...rows.map((row) => row[1]));
    for (const [year, count] of rows) {
        const col = document.createElement('div');
        col.className = 'mobile-year-col';

        const countEl = document.createElement('span');
        countEl.className = 'mobile-year-count';
        countEl.textContent = String(count);

        const bar = document.createElement('span');
        bar.className = 'mobile-year-bar';
        bar.style.height = `${Math.max(6, Math.round((count / max) * 56))}px`;

        const label = document.createElement('span');
        label.className = 'mobile-year-label';
        label.textContent = year;

        col.append(countEl, bar, label);
        host.appendChild(col);
    }
}

function renderGenreChart(host, watched) {
    if (!host) {
        return;
    }
    host.replaceChildren();
    const counts = new Map();
    for (const item of watched) {
        const genre = item.primaryGenre || '未分类';
        counts.set(genre, (counts.get(genre) || 0) + 1);
    }
    const dist = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (!dist.length) {
        const empty = document.createElement('p');
        empty.className = 'mobile-empty';
        empty.textContent = '暂无类型数据';
        host.appendChild(empty);
        return;
    }

    const total = watched.length || 1;
    const top = dist.slice(0, 5);
    const ramp = ['#141513', '#50524F', '#C62D33', '#E5484D', '#DEDFDC'];

    const barWrap = document.createElement('div');
    barWrap.className = 'mobile-genre-bar';
    barWrap.setAttribute('role', 'img');
    barWrap.setAttribute('aria-label', '看过作品类型占比');
    top.forEach(([, count], index) => {
        const seg = document.createElement('i');
        seg.style.width = `${(count / total) * 100}%`;
        seg.style.background = ramp[index];
        barWrap.appendChild(seg);
    });

    const legend = document.createElement('div');
    legend.className = 'mobile-legend';
    dist.slice(0, 8).forEach(([genre, count], index) => {
        const row = document.createElement('div');
        row.className = 'mobile-legend-row';

        const swatch = document.createElement('span');
        swatch.className = 'mobile-legend-swatch';
        swatch.style.background = index < 5 ? ramp[index] : '#141513';

        const name = document.createElement('span');
        name.className = 'mobile-legend-name';
        name.textContent = genre;

        const track = document.createElement('span');
        track.className = 'mobile-legend-bar';
        const fill = document.createElement('i');
        fill.style.width = `${(count / top[0][1]) * 100}%`;
        track.appendChild(fill);

        const pct = document.createElement('span');
        pct.className = 'mobile-legend-pct';
        pct.textContent = `${Math.round((count / total) * 100)}%`;

        row.append(swatch, name, track, pct);
        legend.appendChild(row);
    });

    host.append(barWrap, legend);
}

function renderMe() {
    const body = $('#mobile-me-body');
    const loading = $('#mobile-me-loading');
    if (!body || !loading) {
        return;
    }

    const buckets = collectCollectionItems();
    meCache = buckets;
    const { wishlist, watching, watched } = buckets;

    loading.hidden = true;
    body.hidden = Boolean(collectionStatus);

    const ticketsHost = $('#mobile-wish-tickets');
    if (ticketsHost) {
        ticketsHost.replaceChildren();
        if (!wishlist.length) {
            ticketsHost.className = 'mobile-tickets';
            const empty = document.createElement('p');
            empty.className = 'mobile-empty';
            empty.textContent = '还没有标记「想看」的作品';
            ticketsHost.appendChild(empty);
        } else {
            ticketsHost.className = wishlist.length > 1 ? 'mobile-tickets is-stacked' : 'mobile-tickets';
            ticketsHost.appendChild(createTicketElement(wishlist[0]));
        }
    }

    const wishCount = $('#mobile-wish-count');
    if (wishCount) wishCount.textContent = String(wishlist.length);

    const statsHost = $('#mobile-me-stats');
    if (statsHost) {
        statsHost.replaceChildren(
            createStatElement(watching.length, 'watching', watching),
            createStatElement(watched.length, 'watched', watched)
        );
    }

    const yearTotal = $('#mobile-year-total');
    if (yearTotal) yearTotal.textContent = `${watched.length} 部`;
    renderYearChart($('#mobile-year-chart'), watched);

    const genreTotal = $('#mobile-genre-total');
    if (genreTotal) genreTotal.textContent = `${watched.length} 部`;
    renderGenreChart($('#mobile-genre-chart'), watched);

    renderCollection();
}

/* =====================================================
   搜索页筛选（复用 filters.js 同口径）
   ===================================================== */

function currentCategoryItems() {
    const categoryId = hooks.getCategoryId?.() || 'tv_cn';
    const state = hooks.getCategoryState?.(categoryId);
    if (!state) {
        return [];
    }
    return state.completeLoaded ? state.items : (state.latestLoaded ? state.items : []);
}

function buildFilterOptions() {
    const categoryId = hooks.getCategoryId?.() || 'tv_cn';
    const items = currentCategoryItems();
    const ratingConfig = getCurrentRatingConfig(categoryId);
    const ratingEntries = ratingConfig.thresholds
        .filter((entry) => entry.value > 0)
        .map((entry) => ({
            value: entry.label,
            label: formatRatingLabel(entry, ratingConfig)
        }));

    const genres = new Set();
    const years = new Set();
    for (const item of items) {
        for (const genre of item.genres || []) {
            genres.add(getGenreDisplayName(genre));
        }
        const year = String(item.date || '').slice(0, 4);
        if (/^\d{4}$/.test(year)) {
            years.add(year);
        }
    }

    return {
        genre: ['不限', ...[...genres].sort((a, b) => a.localeCompare(b, 'zh-CN'))].map((value) => ({ value, label: value })),
        rating: [{ value: '不限', label: '不限' }, ...ratingEntries],
        year: ['不限', ...[...years].sort((a, b) => b.localeCompare(a))].map((value) => ({ value, label: value })),
        kind: ['不限', ...new Set(items.map((item) => (item.kind === 'tv' ? '剧集' : '电影')))].map((value) => ({ value, label: value }))
    };
}

function getFilterDisplayLabel(key, value, options) {
    const matched = options[key]?.find((entry) => entry.value === value);
    return matched ? matched.label : value;
}

function createChevronSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.4');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'm6 9 6 6 6-6');
    svg.appendChild(path);
    return svg;
}

function renderFilterChips() {
    const category = hooks.getCategoryId?.();
    if (filterCategory !== category) {
        for (const key of Object.keys(searchFilters)) {
            searchFilters[key] = '不限';
        }
        filterCategory = category;
    }
    const host = $('#mobile-filter-chips');
    if (!host) {
        return;
    }

    const labels = { genre: '类型', rating: '评分', year: '年份', kind: '形式' };
    const options = buildFilterOptions();
    host.replaceChildren();

    Object.keys(labels)
        .filter((key) => options[key].length > 2 || key === 'rating')
        .forEach((key) => {
            const chip = document.createElement('button');
            chip.className = 'mobile-filter-chip';
            chip.type = 'button';
            chip.dataset.filter = key;
            chip.setAttribute('aria-haspopup', 'dialog');
            chip.setAttribute('aria-expanded', 'false');
            chip.dataset.active = String(searchFilters[key] !== '不限');

            const labelEl = document.createElement('span');
            labelEl.className = 'mobile-filter-chip-label';
            labelEl.textContent = `${labels[key]}:`;

            const valueEl = document.createElement('span');
            valueEl.className = 'mobile-filter-chip-value';
            valueEl.textContent = getFilterDisplayLabel(key, searchFilters[key], options);

            chip.append(labelEl, valueEl, createChevronSvg());
            host.appendChild(chip);
        });
}

function setFilterMenu(open) {
    const sheet = $('#mobile-filter-menu');
    const panel = $('#mobile-filter-panel');
    if (!sheet || !panel) {
        return;
    }

    const canOpen = Boolean(open && isMobileViewport() && activeView === 'search');
    filterMenuOpen = canOpen;
    sheet.classList.toggle('active', canOpen);
    sheet.setAttribute('aria-hidden', String(!canOpen));
    if (canOpen) {
        sheet.removeAttribute('inert');
    } else {
        sheet.setAttribute('inert', '');
    }

    $$('#mobile-filter-chips .mobile-filter-chip').forEach((chip) => {
        chip.setAttribute('aria-expanded', String(canOpen && chip.dataset.filter === sheet.dataset.filter));
    });

    if (canOpen) {
        renderFilterOptions();
    }
    panel.hidden = !canOpen;
    syncBodyModalState();
    if (canOpen) {
        panel.getBoundingClientRect();
        focusModal(panel, '#mobile-filter-close');
    }
}

function renderFilterOptions() {
    const sheet = $('#mobile-filter-menu');
    const host = $('#mobile-filter-options');
    const titleEl = $('#mobile-filter-menu-title');
    if (!sheet || !host) {
        return;
    }
    const key = sheet.dataset.filter;
    const options = buildFilterOptions()[key] || [{ value: '不限', label: '不限' }];
    const labels = { genre: '类型', rating: '评分', year: '年份', kind: '形式' };
    if (titleEl) {
        titleEl.textContent = labels[key] || '筛选';
    }
    host.replaceChildren();
    for (const entry of options) {
        const option = document.createElement('button');
        option.className = 'mobile-filter-option';
        option.type = 'button';
        option.dataset.value = entry.value;
        option.setAttribute('aria-pressed', String(searchFilters[key] === entry.value));
        option.textContent = entry.label;
        host.appendChild(option);
    }
}

function closeFilterMenu({ restoreFocus = false, fromHistory = false, syncHistory = true } = {}) {
    if (!filterMenuOpen) {
        return;
    }
    if (!fromHistory && syncHistory && getModalHistory().close('search-filter')) {
        return;
    }
    setFilterMenu(false);
    if (restoreFocus) {
        const activeFilter = $('#mobile-filter-menu')?.dataset.filter;
        if (activeFilter) {
            $(`#mobile-filter-chips [data-filter="${CSS.escape(activeFilter)}"]`)?.focus({ preventScroll: true });
        }
    }
}

function applySearchFilters() {
    const categoryId = hooks.getCategoryId?.() || 'tv_cn';
    const items = currentCategoryItems();
    const keyword = String($('#mobile-search-input')?.value || '').trim();
    const kindMap = { '剧集': 'tv', '电影': 'movie' };

    return applyFilters(
        items,
        {
            searchQuery: keyword,
            specialFilterMode: null,
            selectedRating: searchFilters.rating === '不限' ? '全部' : searchFilters.rating,
            selectedGenres: searchFilters.genre === '不限' ? [] : [searchFilters.genre],
            selectedYear: searchFilters.year === '不限' ? '' : searchFilters.year,
            selectedKind: kindMap[searchFilters.kind] || ''
        },
        categoryId
    ).filteredPastAndPresentItems;
}

function renderSearchResults() {
    const host = $('#mobile-search-results');
    const countLabel = $('#mobile-search-count');
    if (!host) {
        return;
    }

    const signature = JSON.stringify([hooks.getCategoryId?.(), $('#mobile-search-input')?.value, searchFilters]);
    if (signature !== searchSignature) {
        $('#mobile-search-scroll')?.scrollTo({ top: 0, behavior: 'instant' });
    }
    searchSignature = signature;

    const results = applySearchFilters();
    const hasFilter = Object.values(searchFilters).some((value) => value !== '不限');
    const keyword = String($('#mobile-search-input')?.value || '').trim();

    if (countLabel) {
        countLabel.textContent = `${results.length} 条`;
    }

    host.replaceChildren();
    if (!results.length) {
        const empty = document.createElement('div');
        empty.className = 'mobile-empty';
        const message = document.createElement('p');
        message.textContent = keyword || hasFilter ? '没有找到符合条件的作品。' : '这个分类暂时没有作品。';
        empty.appendChild(message);
        if (keyword || hasFilter) {
            const resetBtn = document.createElement('button');
            resetBtn.type = 'button';
            resetBtn.className = 'mobile-empty-reset';
            resetBtn.dataset.searchReset = '';
            resetBtn.textContent = '清空搜索与筛选';
            empty.appendChild(resetBtn);
        }
        host.appendChild(empty);
        return;
    }

    for (const item of results) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mobile-result-row';
        row.dataset.itemId = String(item.id);
        row.setAttribute('aria-label', `查看${item.title}详情`);

        const poster = document.createElement('div');
        poster.className = 'mobile-result-poster';
        appendPoster(poster, item.posterPath);

        const body = document.createElement('div');
        body.className = 'mobile-result-body';

        const heading = document.createElement('h3');
        heading.textContent = item.title;
        body.appendChild(heading);

        const genres = (item.genres || []).slice(0, 3).map((genre) => getGenreDisplayName(genre)).join(' ');
        const meta = document.createElement('p');
        meta.className = 'mobile-result-meta';
        meta.textContent = [
            CATEGORY_CONFIG[item.categoryId]?.label || '',
            item.kind === 'tv' ? '剧集' : '电影',
            genres
        ].filter(Boolean).join(' · ');
        body.appendChild(meta);

        const rating = getVerifiedDoubanRating(item);
        if (rating !== null) {
            const score = document.createElement('p');
            score.className = 'mobile-result-score';
            score.textContent = `豆瓣 ${rating.toFixed(1)}`;
            body.appendChild(score);
        }

        if (item.overview) {
            const overview = document.createElement('p');
            overview.className = 'mobile-result-overview';
            overview.textContent = item.overview;
            body.appendChild(overview);
        }

        row.append(poster, body);
        host.appendChild(row);
    }
}

/* =====================================================
   视图切换
   ===================================================== */

function setShellInert(inert) {
    const nav = $('#mobile-bottom-nav');
    if (nav) {
        nav.inert = inert;
    }
}

function switchView(name, { syncHistory = false } = {}) {
    if (!VIEWS.includes(name)) {
        name = 'discover';
    }
    if (name === activeView && shellReady) {
        if (name === 'search') {
            $('#mobile-search-input')?.focus({ preventScroll: true });
        }
        return;
    }
    $('#mobile-search-input')?.blur();
    activeView = name;
    closeCategoryMenu({ syncHistory });
    closeFilterMenu({ syncHistory });

    for (const view of VIEWS) {
        const node = $(`#mobile-view-${view}`);
        if (node) {
            node.hidden = view !== name;
        }
    }
    $$('#mobile-bottom-nav [data-mobile-view]').forEach((button) => {
        if (button.dataset.mobileView === name) {
            button.setAttribute('aria-current', 'page');
        } else {
            button.removeAttribute('aria-current');
        }
    });

    if (name === 'me') {
        renderMe();
        ensureAllCategoriesLoaded()
            .then(() => {
                if (activeView === 'me') {
                    renderMe();
                }
            })
            .catch(() => {});
    }
    if (name === 'search') {
        renderFilterChips();
        renderSearchResults();
        $('#mobile-search-input')?.focus({ preventScroll: true });
    }
    if (name === 'discover') {
        updateDiscoverHeader();
    }

    hooks.onViewChange?.(name);
}

/* =====================================================
   初始化
   ===================================================== */

function bindEvents() {
    $('#mobile-bottom-nav')?.addEventListener('click', (event) => {
        const button = event.target.closest('[data-mobile-view]');
        if (!button) {
            return;
        }
        const name = button.dataset.mobileView;
        if (name === activeView) {
            const host = name === 'discover' ? $('#main-content') : $(`#mobile-view-${name} .mobile-view-scroll`);
            const behavior = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
            host?.scrollTo({ top: 0, behavior });
            return;
        }
        const previous = activeView;
        const previousId = viewHistoryId;
        const id = `view:${++viewSequence}`;
        getModalHistory().open(
            id,
            () => {
                viewHistoryId = previousId;
                switchView(previous, { syncHistory: false });
            },
            () => {
                viewHistoryId = id;
                switchView(name, { syncHistory: false });
            }
        );
        viewHistoryId = id;
        switchView(name, { syncHistory: false });
        window.scrollTo({ top: 0 });
    });

    $$('.mobile-view-back').forEach((button) => button.addEventListener('click', () => {
        if (activeView === 'me' && collectionStatus) {
            if (!getModalHistory().close('collection')) {
                restoreOverview();
            }
            return;
        }
        if (!viewHistoryId || !getModalHistory().close(viewHistoryId)) {
            switchView('discover', { syncHistory: false });
        }
    }));

    $('#mobile-view-me')?.addEventListener('click', (event) => {
        const statusButton = event.target.closest('[data-collection-status]');
        if (statusButton) {
            const status = statusButton.dataset.collectionStatus;
            overviewScroll = $('#mobile-me-scroll')?.scrollTop || 0;
            getModalHistory().open('collection', restoreOverview, () => showCollection(status));
            showCollection(status);
            return;
        }
        const itemButton = event.target.closest('[data-collection-subject]');
        if (!itemButton) {
            return;
        }
        const item = Object.values(meCache || {}).flat().find((entry) => entry.subjectId === itemButton.dataset.collectionSubject);
        if (item) {
            hooks.onCollectionItemOpen?.(item.sourceItem);
        }
    });

    $('#mobile-search-results')?.addEventListener('click', (event) => {
        if (event.target.closest('[data-search-reset]')) {
            const input = $('#mobile-search-input');
            if (input) {
                input.value = '';
            }
            for (const key of Object.keys(searchFilters)) {
                searchFilters[key] = '不限';
            }
            renderFilterChips();
            renderSearchResults();
            input?.focus({ preventScroll: true });
            return;
        }
        const row = event.target.closest('[data-item-id]');
        if (row) {
            hooks.onItemOpen?.(row.dataset.itemId);
        }
    });

    const categoryMenu = $('#mobile-cat-menu');
    $('#mobile-cat-toggle')?.addEventListener('click', () => {
        getModalHistory().open('category-menu', finishCategoryMenu, () => {
            if (!isMobileViewport() || activeView !== 'discover') {
                getModalHistory().invalidate('category-menu');
                finishCategoryMenu();
                syncBodyModalState();
                return;
            }
            showCategoryMenu();
        });
        showCategoryMenu();
    });
    $('#mobile-cat-close')?.addEventListener('click', () => closeCategoryMenu());
    categoryMenu?.addEventListener('cancel', (event) => {
        event.preventDefault();
        closeCategoryMenu();
    });
    categoryMenu?.addEventListener('click', (event) => {
        if (event.target === categoryMenu) {
            closeCategoryMenu();
        }
    });
    categoryMenu?.addEventListener('keydown', (event) => trapFocus(event, categoryMenu));
    $('#mobile-cat-list')?.addEventListener('click', (event) => {
        const button = event.target.closest('[data-category]');
        if (!button) {
            return;
        }
        pendingCategorySelection = button.dataset.category;
        closeCategoryMenu();
    });

    $('#mobile-filter-chips')?.addEventListener('click', (event) => {
        const chip = event.target.closest('[data-filter]');
        if (!chip) {
            return;
        }
        const menu = $('#mobile-filter-menu');
        const key = chip.dataset.filter;
        if (filterMenuOpen && menu?.dataset.filter === key) {
            closeFilterMenu({ restoreFocus: true });
            return;
        }
        if (menu) {
            menu.dataset.filter = key;
        }
        getModalHistory().open(
            'search-filter',
            () => closeFilterMenu({ restoreFocus: true, fromHistory: true }),
            () => {
                if (!isMobileViewport() || activeView !== 'search') {
                    getModalHistory().invalidate('search-filter');
                    setFilterMenu(false);
                    syncBodyModalState();
                    return;
                }
                setFilterMenu(true);
            }
        );
        setFilterMenu(true);
    });

    $('#mobile-filter-options')?.addEventListener('click', (event) => {
        const option = event.target.closest('[data-value]');
        const menu = $('#mobile-filter-menu');
        if (!option || !menu) {
            return;
        }
        searchFilters[menu.dataset.filter] = option.dataset.value;
        renderFilterChips();
        closeFilterMenu({ restoreFocus: true });
        renderSearchResults();
    });

    $('#mobile-filter-reset')?.addEventListener('click', () => {
        for (const key of Object.keys(searchFilters)) {
            searchFilters[key] = '不限';
        }
        renderFilterChips();
        renderSearchResults();
        closeFilterMenu({ restoreFocus: true });
    });

    $('#mobile-filter-close')?.addEventListener('click', () => closeFilterMenu({ restoreFocus: true }));

    let searchTimer = 0;
    let composing = false;
    const searchInput = $('#mobile-search-input');
    searchInput?.addEventListener('compositionstart', () => {
        composing = true;
        clearTimeout(searchTimer);
    });
    searchInput?.addEventListener('compositionend', () => {
        composing = false;
        renderSearchResults();
    });
    searchInput?.addEventListener('input', () => {
        clearTimeout(searchTimer);
        if (composing) {
            return;
        }
        searchTimer = window.setTimeout(renderSearchResults, 160);
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && filterMenuOpen) {
            closeFilterMenu({ restoreFocus: true });
        }
    });

    $('#mobile-filter-menu')?.addEventListener('click', (event) => {
        if (event.target.id === 'mobile-filter-menu') {
            closeFilterMenu({ restoreFocus: true });
        }
    });
    $('#mobile-filter-panel')?.addEventListener('keydown', (event) => trapFocus(event, $('#mobile-filter-panel')));

    const media = getMobileMediaQuery();
    if (media) {
        media.addEventListener('change', () => {
            if (!media.matches) {
                getModalHistory().invalidate('category-menu');
                getModalHistory().invalidate('search-filter');
                closeCategoryMenu({ syncHistory: false });
                setFilterMenu(false);
                syncBodyModalState();
            }
        });
    }
}

/**
 * 初始化手机端壳层。
 * @param {object} [options]
 */
export function initMobileShell(options = {}) {
    hooks = options;
    if (!$('#mobile-bottom-nav')) {
        return;
    }

    bindEvents();
    shellReady = true;
    switchView('discover');
    updateDiscoverHeader();
    setShellInert(false);
}

/**
 * 在分类切换或数据更新后刷新壳层当前视图。
 */
export function syncMobileShell() {
    if (!shellReady) {
        return;
    }
    updateDiscoverHeader();
    if ($('#mobile-cat-menu')?.open) {
        renderCategoryPanel();
    }
    if (activeView === 'search') {
        renderFilterChips();
        renderSearchResults();
    }
    if (activeView === 'me') {
        meCache = null;
        renderMe();
    }
}

/**
 * 清空「我的」页聚合缓存（豆瓣收藏水合完成后调用）。
 */
export function resetMobileMeCache() {
    meCache = null;
}
