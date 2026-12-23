import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    applyFilters,
    formatRatingLabel,
    getCurrentRatingConfig,
    getVerifiedDoubanRating
} from '../js/modules/filters.js';
import {
    extractDoubanSubjectId,
    isSafeTrailerEmbedUrl,
    isSafeTrailerPageUrl,
    normalizeBoxOffice,
    normalizePayload,
    normalizeTrailerEmbedUrl,
    normalizeTrailerList,
    normalizeTvHeat
} from '../js/modules/catalog-normalizer.js';
import { attachDoubanStatus, getDoubanStatuses } from '../js/modules/douban-sync.js';
import { initMobileShell, resolveSubjectId } from '../js/modules/mobile-shell.js';
import { syncBodyModalState } from '../js/modules/modal-state.js';
import { resolvePosterThumbnail, resolvePosterUrl } from '../js/modules/poster-url.js';
import { loadCategoryData } from '../js/modules/data-loader.js';
import { createModalHistory } from '../js/modules/modal-history.js';
import { createSharePreviewController, drawRealtimeMetrics, getShareRealtimeMetrics } from '../share.js';
import { checkAssetQueryVersions, stripJavaScriptComments } from '../scripts/check-syntax.mjs';

function createMinimalElement(tagName, id = '') {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    const el = {
        tagName: String(tagName).toUpperCase(),
        id,
        dataset: {},
        style: {
            setProperty(k, v) { this[k] = v; },
            removeProperty(k) { delete this[k]; }
        },
        hidden: false,
        inert: false,
        open: false,
        value: '',
        textContent: '',
        parentElement: null,
        children,
        classList: {
            add: (...names) => names.forEach((n) => classes.add(n)),
            remove: (...names) => names.forEach((n) => classes.delete(n)),
            toggle: (n, force) => {
                const next = force === undefined ? !classes.has(n) : Boolean(force);
                if (next) classes.add(n); else classes.delete(n);
                return next;
            },
            contains: (n) => classes.has(n)
        },
        setAttribute(k, v) {
            attrs.set(k, String(v));
            if (k === 'id') el.id = String(v);
            if (k === 'inert') el.inert = true;
            if (k === 'class') {
                classes.clear();
                String(v).split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
            }
        },
        getAttribute(k) { return attrs.get(k) ?? null; },
        removeAttribute(k) {
            attrs.delete(k);
            if (k === 'inert') el.inert = false;
            if (k === 'src') el.src = '';
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = listeners.get(type);
            if (!list) return;
            const idx = list.indexOf(fn);
            if (idx !== -1) list.splice(idx, 1);
        },
        dispatchEvent(event) {
            const evt = { target: el, preventDefault() {}, stopPropagation() {}, ...event };
            for (const fn of [...(listeners.get(evt.type) || [])]) fn(evt);
        },
        append(...nodes) {
            for (const node of nodes) {
                node.parentElement = el;
                children.push(node);
            }
        },
        appendChild(node) { el.append(node); return node; },
        replaceChildren(...nodes) { children.length = 0; el.append(...nodes); },
        remove() {
            if (el.parentElement) {
                const idx = el.parentElement.children.indexOf(el);
                if (idx !== -1) el.parentElement.children.splice(idx, 1);
                el.parentElement = null;
            }
        },
        closest(selector) {
            let cur = el;
            while (cur) {
                if (selector.startsWith('[') && selector.endsWith(']')) {
                    const attr = selector.slice(1, -1);
                    if (cur.dataset && attr.startsWith('data-')) {
                        const key = attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
                        if (key in cur.dataset) return cur;
                    }
                }
                if (selector.startsWith('.') && cur.classList.contains(selector.slice(1))) return cur;
                cur = cur.parentElement;
            }
            return null;
        },
        querySelector(selector) {
            for (const child of children) {
                if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) return child;
                if (selector.startsWith('#') && child.id === selector.slice(1)) return child;
                const nested = child.querySelector?.(selector);
                if (nested) return nested;
            }
            return null;
        },
        querySelectorAll(selector) {
            const found = [];
            for (const child of children) {
                if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) found.push(child);
                if (selector.startsWith('[') && child.dataset) {
                    const attr = selector.slice(1, -1);
                    if (attr.startsWith('data-')) {
                        const key = attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
                        if (key in child.dataset) found.push(child);
                    }
                }
                found.push(...(child.querySelectorAll?.(selector) || []));
            }
            return found;
        },
        focus() {
            if (globalThis.document) globalThis.document.activeElement = el;
        },
        blur() {},
        scrollTo() {},
        getBoundingClientRect() { return { width: 390, height: 600, top: 0, left: 0 }; },
        getClientRects() { return [{}]; },
        showModal() { el.open = true; },
        close() { el.open = false; }
    };
    return el;
}

function createMockHistoryHost() {
    const listeners = new Map();
    const states = [null];
    let index = 0;
    let pending = false;
    return {
        location: { hash: '#movie_cn', href: 'http://localhost/#movie_cn' },
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(listener);
        },
        history: {
            get state() { return states[index]; },
            pushState(state) { states.splice(++index, states.length, state); },
            back() { pending = true; },
            forward() {
                if (index + 1 >= states.length) return;
                index += 1;
                for (const fn of listeners.get('popstate') || []) fn();
            }
        },
        flushBack() {
            if (!pending) return;
            pending = false;
            index = Math.max(0, index - 1);
            for (const fn of listeners.get('popstate') || []) fn();
        }
    };
}

test('getVerifiedDoubanRating rejects unverified and invalid ratings', () => {
    assert.equal(getVerifiedDoubanRating({ doubanVerified: true, doubanRating: '8.4' }), 8.4);
    assert.equal(getVerifiedDoubanRating({ doubanVerified: false, doubanRating: '9.1' }), null);
    assert.equal(getVerifiedDoubanRating({ doubanVerified: true, doubanRating: '0' }), null);
    assert.equal(getVerifiedDoubanRating({ doubanVerified: true, doubanRating: null }), null);
});

test('applyFilters enforces verified rating, >= boundary, aka, year and kind', () => {
    const items = [
        {
            id: '1',
            kind: 'movie',
            title: '甲片',
            subtitle: '',
            aka: ['Alpha Film'],
            overview: '',
            date: '2026-06-01',
            genres: ['剧情'],
            doubanVerified: true,
            doubanRating: '8.0'
        },
        {
            id: '2',
            kind: 'movie',
            title: '乙片',
            subtitle: '',
            aka: [],
            overview: '',
            date: '2025-06-01',
            genres: ['喜剧'],
            doubanVerified: false,
            doubanRating: '9.5'
        },
        {
            id: '3',
            kind: 'tv',
            title: '丙剧',
            subtitle: '',
            aka: [],
            overview: '',
            date: '2026-07-01',
            genres: ['悬疑'],
            doubanVerified: true,
            doubanRating: '8.5'
        }
    ];

    const byRating = applyFilters(items, { selectedRating: '> 8 分' }, 'movie_cn').filteredPastAndPresentItems;
    assert.deepEqual(byRating.map((entry) => entry.id), ['3', '1']);

    const byAka = applyFilters(items, { searchQuery: 'alpha film' }, 'movie_cn').filteredPastAndPresentItems;
    assert.deepEqual(byAka.map((entry) => entry.id), ['1']);

    const byYearAndKind = applyFilters(items, { selectedYear: '2026', selectedKind: 'tv' }, 'tv_cn').filteredPastAndPresentItems;
    assert.deepEqual(byYearAndKind.map((entry) => entry.id), ['3']);
});

test('formatRatingLabel produces unified display labels matching desktop and mobile', () => {
    const config = getCurrentRatingConfig('tv_cn');
    assert.equal(formatRatingLabel({ label: '> 8 分', value: 8 }, config), '8 分以上');
    assert.equal(formatRatingLabel({ label: '全部', value: 0 }, config), '全部');
    assert.equal(
        formatRatingLabel({ label: '近 2 年高分', value: 'recent_high_score' }, { special: { minRating: 0 } }),
        '近 2 年作品'
    );
});

test('strict Douban host and same-source merge reject spoofed links and cross-record rating mixing', () => {
    assert.equal(extractDoubanSubjectId('https://movie.douban.com/subject/35736156/'), '35736156');
    assert.equal(extractDoubanSubjectId('https://m.douban.com/movie/subject/35736156/'), '35736156');
    assert.equal(extractDoubanSubjectId('https://evil.example/subject/321/'), null);
    assert.equal(extractDoubanSubjectId('https://m.douban.com/subject/321/'), null);
    assert.equal(extractDoubanSubjectId('http://movie.douban.com/subject/321/'), null);

    // resolveSubjectId rejects unverified, foreign host, and prefilled ID without valid verified link
    assert.equal(resolveSubjectId({ id: '999999-1-2026-01-01', doubanVerified: false, doubanLink: 'https://movie.douban.com/subject/35736156/' }), null);
    assert.equal(resolveSubjectId({ id: '999999-1-2026-01-01', doubanVerified: true, doubanLink: 'https://evil.example/subject/321/' }), null);
    assert.equal(resolveSubjectId({ id: '999999-1-2026-01-01', doubanVerified: true, doubanSubjectId: '321', doubanLink: '' }), null);
    assert.equal(resolveSubjectId({ id: '999999-1-2026-01-01', doubanVerified: true, doubanLink: 'https://movie.douban.com/subject/35736156/' }), '35736156');

    // douban-sync attachDoubanStatus obeys exact same verified rule
    const statuses = getDoubanStatuses();
    try {
        statuses['321'] = { status: 'watched' };
        assert.equal(
            attachDoubanStatus({ doubanVerified: true, doubanSubjectId: '321', doubanLink: 'https://evil.example/subject/321/' }).doubanCollectionStatus,
            null
        );
        assert.equal(
            attachDoubanStatus({ doubanVerified: false, doubanLink: 'https://movie.douban.com/subject/321/' }).doubanCollectionStatus,
            null
        );
        assert.equal(
            attachDoubanStatus({ doubanVerified: true, doubanLink: 'https://movie.douban.com/subject/321/' }).doubanCollectionStatus,
            'watched'
        );
    } finally {
        delete statuses['321'];
    }

    // Verified-no-rating merged with unverified 9.9 must NEVER become verified 9.9
    const normalized = normalizePayload(
        {
            movies: [
                {
                    id: 'a',
                    title: '同名电影',
                    release_date: '2026-01-01',
                    douban_link_verified: true,
                    douban_link_google: 'https://movie.douban.com/subject/77777/',
                    douban_rating: null
                },
                {
                    id: 'b',
                    title: '同名电影',
                    release_date: '2026-01-01',
                    douban_link_verified: false,
                    douban_link_google: 'https://movie.douban.com/subject/77777/',
                    douban_rating: 9.9
                }
            ]
        },
        { kind: 'movie' }
    );
    assert.equal(normalized.length, 1);
    assert.equal(normalized[0].doubanVerified, true);
    assert.equal(normalized[0].doubanRating, null);
});

test('trailer URL allowlist blocks non-HTTPS and foreign origins while reconstructing valid BVID', () => {
    assert.equal(isSafeTrailerEmbedUrl('https://player.bilibili.com/player.html?bvid=BV1safe00001'), true);
    assert.equal(isSafeTrailerEmbedUrl('http://player.bilibili.com/player.html?bvid=BV1safe00001'), false);
    assert.equal(isSafeTrailerEmbedUrl('https://evil.example/player.html?bvid=BV1safe00001'), false);
    assert.equal(isSafeTrailerEmbedUrl('javascript:alert(1)'), false);
    assert.equal(isSafeTrailerPageUrl('https://www.bilibili.com/video/BV1safe00001'), true);
    assert.equal(isSafeTrailerPageUrl('https://evil.example/video/BV1safe00001'), false);

    assert.equal(normalizeTrailerEmbedUrl('http://[::1', ''), '');
    assert.equal(normalizeTrailerEmbedUrl('https://evil.example/embed', ''), '');
    assert.equal(
        normalizeTrailerEmbedUrl('https://evil.example/embed', 'BV1safe00001'),
        'https://player.bilibili.com/player.html?bvid=BV1safe00001&page=1&qn=64&high_quality=1'
    );

    const trailers = normalizeTrailerList([
        { title: '非法无BV', url: 'javascript:alert(1)', embed_url: 'https://evil.example/player.html' },
        { title: '恶意URL有BV', bvid: 'BV1safe00001', url: 'https://evil.example/phish', embed_url: 'http://evil.example/x' }
    ]);
    assert.equal(trailers.length, 1);
    assert.equal(trailers[0].url, 'https://www.bilibili.com/video/BV1safe00001');
    assert.equal(trailers[0].embedUrl, 'https://player.bilibili.com/player.html?bvid=BV1safe00001&page=1&qn=64&high_quality=1');
});

test('embedded box_office marks stale snapshot date without claiming realtime and share canvas never truncates date', () => {
    const embedded = normalizeBoxOffice({
        movie_name: '内嵌旧片',
        updated_at: '2026-04-02T10:00:00.000Z',
        real_time_box_office: '123万',
        box_office_rate: '5.5%',
        show_count_rate: '4.1%'
    });
    assert.equal(embedded.stale, true);
    assert.equal(embedded.sourceKind, 'embedded');
    assert.equal(embedded.snapshotUpdatedAt, '2026-04-02T10:00:00.000Z');

    const metrics = getShareRealtimeMetrics({ kind: 'movie', boxOffice: embedded });
    assert.equal(metrics[0].label, '票房 快照');
    assert.match(metrics[0].detail, /快照 2026-04-02/);

    const drawnTexts = [];
    const mockCtx = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 0,
        font: '',
        textAlign: '',
        beginPath() {},
        roundRect() {},
        fill() {},
        stroke() {},
        fillText(text) { drawnTexts.push(String(text)); }
    };
    drawRealtimeMetrics(mockCtx, metrics, 40, 200, 680);
    assert.ok(drawnTexts.includes('快照 2026-04-02'), `Expected full snapshot date in ${JSON.stringify(drawnTexts)}`);
    assert.ok(drawnTexts.every((text) => !text.includes('2026-0…')), `Unexpected truncated date in ${JSON.stringify(drawnTexts)}`);

    const tvHeat = normalizeTvHeat(
        { rank: 2, series_name: '测试剧', curr_heat_desc: '2000.0', platform_desc: '优酷独播' },
        { status: 'stale_upstream', last_updated: '2026-05-18T04:40:57.107Z' }
    );
    assert.equal(tvHeat.stale, true);
    assert.equal(tvHeat.snapshotUpdatedAt, '2026-05-18T04:40:57.107Z');
});

test('poster-url helpers stay DOM-free and resolve thumbnails accurately', () => {
    assert.match(resolvePosterUrl(null), /^data:image\/svg\+xml/);
    assert.equal(resolvePosterUrl('/posters/douban/tv_cn/1.jpg'), '/posters/douban/tv_cn/1.jpg');
    assert.equal(resolvePosterThumbnail('posters/douban/tv_cn/1.jpg', 'v1'), '/poster-thumbnails/v1/douban/tv_cn/1.jpg.jpg');
    assert.equal(resolvePosterThumbnail('https://example.com/a.jpg', 'v1'), null);
});

test('loadCategoryData does not cache HTTP 200 empty realtime payloads and auto-retries without forceRefresh', async () => {
    const originalFetch = globalThis.fetch;
    let maoyanAttempts = 0;

    globalThis.fetch = async (url) => {
        if (String(url).includes('maoyan_box_office')) {
            maoyanAttempts += 1;
            if (maoyanAttempts === 1) {
                return {
                    ok: true,
                    async json() {
                        return { metadata: { status: 'ok' }, movies: [] };
                    }
                };
            }
            return {
                ok: true,
                async json() {
                    return {
                        metadata: { status: 'ok', last_updated: '2026-12-23T00:00:00.000Z' },
                        movies: [{ rank: 1, movie_name: '自动重试电影', real_time_box_office: '500万' }]
                    };
                }
            };
        }
        return {
            ok: true,
            async json() {
                return {
                    metadata: { last_updated: '2026-12-23T00:00:00.000Z' },
                    movies: [{ id: 'm1', title: '自动重试电影', release_date: '2026-12-20' }]
                };
            }
        };
    };

    try {
        const categoryState = {
            movie_cn: { items: [], updateDate: '', latestLoaded: false, completeLoaded: false, latestPromise: null, completePromise: null }
        };
        await loadCategoryData('movie_cn', 'complete', categoryState);
        assert.equal(categoryState.movie_cn.items[0].boxOffice, null);

        // Retry with forceRefresh: true triggers category reload without needing to force-clear bad empty cache,
        // and calling with a fresh movie load also hits attempt 2 cleanly.
        categoryState.movie_cn.completeLoaded = false;
        await loadCategoryData('movie_cn', 'complete', categoryState);
        assert.equal(maoyanAttempts, 2);
        assert.equal(categoryState.movie_cn.items[0].boxOffice?.realTimeBoxOffice, '500万');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('share preview revokes ObjectURLs on repeated share and restores via lightweight history callback', async () => {
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const body = createMinimalElement('body');
    const shareTrigger = createMinimalElement('button', 'share-dossier-btn');
    body.appendChild(shareTrigger);
    const listeners = new Map();

    globalThis.HTMLElement = class {};
    Object.setPrototypeOf(shareTrigger, globalThis.HTMLElement.prototype);
    globalThis.document = {
        body,
        activeElement: shareTrigger,
        createElement: (tag) => {
            const el = createMinimalElement(tag);
            Object.setPrototypeOf(el, globalThis.HTMLElement.prototype);
            return el;
        },
        getElementById: (id) => (id === 'share-dossier-btn' ? shareTrigger : body.querySelector(`#${id}`)),
        contains: (target) => target === shareTrigger || body.children.includes(target),
        addEventListener: (t, fn) => {
            if (!listeners.has(t)) listeners.set(t, []);
            listeners.get(t).push(fn);
        },
        removeEventListener: (t, fn) => {
            const list = listeners.get(t);
            if (!list) return;
            const i = list.indexOf(fn);
            if (i !== -1) list.splice(i, 1);
        }
    };

    const host = createMockHistoryHost();
    const modalHistory = createModalHistory(host);
    const created = [];
    const revoked = [];
    let renderCalls = 0;

    const controller = createSharePreviewController({
        getHistory: () => modalHistory,
        createObjectUrl: () => {
            const url = `blob:mock/${created.length + 1}`;
            created.push(url);
            return url;
        },
        revokeObjectUrl: (url) => revoked.push(url),
        renderBlob: async () => {
            renderCalls += 1;
            return { size: 10 };
        },
        syncState: () => {},
        focus: () => {},
        trap: () => {}
    });

    try {
        const item = { id: 'm1', title: '测试电影' };
        controller.open({ size: 1 }, item);
        assert.deepEqual(created, ['blob:mock/1']);
        controller.open({ size: 2 }, item);
        assert.deepEqual(revoked, ['blob:mock/1']);

        modalHistory.close('share');
        host.flushBack();
        assert.deepEqual(revoked, ['blob:mock/1', 'blob:mock/2']);
        assert.equal(globalThis.document.activeElement, shareTrigger);
        assert.equal(body.querySelector('#share-preview'), null);

        // Forward restores by regenerating Blob on demand (no retained dataUrl/overlay)
        host.history.forward();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(renderCalls, 1);
        assert.equal(created.length, 3);
        assert.ok(body.querySelector('#share-preview'));

        controller.dispose();
        assert.equal(revoked.includes('blob:mock/3'), true);
    } finally {
        globalThis.document = prevDocument;
        globalThis.HTMLElement = prevHTMLElement;
    }
});

test('mobile filter menu closed on desktop resize stays closed after back/forward without locking .page-shell.inert', () => {
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    const prevMatchMedia = globalThis.matchMedia;
    const prevRequestAnimationFrame = globalThis.requestAnimationFrame;

    const elements = new Map();
    const register = (id, tag = 'div', cls = '') => {
        const el = createMinimalElement(tag, id);
        if (cls) cls.split(' ').forEach((c) => el.classList.add(c));
        elements.set(id, el);
        return el;
    };

    const body = createMinimalElement('body');
    const pageShell = register('page-shell', 'div', 'page-shell');
    const mobileShell = register('mobile-shell', 'div', 'mobile-shell');
    const nav = register('mobile-bottom-nav', 'nav');
    const searchView = register('mobile-view-search', 'section', 'mobile-view');
    const searchBtn = createMinimalElement('button');
    searchBtn.dataset.mobileView = 'search';
    nav.appendChild(searchBtn);
    const chips = register('mobile-filter-chips', 'div');
    const filterMenu = register('mobile-filter-menu', 'div', 'mobile-filter-menu');
    const filterPanel = register('mobile-filter-panel', 'div', 'mobile-filter-panel');
    filterMenu.appendChild(filterPanel);
    mobileShell.append(nav, searchView, chips, filterMenu);
    body.append(pageShell, mobileShell);

    let mediaMatches = true;
    const mediaListeners = [];
    const mediaQuery = {
        get matches() { return mediaMatches; },
        addEventListener(type, fn) { if (type === 'change') mediaListeners.push(fn); }
    };

    const host = createMockHistoryHost();
    globalThis.matchMedia = () => mediaQuery;
    globalThis.requestAnimationFrame = (fn) => fn();
    globalThis.window = {
        ...host,
        scrollY: 0,
        innerWidth: 390,
        scrollTo() {},
        matchMedia: () => mediaQuery,
        setTimeout: (fn) => { fn(); return 0; }
    };
    globalThis.document = {
        body,
        activeElement: body,
        getElementById: (id) => elements.get(id) || null,
        querySelector: (sel) => {
            if (sel === '.page-shell') return pageShell;
            if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
            return null;
        },
        querySelectorAll: (sel) => {
            if (sel === '.mobile-view') return [searchView];
            if (sel === '#mobile-filter-chips .mobile-filter-chip') return chips.children;
            return [];
        },
        createElement: (tag) => createMinimalElement(tag),
        createElementNS: (_, tag) => createMinimalElement(tag),
        addEventListener() {},
        removeEventListener() {}
    };

    try {
        initMobileShell({
            getCategoryId: () => 'movie_cn',
            getCategoryState: () => ({
                completeLoaded: true,
                items: [{ id: '1', kind: 'movie', title: '甲片', date: '2026-01-01', genres: ['剧情'], doubanVerified: true, doubanRating: 8.5 }]
            })
        });

        // Switch to search view (delegate click to nav) and open rating filter menu
        nav.dispatchEvent({ type: 'click', target: searchBtn });
        const ratingChip = chips.children.find((child) => child.dataset.filter === 'rating');
        assert.ok(ratingChip, 'rating chip should exist');
        chips.dispatchEvent({ type: 'click', target: ratingChip });
        assert.equal(filterMenu.classList.contains('active'), true);
        assert.equal(pageShell.inert, true);

        // Resize to desktop
        mediaMatches = false;
        globalThis.window.innerWidth = 1280;
        mediaListeners.forEach((fn) => fn());
        assert.equal(filterMenu.classList.contains('active'), false);
        assert.equal(pageShell.inert, false);

        // Browser back then forward must NOT revive mobile filter menu or lock desktop .page-shell.inert
        host.history.back();
        host.flushBack();
        host.history.forward();
        syncBodyModalState();
        assert.equal(filterMenu.classList.contains('active'), false);
        assert.equal(pageShell.inert, false);
    } finally {
        globalThis.document = prevDocument;
        globalThis.window = prevWindow;
        globalThis.matchMedia = prevMatchMedia;
        globalThis.requestAnimationFrame = prevRequestAnimationFrame;
    }
});

test('checkAssetQueryVersions ignores comments, checks nested js/, side-effect and spaced dynamic imports, and catches stale entry mismatch', async () => {
    const clean = stripJavaScriptComments(`
        // import './old.js?v=1';
        /* import('./stale.js?v=2'); */
        const str = "https://example.com//keep";
        import './real.js?v=20261223a';
    `);
    assert.ok(!clean.includes('old.js'));
    assert.ok(!clean.includes('stale.js'));
    assert.ok(clean.includes('https://example.com//keep'));
    assert.ok(clean.includes('real.js?v=20261223a'));

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cinescope-ver-'));
    try {
        await mkdir(path.join(tempRoot, 'js/sub'), { recursive: true });
        await writeFile(path.join(tempRoot, 'index.html'), `
            <!-- <script src="old.js?v=1"></script> -->
            <script type="module" src="app.js?v=20261223a"></script>
        `);
        await writeFile(path.join(tempRoot, 'app.js'), `
            // import './share.js?v=old';
            import './js/sub/side.js?v=20261223a';
            const loader = () => import( './share.js?v=20261223a' );
        `);
        await writeFile(path.join(tempRoot, 'share.js'), 'export const x = 1;\n');
        await writeFile(path.join(tempRoot, 'js/sub/side.js'), 'export const y = 2;\n');

        const passReport = await checkAssetQueryVersions(tempRoot);
        assert.equal(passReport.ok, true);

        // Single stale module mismatch (even if only imported once) must fail
        await writeFile(path.join(tempRoot, 'js/sub/side.js'), "import '../../share.js?v=20261223a&extra=1';\n");
        const failReport = await checkAssetQueryVersions(tempRoot);
        assert.equal(failReport.ok, false);
        assert.ok(failReport.conflicts.length >= 1);
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});
