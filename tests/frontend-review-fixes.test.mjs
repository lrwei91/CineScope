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
import { ingestCategoryData, loadCategoryData } from '../js/modules/data-loader.js';
import { createModalHistory } from '../js/modules/modal-history.js';
import { createSharePreviewController, drawRealtimeMetrics, getShareRealtimeMetrics } from '../share.js';
import { checkAssetQueryVersions, extractJavaScriptModuleSpecifiers } from '../scripts/check-syntax.mjs';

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
        get className() { return [...classes].join(' '); },
        set className(val) {
            classes.clear();
            String(val || '').split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
        },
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
    let pendingSteps = 0;
    return {
        location: { hash: '#movie_cn', href: 'http://localhost/#movie_cn' },
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(listener);
        },
        history: {
            get state() { return states[index]; },
            pushState(state) { states.splice(++index, states.length, state); },
            back() { pendingSteps += 1; },
            go(delta) {
                if (delta < 0) pendingSteps += Math.abs(delta);
            },
            forward() {
                if (index + 1 >= states.length) return;
                index += 1;
                for (const fn of listeners.get('popstate') || []) fn();
            }
        },
        get pendingSteps() { return pendingSteps; },
        get index() { return index; },
        flushBack() {
            if (pendingSteps === 0) return;
            const steps = pendingSteps;
            pendingSteps = 0;
            index = Math.max(0, index - steps);
            for (const fn of listeners.get('popstate') || []) fn();
        }
    };
}

test('getVerifiedDoubanRating strictly checks doubanVerified === true', () => {
    assert.equal(getVerifiedDoubanRating({ doubanVerified: true, doubanRating: '8.4' }), 8.4);
    assert.equal(getVerifiedDoubanRating({ doubanVerified: 'false', doubanRating: '9.1' }), null);
    assert.equal(getVerifiedDoubanRating({ doubanVerified: false, doubanRating: '9.1' }), null);
    assert.equal(getVerifiedDoubanRating({ doubanVerified: true, doubanRating: '0' }), null);
    assert.equal(getVerifiedDoubanRating({ doubanVerified: true, doubanRating: null }), null);
});

test('applyFilters enforces verified rating, >= boundary, aka, year and kind', () => {
    const items = [
        {
            id: '1', kind: 'movie', title: '甲片', subtitle: '', aka: ['Alpha Film'], overview: '',
            date: '2026-06-01', genres: ['剧情'], doubanVerified: true, doubanRating: '8.0'
        },
        {
            id: '2', kind: 'movie', title: '乙片', subtitle: '', aka: [], overview: '',
            date: '2025-06-01', genres: ['喜剧'], doubanVerified: 'false', doubanRating: '9.5'
        },
        {
            id: '3', kind: 'tv', title: '丙剧', subtitle: '', aka: [], overview: '',
            date: '2026-07-01', genres: ['悬疑'], doubanVerified: true, doubanRating: '8.5'
        }
    ];

    assert.deepEqual(
        applyFilters(items, { selectedRating: '> 8 分' }, 'movie_cn').filteredPastAndPresentItems.map((e) => e.id),
        ['3', '1']
    );
    assert.deepEqual(
        applyFilters(items, { searchQuery: 'alpha film' }, 'movie_cn').filteredPastAndPresentItems.map((e) => e.id),
        ['1']
    );
    assert.deepEqual(
        applyFilters(items, { selectedYear: '2026', selectedKind: 'tv' }, 'tv_cn').filteredPastAndPresentItems.map((e) => e.id),
        ['3']
    );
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

test('strict Douban validation rejects string "false", extra subpath, non-default port, and unverified cross-work merge', () => {
    assert.equal(extractDoubanSubjectId('https://movie.douban.com/subject/35736156/'), '35736156');
    assert.equal(extractDoubanSubjectId('https://m.douban.com/movie/subject/35736156/'), '35736156');
    assert.equal(extractDoubanSubjectId('https://movie.douban.com/subject/321/no-such-page'), null);
    assert.equal(extractDoubanSubjectId('https://movie.douban.com:8443/subject/321/'), null);
    assert.equal(extractDoubanSubjectId('https://evil.example/subject/321/'), null);
    assert.equal(extractDoubanSubjectId('https://m.douban.com/subject/321/'), null);
    assert.equal(extractDoubanSubjectId('http://movie.douban.com/subject/321/'), null);

    // String "false" must NOT be treated as verified anywhere
    assert.equal(resolveSubjectId({ doubanVerified: 'false', doubanLink: 'https://movie.douban.com/subject/35736156/' }), null);
    assert.equal(resolveSubjectId({ doubanVerified: true, doubanLink: 'https://movie.douban.com:8443/subject/321/' }), null);
    assert.equal(resolveSubjectId({ doubanVerified: true, doubanLink: 'https://movie.douban.com/subject/321/no-such-page' }), null);
    assert.equal(resolveSubjectId({ doubanVerified: true, doubanSubjectId: '321', doubanLink: '' }), null);
    assert.equal(resolveSubjectId({ doubanVerified: true, doubanLink: 'https://movie.douban.com/subject/35736156/' }), '35736156');

    const statuses = getDoubanStatuses();
    try {
        statuses['321'] = { status: 'watched' };
        assert.equal(attachDoubanStatus({ doubanVerified: 'false', doubanLink: 'https://movie.douban.com/subject/321/' }).doubanCollectionStatus, null);
        assert.equal(attachDoubanStatus({ doubanVerified: true, doubanLink: 'https://movie.douban.com:8443/subject/321/' }).doubanCollectionStatus, null);
        assert.equal(attachDoubanStatus({ doubanVerified: true, doubanLink: 'https://movie.douban.com/subject/321/no-such-page' }).doubanCollectionStatus, null);
        assert.equal(attachDoubanStatus({ doubanVerified: true, doubanLink: 'https://movie.douban.com/subject/321/' }).doubanCollectionStatus, 'watched');
    } finally {
        delete statuses['321'];
    }

    // Two unverified different works sharing a bogus link must NOT merge
    const unverifiedSeparate = normalizePayload(
        {
            movies: [
                { id: 'x1', title: '甲电影', release_date: '2026-01-01', douban_link_verified: false, douban_link_google: 'https://movie.douban.com/subject/321/' },
                { id: 'x2', title: '乙电影', release_date: '2026-02-01', douban_link_verified: 'false', douban_link_google: 'https://movie.douban.com/subject/321/' }
            ]
        },
        { kind: 'movie' }
    );
    assert.equal(unverifiedSeparate.length, 2);
    assert.equal(unverifiedSeparate[0].doubanVerified, false);
    assert.equal(unverifiedSeparate[1].doubanVerified, false);

    // Verified no-rating + unverified 9.9: keeps same-work enrichment without absorbing unverified rating
    const mergedSameWork = normalizePayload(
        {
            movies: [
                {
                    id: 'a', tmdb_id: 500, title: '同名电影', release_date: '2026-01-01',
                    genres: ['剧情'], douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/77777/', douban_rating: null
                },
                {
                    id: 'b', tmdb_id: 500, title: '同名电影', release_date: '2026-01-01',
                    genres: ['悬疑'], overview: '补全简介', douban_link_verified: false, douban_link_google: 'https://movie.douban.com/subject/77777/', douban_rating: 9.9
                }
            ]
        },
        { kind: 'movie' }
    );
    assert.equal(mergedSameWork.length, 1);
    assert.equal(mergedSameWork[0].doubanVerified, true);
    assert.equal(mergedSameWork[0].doubanRating, null);
    assert.equal(mergedSameWork[0].overview, '补全简介');
    assert.deepEqual(mergedSameWork[0].genres.sort(), ['剧情', '悬疑'].sort());

    // Distinct verified Douban entries sharing TMDB ID (e.g. 风华合伙人) must NOT merge
    const sharedTmdbSeparate = normalizePayload(
        {
            shows: [
                {
                    id: 'v1', tmdb_id: 318025, name: '风华合伙人',
                    actors: Array.from({ length: 6 }, (_, i) => ({ name: `甲演员${i + 1}` })),
                    seasons: [{
                        season_number: 1, air_date: '2026-01-10',
                        douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/38376344/'
                    }]
                },
                {
                    id: 'v2', tmdb_id: 318025, name: '风华合伙人',
                    actors: Array.from({ length: 10 }, (_, i) => ({ name: `乙演员${i + 1}` })),
                    seasons: [{
                        season_number: 1, air_date: '2026-01-10',
                        douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/38370838/'
                    }]
                }
            ]
        },
        { kind: 'tv', id: 'tv_cn_variety' }
    );
    assert.equal(sharedTmdbSeparate.length, 2);
    assert.equal(sharedTmdbSeparate[0].actors.length, 6);
    assert.equal(sharedTmdbSeparate[1].actors.length, 10);

    try {
        statuses['38376344'] = { status: 'watched' };
        const synced = sharedTmdbSeparate.map((entry) => attachDoubanStatus(entry));
        assert.equal(synced.filter((entry) => entry.doubanCollectionStatus === 'watched').length, 1);
        assert.equal(synced.find((entry) => entry.doubanSubjectId === '38376344').doubanCollectionStatus, 'watched');
        assert.equal(synced.find((entry) => entry.doubanSubjectId === '38370838').doubanCollectionStatus, null);
    } finally {
        delete statuses['38376344'];
    }

    // Same TV show with different seasons and verified Douban subjects must NOT merge
    const distinctSeasons = normalizePayload(
        {
            shows: [
                {
                    id: 's-parent', tmdb_id: 9001, name: '连载测试剧',
                    seasons: [
                        { season_number: 1, air_date: '2025-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/11111/' },
                        { season_number: 2, air_date: '2026-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/22222/' }
                    ]
                }
            ]
        },
        { kind: 'tv', id: 'tv_cn' }
    );
    assert.equal(distinctSeasons.length, 2);
    assert.deepEqual(distinctSeasons.map((s) => s.doubanSubjectId), ['11111', '22222']);

    // Independent season guard (same tmdb_id, NO distinct verified Douban IDs):
    // [1, null(higher-score), 2], [1, 2, null], [null, 1, 2] must stay order-independent and never merge season 1 with season 2
    const season1Row = {
        id: 'tv-s1', tmdb_id: 9001, name: '多季剧',
        actors: [{ name: '第一季演员' }],
        seasons: [{ season_number: 1, air_date: '2025-01-01' }]
    };
    const seasonlessRichRow = {
        id: 'tv-rich', tmdb_id: 9001, imdb_id: 'tt9001', name: '多季剧',
        poster_path: '/p.jpg', genres: ['剧情', '悬疑'],
        actors: [{ name: '补录演员' }],
        seasons: [{ air_date: '2025-01-01', name: '补录副标题' }]
    };
    const season2Row = {
        id: 'tv-s2', tmdb_id: 9001, name: '多季剧',
        actors: [{ name: '第二季演员' }],
        seasons: [{ season_number: 2, air_date: '2026-01-01' }]
    };

    for (const order of [
        [season1Row, seasonlessRichRow, season2Row],
        [season1Row, season2Row, seasonlessRichRow],
        [seasonlessRichRow, season1Row, season2Row]
    ]) {
        const result = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
        assert.equal(result.length, 3);
        const s1 = result.find((item) => item.seasonNumber === 1);
        const s2 = result.find((item) => item.seasonNumber === 2);
        assert.ok(s1 && s2);
        assert.deepEqual(s1.actors, ['第一季演员']);
        assert.deepEqual(s2.actors, ['第二季演员']);
    }

    // String season numbers "1" / "2" normalize cleanly while padded/tabbed strings ("2\t", " 3 ") are rejected
    const stringSeasons = normalizePayload(
        {
            shows: [
                { id: 'str-1', tmdb_id: 9002, name: '字符季剧', actors: [{ name: '甲' }], seasons: [{ season_number: '1', air_date: '2025-01-01' }] },
                { id: 'str-2', tmdb_id: 9002, name: '字符季剧', actors: [{ name: '乙' }], seasons: [{ season_number: '2', air_date: '2026-01-01' }] },
                { id: 'str-tab', tmdb_id: 9002, name: '字符季剧', actors: [{ name: '丙' }], seasons: [{ season_number: '2\t', air_date: '2026-01-02' }] },
                { id: 'str-space', tmdb_id: 9002, name: '字符季剧', actors: [{ name: '丁' }], seasons: [{ season_number: ' 3 ', air_date: '2026-01-03' }] }
            ]
        },
        { kind: 'tv', id: 'tv_cn' }
    );
    assert.equal(stringSeasons.length, 4);
    assert.deepEqual(stringSeasons.map((s) => s.seasonNumber), [1, 2, null, null]);
    assert.deepEqual(stringSeasons[0].actors, ['甲']);
    assert.deepEqual(stringSeasons[1].actors, ['乙']);

    // Unambiguous single-season enrichment keeps known non-null seasonNumber even when seasonless row scores higher
    const singleSeasonMerged = normalizePayload(
        { shows: [season1Row, seasonlessRichRow] },
        { kind: 'tv', id: 'tv_cn' }
    );
    assert.equal(singleSeasonMerged.length, 1);
    assert.equal(singleSeasonMerged[0].seasonNumber, 1);

    // Repro A: A(season 1), B(season 2), X(seasonless) sharing the SAME verified Douban subject 111
    // Across all orderings, X is ambiguous and stays standalone without merging into A or B or replacing their IDs
    const reproA_s1 = {
        id: 'A-id', tmdb_id: 9100, name: '同豆瓣多季剧', actors: [{ name: '季1演员' }],
        seasons: [{ id: 'A-s1', season_number: 1, air_date: '2025-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/' }]
    };
    const reproA_s2 = {
        id: 'B-id', tmdb_id: 9100, name: '同豆瓣多季剧', actors: [{ name: '季2演员' }],
        seasons: [{ id: 'B-s2', season_number: 2, air_date: '2026-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/' }]
    };
    const reproA_x = {
        id: 'X-id', tmdb_id: 9100, name: '同豆瓣多季剧', poster_path: '/rich.jpg', genres: ['剧情', '悬疑'],
        actors: [{ name: '缺季演员' }],
        seasons: [{ id: 'X-none', air_date: '2025-06-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/', douban_rating: 9.0 }]
    };
    for (const order of [
        [reproA_s1, reproA_x, reproA_s2],
        [reproA_s2, reproA_x, reproA_s1],
        [reproA_x, reproA_s1, reproA_s2],
        [reproA_s1, reproA_s2, reproA_x]
    ]) {
        const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
        assert.equal(res.length, 3);
        assert.deepEqual(res.map((r) => r.id).sort(), ['A-s1', 'B-s2', 'X-none']);
        assert.deepEqual(res.find((r) => r.id === 'A-s1').actors, ['季1演员']);
        assert.deepEqual(res.find((r) => r.id === 'B-s2').actors, ['季2演员']);
    }

    // Repro B: A(season 1, IMDb only), B(season 2, TMDB only), X(seasonless, BOTH IMDb + TMDB)
    // Across all orderings, X bridges seasons 1 & 2 across keys and must stay standalone
    const reproB_a = {
        id: 'BA', imdb_id: 'tt9200', name: '跨键剧', actors: [{ name: 'IMDb季1' }],
        seasons: [{ id: 'BA-s1', season_number: 1, air_date: '2025-01-01' }]
    };
    const reproB_b = {
        id: 'BB', tmdb_id: 9200, name: '跨键剧', actors: [{ name: 'TMDB季2' }],
        seasons: [{ id: 'BB-s2', season_number: 2, air_date: '2026-01-01' }]
    };
    const reproB_x = {
        id: 'BX', imdb_id: 'tt9200', tmdb_id: 9200, name: '跨键剧', actors: [{ name: '跨键缺季' }],
        seasons: [{ id: 'BX-none', air_date: '2025-06-01' }]
    };
    for (const order of [
        [reproB_a, reproB_x, reproB_b],
        [reproB_a, reproB_b, reproB_x],
        [reproB_b, reproB_x, reproB_a],
        [reproB_x, reproB_a, reproB_b]
    ]) {
        const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
        assert.equal(res.length, 3);
        assert.deepEqual(res.map((r) => r.id).sort(), ['BA-s1', 'BB-s2', 'BX-none']);
    }

    // Per-season verified conflict check: A(s1, douban 111), B(s2, douban 222), X(s1, no douban) -> A+X and B (2 items, not 3)
    const perSeasonEnrich = normalizePayload(
        {
            shows: [
                {
                    id: 'ps-a', tmdb_id: 9300, name: '分季补全剧',
                    seasons: [{ season_number: 1, air_date: '2025-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/' }]
                },
                {
                    id: 'ps-b', tmdb_id: 9300, name: '分季补全剧',
                    seasons: [{ season_number: 2, air_date: '2026-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/222/' }]
                },
                {
                    id: 'ps-x', tmdb_id: 9300, name: '分季补全剧', overview: '第1季补全简介',
                    seasons: [{ season_number: 1, air_date: '2025-01-01' }]
                }
            ]
        },
        { kind: 'tv', id: 'tv_cn' }
    );
    assert.equal(perSeasonEnrich.length, 2);
    const mergedS1 = perSeasonEnrich.find((s) => s.seasonNumber === 1);
    const mergedS2 = perSeasonEnrich.find((s) => s.seasonNumber === 2);
    assert.equal(mergedS1.doubanSubjectId, '111');
    assert.equal(mergedS1.overview, '第1季补全简介');
    assert.equal(mergedS2.doubanSubjectId, '222');

    // Seasonless verified item targeting same season creates conflict -> unverified item stays isolated order-independently
    const scA = {
        id: 'sc-a', tmdb_id: 9400, name: '同季缺季冲突剧',
        seasons: [{ id: 'sc-a-s1', season_number: 1, air_date: '2025-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/' }]
    };
    const scB = {
        id: 'sc-b', tmdb_id: 9400, name: '同季缺季冲突剧',
        seasons: [{ id: 'sc-b-s1', season_number: 1, air_date: '2025-01-01' }]
    };
    const scC = {
        id: 'sc-c', tmdb_id: 9400, name: '同季缺季冲突剧',
        seasons: [{ id: 'sc-c-none', air_date: '2025-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/222/' }]
    };
    for (const order of [[scA, scB, scC], [scC, scB, scA]]) {
        const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
        assert.equal(res.length, 3);
        assert.deepEqual(res.map((r) => r.doubanSubjectId || '').sort(), ['', '111', '222']);
    }

    const permute = (arr) => {
        if (arr.length <= 1) return [arr];
        const out = [];
        for (let idx = 0; idx < arr.length; idx += 1) {
            const rest = [...arr.slice(0, idx), ...arr.slice(idx + 1)];
            for (const tail of permute(rest)) {
                out.push([arr[idx], ...tail]);
            }
        }
        return out;
    };

    // Blocking #1: Same-season unverified row holding both IMDb+TMDB aggregates verified subjects across all external keys
    const crossA = {
        id: 'ca', imdb_id: 'tt0920000', name: '跨键冲突剧',
        seasons: [{ id: 'ca-s1', season_number: 1, air_date: '2025-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/' }]
    };
    const crossB = {
        id: 'cb', tmdb_id: 9200, name: '跨键冲突剧',
        seasons: [{ id: 'cb-s1', season_number: 1, air_date: '2025-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/222/' }]
    };
    const crossXSeason1 = {
        id: 'cx', imdb_id: 'tt0920000', tmdb_id: 9200, name: '跨键冲突剧',
        seasons: [{ id: 'cx-s1', season_number: 1, air_date: '2025-01-01' }]
    };
    const crossXSeasonless = {
        id: 'cx', imdb_id: 'tt0920000', tmdb_id: 9200, name: '跨键冲突剧',
        seasons: [{ id: 'cx-none', air_date: '2025-01-01' }]
    };
    const crossC = {
        id: 'cc', imdb_id: 'tt0920000', tmdb_id: 9200, name: '跨键冲突剧',
        seasons: [{ id: 'cc-s2', season_number: 2, air_date: '2026-01-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/333/' }]
    };
    // All 24 permutations with C (both seasoned X and seasonless X)
    for (const order of permute([crossA, crossB, crossXSeason1, crossC])) {
        const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
        assert.equal(res.length, 4);
        assert.deepEqual(res.map((r) => r.doubanSubjectId || '').sort(), ['', '111', '222', '333']);
    }
    for (const order of permute([crossA, crossB, crossXSeasonless, crossC])) {
        const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
        assert.equal(res.length, 4);
        assert.deepEqual(res.map((r) => r.doubanSubjectId || '').sort(), ['', '111', '222', '333']);
    }
    // Without C (both seasoned X and seasonless X, all 6 permutations each)
    for (const order of permute([crossA, crossB, crossXSeason1])) {
        const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
        assert.equal(res.length, 3);
        assert.deepEqual(res.map((r) => r.doubanSubjectId || '').sort(), ['', '111', '222']);
    }
    for (const order of permute([crossA, crossB, crossXSeasonless])) {
        const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
        assert.equal(res.length, 3);
        assert.deepEqual(res.map((r) => r.doubanSubjectId || '').sort(), ['', '111', '222']);
    }

    // Blocking #2A: Multiple seasonless rows sharing verified Douban 111 aggregate cross-row seasons {1, 2} -> never attach 111 to A or B
    const d2A = {
        id: 'd2a', tmdb_id: 5101, name: '豆瓣跨行剧',
        seasons: [{ id: 'd2a-s1', season_number: 1, air_date: '2025-01-01' }]
    };
    const d2B = {
        id: 'd2b', imdb_id: 'tt0920000', name: '豆瓣跨行剧',
        seasons: [{ id: 'd2b-s2', season_number: 2, air_date: '2026-01-01' }]
    };
    const d2X = {
        id: 'd2x', tmdb_id: 5101, name: '豆瓣跨行剧',
        seasons: [{ id: 'd2x-none', air_date: '2025-06-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/' }]
    };
    const d2Y = {
        id: 'd2y', imdb_id: 'tt0920000', name: '豆瓣跨行剧',
        seasons: [{ id: 'd2y-none', air_date: '2026-06-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/' }]
    };
    const d2Statuses = getDoubanStatuses();
    d2Statuses['111'] = { status: 'wish' };
    try {
        for (const order of permute([d2A, d2B, d2X, d2Y])) {
            const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
            assert.equal(res.length, 3);
            const s1Row = res.find((r) => r.seasonNumber === 1);
            const s2Row = res.find((r) => r.seasonNumber === 2);
            const seasonlessRow = res.find((r) => r.seasonNumber === null);
            assert.ok(s1Row && !s1Row.doubanSubjectId);
            assert.ok(s2Row && !s2Row.doubanSubjectId);
            assert.ok(seasonlessRow && seasonlessRow.doubanSubjectId === '111');
            const synced = res.map((entry) => attachDoubanStatus(entry));
            assert.equal(synced.filter((r) => r.doubanCollectionStatus === 'wish').length, 1);
        }

        // Blocking #2B: Without B and without IMDb on Y -> unique season 1 merges A+X+Y into a single card across all 6 permutations
        const d2YNoImdb = {
            id: 'd2y', name: '豆瓣跨行剧', overview: '来自Y的补全简介',
            seasons: [{ id: 'd2y-none', air_date: '2025-06-01', douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/111/' }]
        };
        for (const order of permute([d2A, d2X, d2YNoImdb])) {
            const res = normalizePayload({ shows: order }, { kind: 'tv', id: 'tv_cn' });
            assert.equal(res.length, 1);
            assert.equal(res[0].seasonNumber, 1);
            assert.equal(res[0].doubanSubjectId, '111');
            assert.equal(res[0].overview, '来自Y的补全简介');
            const synced = res.map((entry) => attachDoubanStatus(entry));
            assert.equal(synced.filter((r) => r.doubanCollectionStatus === 'wish').length, 1);
        }
    } finally {
        delete d2Statuses['111'];
    }
});

test('trailer allowlist enforces default port, valid bvid/aid, valid page path, and drops /404', () => {
    assert.equal(isSafeTrailerEmbedUrl('https://player.bilibili.com/player.html?bvid=BV1safe00001'), true);
    assert.equal(isSafeTrailerEmbedUrl('https://player.bilibili.com/player.html?aid=123456'), true);
    assert.equal(isSafeTrailerEmbedUrl('https://player.bilibili.com/player.html'), false);
    assert.equal(isSafeTrailerEmbedUrl('https://player.bilibili.com:8443/player.html?bvid=BV1safe00001'), false);
    assert.equal(isSafeTrailerEmbedUrl('http://player.bilibili.com/player.html?bvid=BV1safe00001'), false);
    assert.equal(isSafeTrailerEmbedUrl('https://evil.example/player.html?bvid=BV1safe00001'), false);

    assert.equal(isSafeTrailerPageUrl('https://www.bilibili.com/video/BV1safe00001'), true);
    assert.equal(isSafeTrailerPageUrl('https://www.bilibili.com/video/av123456'), true);
    assert.equal(isSafeTrailerPageUrl('https://b23.tv/abc1234'), true);
    assert.equal(isSafeTrailerPageUrl('https://www.bilibili.com/404'), false);
    assert.equal(isSafeTrailerPageUrl('https://www.bilibili.com:8443/video/BV1safe00001'), false);

    assert.equal(normalizeTrailerEmbedUrl('http://[::1', ''), '');
    assert.equal(normalizeTrailerEmbedUrl('https://player.bilibili.com/player.html', ''), '');

    const trailers = normalizeTrailerList([
        { title: '404坏链接', url: 'https://www.bilibili.com/404' },
        { title: '非法无BV', url: 'javascript:alert(1)', embed_url: 'https://evil.example/player.html' },
        { title: '仅合法视频页', url: 'https://www.bilibili.com/video/BV1safe00001' },
        { title: '仅合法av页', url: 'https://www.bilibili.com/video/av987654' }
    ]);
    assert.equal(trailers.length, 2);
    assert.equal(trailers[0].embedUrl, 'https://player.bilibili.com/player.html?bvid=BV1safe00001&page=1&qn=64&high_quality=1');
    assert.equal(trailers[1].embedUrl, 'https://player.bilibili.com/player.html?aid=987654&page=1&qn=64&high_quality=1');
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

    const metrics = getShareRealtimeMetrics({ kind: 'movie', boxOffice: embedded });
    assert.equal(metrics[0].label, '票房 快照');
    assert.match(metrics[0].detail, /快照 2026-04-02/);

    const drawnTexts = [];
    const mockCtx = {
        fillStyle: '', strokeStyle: '', lineWidth: 0, font: '', textAlign: '',
        beginPath() {}, roundRect() {}, fill() {}, stroke() {},
        fillText(text) { drawnTexts.push(String(text)); }
    };
    drawRealtimeMetrics(mockCtx, metrics, 40, 200, 680);
    assert.ok(drawnTexts.includes('快照 2026-04-02'));
    assert.ok(drawnTexts.every((text) => !text.includes('2026-0…')));

    const tvHeat = normalizeTvHeat(
        { rank: 2, series_name: '测试剧', curr_heat_desc: '2000.0', platform_desc: '优酷独播' },
        { status: 'stale_upstream', last_updated: '2026-05-18T04:40:57.107Z' }
    );
    assert.equal(tvHeat.stale, true);
});

test('poster-url helpers stay DOM-free and resolve thumbnails accurately', () => {
    assert.match(resolvePosterUrl(null), /^data:image\/svg\+xml/);
    assert.equal(resolvePosterUrl('/posters/douban/tv_cn/1.jpg'), '/posters/douban/tv_cn/1.jpg');
    assert.equal(resolvePosterThumbnail('posters/douban/tv_cn/1.jpg', 'v1'), '/poster-thumbnails/v1/douban/tv_cn/1.jpg.jpg');
    assert.equal(resolvePosterThumbnail('https://example.com/a.jpg', 'v1'), null);
});

test('loadCategoryData rejects empty/nameless realtime payloads and blocks late latest overwriting complete', async () => {
    const originalFetch = globalThis.fetch;
    let maoyanAttempts = 0;

    globalThis.fetch = async (url) => {
        if (String(url).includes('maoyan_box_office')) {
            maoyanAttempts += 1;
            if (maoyanAttempts === 1) {
                return { ok: true, async json() { return { metadata: { status: 'ok' }, movies: [{}, null, { movie_name: '   ' }] }; } };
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

        categoryState.movie_cn.completeLoaded = false;
        await loadCategoryData('movie_cn', 'complete', categoryState);
        assert.equal(maoyanAttempts, 2);
        assert.equal(categoryState.movie_cn.items[0].boxOffice?.realTimeBoxOffice, '500万');

        // Out-of-order: latest resolves AFTER complete and must NOT overwrite complete items
        let resolveLatest;
        globalThis.fetch = (url) => {
            if (String(url).includes('movie_cn_latest')) {
                return new Promise((resolve) => { resolveLatest = resolve; });
            }
            if (String(url).includes('movie_cn_complete')) {
                return Promise.resolve({
                    ok: true,
                    async json() {
                        return {
                            metadata: { last_updated: '2026-12-24T00:00:00.000Z' },
                            movies: [{ id: 'c1', title: '完整版电影', release_date: '2026-12-24' }]
                        };
                    }
                });
            }
            return Promise.resolve({ ok: false, status: 404, async json() { return {}; } });
        };

        const raceState = {
            movie_cn: { items: [], updateDate: '', latestLoaded: false, completeLoaded: false, latestPromise: null, completePromise: null }
        };
        const latestTask = loadCategoryData('movie_cn', 'latest', raceState);
        await loadCategoryData('movie_cn', 'complete', raceState);
        assert.equal(raceState.movie_cn.items[0].title, '完整版电影');

        resolveLatest({
            ok: true,
            async json() {
                return {
                    metadata: { last_updated: '2026-12-20T00:00:00.000Z' },
                    movies: [{ id: 'l1', title: '迟到旧版', release_date: '2026-12-20' }]
                };
            }
        });
        const latestResult = await latestTask;
        assert.equal(latestResult, false);
        assert.equal(raceState.movie_cn.items[0].title, '完整版电影');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('share preview restore mounts loading overlay synchronously, handles cancel/pagehide revocation, and rolls back on failure', async () => {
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
    const errors = [];
    let nextRender = () => Promise.resolve({ size: 10 });

    const controller = createSharePreviewController({
        getHistory: () => modalHistory,
        createObjectUrl: () => {
            const url = `blob:mock/${created.length + 1}`;
            created.push(url);
            return url;
        },
        revokeObjectUrl: (url) => revoked.push(url),
        renderBlob: (item) => nextRender(item),
        syncState: () => {},
        focus: () => {},
        trap: () => {},
        onError: (msg) => errors.push(msg)
    });

    try {
        const item = { id: 'm1', title: '测试电影' };
        controller.open({ size: 1 }, item);
        controller.open({ size: 2 }, item);
        assert.deepEqual(revoked, ['blob:mock/1']);

        // Back closes and revokes
        modalHistory.close('share');
        host.flushBack();
        assert.deepEqual(revoked, ['blob:mock/1', 'blob:mock/2']);
        assert.equal(body.querySelector('#share-preview'), null);

        // 1) Forward mounts loading overlay synchronously, then delayed success resolves cleanly
        let resolveDelayed;
        nextRender = () => new Promise((resolve) => { resolveDelayed = resolve; });
        host.history.forward();
        const loadingOverlay = body.querySelector('#share-preview');
        assert.ok(loadingOverlay, 'loading overlay must mount synchronously');
        assert.equal(loadingOverlay.getAttribute('aria-busy'), 'true');
        assert.equal(loadingOverlay.querySelector('.share-preview-close')?.textContent, '取消');

        await Promise.resolve();
        resolveDelayed({ size: 3 });
        await new Promise((resolve) => setTimeout(resolve, 10));
        const readyOverlay = body.querySelector('#share-preview');
        assert.ok(readyOverlay);
        assert.equal(readyOverlay.getAttribute('aria-busy'), null);
        assert.equal(readyOverlay.querySelector('.share-preview-close')?.textContent, '关闭');

        // 2) Back then forward + cancel/pagehide during pending generation invalidates late blob
        modalHistory.close('share');
        host.flushBack();
        let resolveStale;
        nextRender = () => new Promise((resolve) => { resolveStale = resolve; });
        host.history.forward();
        assert.ok(body.querySelector('#share-preview'));
        await Promise.resolve();
        controller.dispose(); // simulates pagehide
        assert.equal(body.querySelector('#share-preview'), null);
        resolveStale({ size: 4 });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(body.querySelector('#share-preview'), null);

        // 3) Re-open a fresh share visit, then generation failure on forward rolls back history and closes loading overlay
        controller.open({ size: 5 }, item);
        modalHistory.close('share');
        host.flushBack();
        nextRender = () => Promise.reject(new Error('canvas failed'));
        host.history.forward();
        assert.ok(body.querySelector('#share-preview'));
        await new Promise((resolve) => setTimeout(resolve, 10));
        host.flushBack();
        assert.equal(body.querySelector('#share-preview'), null);
        assert.deepEqual(errors, ['分享图恢复失败']);
    } finally {
        globalThis.document = prevDocument;
        globalThis.HTMLElement = prevHTMLElement;
    }
});

test('cross-viewport resize skips invalidated search-filter step when returning to mobile and pressing back', () => {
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
    const discoverView = register('mobile-view-discover', 'section', 'mobile-view');
    const searchView = register('mobile-view-search', 'section', 'mobile-view');
    const backBtn = createMinimalElement('button');
    backBtn.classList.add('mobile-view-back');
    searchView.appendChild(backBtn);
    const searchBtn = createMinimalElement('button');
    searchBtn.dataset.mobileView = 'search';
    nav.appendChild(searchBtn);
    const chips = register('mobile-filter-chips', 'div');
    const filterMenu = register('mobile-filter-menu', 'div', 'mobile-filter-menu');
    const filterPanel = register('mobile-filter-panel', 'div', 'mobile-filter-panel');
    filterMenu.appendChild(filterPanel);
    mobileShell.append(nav, discoverView, searchView, chips, filterMenu);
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
            if (sel === '.mobile-view') return [discoverView, searchView];
            if (sel === '.mobile-view-back') return [backBtn];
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

        // Mobile search -> open rating filter
        nav.dispatchEvent({ type: 'click', target: searchBtn });
        const ratingChip = chips.children.find((child) => child.dataset.filter === 'rating');
        chips.dispatchEvent({ type: 'click', target: ratingChip });
        assert.equal(filterMenu.classList.contains('active'), true);
        assert.equal(pageShell.inert, true);

        // Resize to desktop -> back -> forward must NOT lock desktop
        mediaMatches = false;
        globalThis.window.innerWidth = 1280;
        mediaListeners.forEach((fn) => fn());
        assert.equal(filterMenu.classList.contains('active'), false);
        assert.equal(pageShell.inert, false);

        host.history.back();
        host.flushBack();
        host.history.forward();
        host.flushBack(); // completes auto-skip back off the invalidated search-filter step
        syncBodyModalState();
        assert.equal(filterMenu.classList.contains('active'), false);
        assert.equal(pageShell.inert, false);

        // Resize back to mobile and press search back button -> dead filter was already skipped on forward, so 1 step returns to discover
        mediaMatches = true;
        globalThis.window.innerWidth = 390;
        mediaListeners.forEach((fn) => fn());
        backBtn.dispatchEvent({ type: 'click' });
        assert.equal(host.pendingSteps, 1);
        host.flushBack();
        assert.equal(discoverView.hidden, false);
        assert.equal(searchView.hidden, true);
    } finally {
        globalThis.document = prevDocument;
        globalThis.window = prevWindow;
        globalThis.matchMedia = prevMatchMedia;
        globalThis.requestAnimationFrame = prevRequestAnimationFrame;
    }
});

test('lexer-based checkAssetQueryVersions catches side-effect, missing entry version, string examples, and query order diffs', async () => {
    const specs = extractJavaScriptModuleSpecifiers(`
        import './js/modules/filters.js?v=old';
        import { x } from './js/modules/config.js?v=20261223a';
        const sample = "import './fake.js?v=999';";
        // import './commented.js?v=888';
        /* import('./block.js?v=777'); */
        const load = () => import( \`./share.js?v=20261223a\` );
        export { y } from './js/modules/paging.js?v=20261223a';
    `);
    assert.deepEqual(specs, [
        './js/modules/filters.js?v=old',
        './js/modules/config.js?v=20261223a',
        './share.js?v=20261223a',
        './js/modules/paging.js?v=20261223a'
    ]);

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cinescope-lexer-'));
    try {
        await mkdir(path.join(tempRoot, 'js/sub'), { recursive: true });
        await writeFile(path.join(tempRoot, 'index.html'), '<script type="module" src="app.js?v=20261223a"></script>');
        await writeFile(path.join(tempRoot, 'app.js'), `
            import './js/sub/side.js?v=20261223a';
            const doc = "import './share.js?v=ignored';";
            const loader = () => import( './share.js?v=20261223a&a=1' );
        `);
        await writeFile(path.join(tempRoot, 'share.js'), 'export const x = 1;\n');
        await writeFile(path.join(tempRoot, 'js/sub/side.js'), "import '../../share.js?v=20261223a&a=1';\n");
        assert.equal((await checkAssetQueryVersions(tempRoot)).ok, true);

        // Query order difference must fail
        await writeFile(path.join(tempRoot, 'js/sub/side.js'), "import '../../share.js?a=1&v=20261223a';\n");
        const orderReport = await checkAssetQueryVersions(tempRoot);
        assert.equal(orderReport.ok, false);
        assert.ok(orderReport.conflicts.length >= 1);

        // Missing entry version on app.js must fail directly
        await writeFile(path.join(tempRoot, 'index.html'), '<script type="module" src="app.js"></script>');
        const noEntryReport = await checkAssetQueryVersions(tempRoot);
        assert.equal(noEntryReport.ok, false);
        assert.equal(noEntryReport.entryVersion, null);

        // Hash suffix, template literal interpolation, regex literals, member .in division, and control-header regexes
        const extraSpecs = extractJavaScriptModuleSpecifiers(`
            import './js/modules/filters.js#alternate';
            const quote = /['"]/g;
            import('./share.js?v=old#other');
            const ratio = stats.in / total;
            const half = a / 2;
            const third = b / 3;
            if (ready) /['"]/.test(s);
            import('./js/modules/paging.js?v=old');
            const matches = [.../['"]/.exec(s) || []];
            import './share.js?v=old';
            const tpl = \`prefix \${stats.in / total ? (/}/.test(x) ? import('./js/modules/filters.js?v=old') : '') : ''} \${[.../['"]/.exec(s) || []] ? import('./js/modules/viewport.js?v=old') : ''} suffix\`;
        `);
        assert.deepEqual(extraSpecs, [
            './js/modules/filters.js#alternate',
            './share.js?v=old#other',
            './js/modules/paging.js?v=old',
            './share.js?v=old',
            './js/modules/filters.js?v=old',
            './js/modules/viewport.js?v=old'
        ]);

        await writeFile(path.join(tempRoot, 'index.html'), '<script type="module" src="app.js?v=20261223a"></script>');
        await writeFile(path.join(tempRoot, 'app.js'), `
            import './share.js#alternate';
            const x = \`\${import('./share.js?v=old')}\`;
        `);
        const hashTplReport = await checkAssetQueryVersions(tempRoot);
        assert.equal(hashTplReport.ok, false);
        assert.ok(hashTplReport.conflicts.length >= 1);
        assert.ok(hashTplReport.versionMismatches.length >= 1);
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});

test('local ingestCategoryData invalidates in-flight realtime/Maoyan fetch so stale response cannot overwrite local import', async () => {
    const originalFetch = globalThis.fetch;
    let resolveMaoyan;
    let markMaoyanStarted;
    const maoyanStarted = new Promise((resolve) => {
        markMaoyanStarted = resolve;
    });

    globalThis.fetch = (url) => {
        if (String(url).includes('movie_cn_complete')) {
            return Promise.resolve({
                ok: true,
                async json() {
                    return {
                        metadata: { last_updated: '2026-12-23T00:00:00.000Z' },
                        movies: [{ id: 'net-1', title: '网络片单电影', release_date: '2026-12-20' }]
                    };
                }
            });
        }
        if (String(url).includes('maoyan_box_office')) {
            return new Promise((resolve) => {
                resolveMaoyan = resolve;
                markMaoyanStarted();
            });
        }
        return Promise.resolve({ ok: false, status: 404, async json() { return {}; } });
    };

    try {
        const categoryState = {
            movie_cn: { items: [], updateDate: '', latestLoaded: false, completeLoaded: false, latestPromise: null, completePromise: null }
        };
        const networkTask = loadCategoryData('movie_cn', 'complete', categoryState, { forceRefresh: true });
        await maoyanStarted;

        ingestCategoryData(
            'movie_cn',
            { metadata: { last_updated: '2026-12-24T00:00:00.000Z' }, movies: [{ id: 'local-1', title: '本地导入电影', release_date: '2026-12-24' }] },
            'complete',
            categoryState
        );
        assert.equal(categoryState.movie_cn.items[0].title, '本地导入电影');

        resolveMaoyan({
            ok: true,
            async json() {
                return {
                    metadata: { status: 'ok', last_updated: '2026-12-23T00:00:00.000Z' },
                    movies: [{ rank: 1, movie_name: '网络片单电影', real_time_box_office: '999万' }]
                };
            }
        });
        assert.equal(await networkTask, false);
        assert.equal(categoryState.movie_cn.items[0].title, '本地导入电影');

        // Failed local import (invalid payload shape) must NOT cancel an in-flight network + Maoyan fetch
        let resolveMaoyan2;
        let markMaoyanStarted2;
        const maoyanStarted2 = new Promise((resolve) => {
            markMaoyanStarted2 = resolve;
        });
        globalThis.fetch = (url) => {
            if (String(url).includes('movie_cn_complete')) {
                return Promise.resolve({
                    ok: true,
                    async json() {
                        return {
                            metadata: { last_updated: '2026-12-23T00:00:00.000Z' },
                            movies: [{ id: 'net-2', title: '正常网络电影', release_date: '2026-12-20' }]
                        };
                    }
                });
            }
            if (String(url).includes('maoyan_box_office')) {
                return new Promise((resolve) => {
                    resolveMaoyan2 = resolve;
                    markMaoyanStarted2();
                });
            }
            return Promise.resolve({ ok: false, status: 404, async json() { return {}; } });
        };

        let syncedCount = 0;
        const intactState = {
            movie_cn: { items: [], updateDate: '', latestLoaded: false, completeLoaded: false, latestPromise: null, completePromise: null }
        };
        const intactTask = loadCategoryData('movie_cn', 'complete', intactState, {
            forceRefresh: true,
            onSync: () => { syncedCount += 1; }
        });
        await maoyanStarted2;

        // Invalid payload throws before invalidating in-flight network request
        assert.throws(() => ingestCategoryData('movie_cn', { shows: [] }, 'complete', intactState));

        resolveMaoyan2({
            ok: true,
            async json() {
                return {
                    metadata: { status: 'ok', last_updated: '2026-12-23T00:00:00.000Z' },
                    movies: [{ rank: 1, movie_name: '正常网络电影', real_time_box_office: '888万' }]
                };
            }
        });
        assert.equal(await intactTask, true);
        assert.equal(syncedCount, 1);
        assert.equal(intactState.movie_cn.items[0].title, '正常网络电影');
        assert.equal(intactState.movie_cn.items[0].boxOffice?.realTimeBoxOffice, '888万');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('share preview bfcache pagehide invalidates entry so close(dossier) succeeds and pageshow(persisted) restores preview', async () => {
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const body = createMinimalElement('body');
    const shareTrigger = createMinimalElement('button', 'share-dossier-btn');
    body.appendChild(shareTrigger);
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
        addEventListener: () => {},
        removeEventListener: () => {}
    };

    const host = createMockHistoryHost();
    const modalHistory = createModalHistory(host);
    let urlCounter = 0;
    const controller = createSharePreviewController({
        getHistory: () => modalHistory,
        createObjectUrl: () => `blob:bfcache/${++urlCounter}`,
        revokeObjectUrl: () => {},
        renderBlob: () => Promise.resolve({ size: 42 }),
        syncState: () => {},
        focus: () => {},
        trap: () => {},
        onError: () => {}
    });

    try {
        let dossierClosed = false;
        modalHistory.open('dossier', () => { dossierClosed = true; });
        controller.open({ size: 10 }, { id: 'm1', title: '缓存测试片' });
        assert.ok(body.querySelector('#share-preview'));

        // bfcache pagehide -> dispose invalidates share; close('dossier') must return true
        controller.dispose({ preserveForBfcache: true });
        assert.equal(body.querySelector('#share-preview'), null);

        // If bfcache restores via pageshow(persisted: true), preview comes back synchronously
        controller.handlePageShow({ persisted: true });
        assert.ok(body.querySelector('#share-preview'));
        await Promise.resolve();
        await Promise.resolve();

        // After another pagehide without pageshow, close('dossier') must NOT get stuck returning false
        controller.dispose({ preserveForBfcache: false });
        assert.equal(modalHistory.close('dossier'), true);
        host.flushBack();
        assert.equal(dossierClosed, true);

        // open -> back -> forward -> pagehide(persisted) during loading -> pageshow(persisted) must still restore preview
        dossierClosed = false;
        modalHistory.open('dossier', () => { dossierClosed = true; });
        controller.open({ size: 10 }, { id: 'm2', title: '前进后bfcache片' });
        modalHistory.close('share');
        host.flushBack();
        assert.equal(body.querySelector('#share-preview'), null);

        host.history.forward(); // synchronously mounts loading overlay and re-records lastItem
        assert.ok(body.querySelector('#share-preview'));
        controller.dispose({ preserveForBfcache: true }); // pagehide while loading
        assert.equal(body.querySelector('#share-preview'), null);

        controller.handlePageShow({ persisted: true }); // pageshow restores preview
        assert.ok(body.querySelector('#share-preview'));
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(body.querySelector('#share-preview')?.getAttribute('aria-busy'), null);
    } finally {
        globalThis.document = prevDocument;
        globalThis.HTMLElement = prevHTMLElement;
    }
});

test('native popstate forward/back skips invalidated entries directionally and restores subsequent valid desktop dossier', () => {
    const host = createMockHistoryHost();
    const modalHistory = createModalHistory(host);
    let searchRestores = 0;
    let filterRestores = 0;
    let dossierRestores = 0;
    let dossierCloses = 0;

    modalHistory.open('search', () => {}, () => { searchRestores += 1; });
    modalHistory.open('search-filter', () => {}, () => { filterRestores += 1; });

    // Resize to desktop invalidates search-filter
    modalHistory.invalidate('search-filter');

    // Case 1: No valid successor after invalidated search-filter -> native Back lands on search, native Forward skips back to search
    host.history.back();
    host.flushBack();
    assert.equal(filterRestores, 0);
    assert.equal(host.index, 1);

    host.history.forward();
    host.flushBack();
    assert.equal(filterRestores, 0);
    assert.equal(searchRestores, 0);
    assert.equal(modalHistory.isTop('search-filter'), false);
    assert.equal(modalHistory.isTop('search'), true);
    assert.equal(host.index, 1);

    // Case 2: search -> filter -> resize invalidates filter -> open desktop dossier -> native Back -> native Forward restores dossier
    const host2 = createMockHistoryHost();
    const modalHistory2 = createModalHistory(host2);
    let filterRestores2 = 0;
    modalHistory2.open('search', () => {}, () => {});
    modalHistory2.open('search-filter', () => {}, () => { filterRestores2 += 1; });
    modalHistory2.invalidate('search-filter');
    modalHistory2.open('dossier', () => { dossierCloses += 1; }, () => { dossierRestores += 1; });
    assert.equal(host2.index, 3);

    // Native Back from dossier (3 -> 2 invalidated -> auto-skip back to 1 search)
    host2.history.back();
    host2.flushBack();
    host2.flushBack();
    assert.equal(dossierCloses, 1);
    assert.equal(filterRestores2, 0);
    assert.equal(modalHistory2.isTop('search'), true);
    assert.equal(host2.index, 1);

    // Native Forward from search (1 -> 2 invalidated -> auto-skip forward to 3 dossier!)
    host2.history.forward();
    assert.equal(filterRestores2, 0);
    assert.equal(dossierRestores, 1);
    assert.equal(modalHistory2.isTop('dossier'), true);
    assert.equal(host2.index, 3);

    // Case 3: search -> filter -> invalidate -> dossier (scrollTop=340) -> trailer -> back must keep dossier intact without re-rendering
    const host3 = createMockHistoryHost();
    const modalHistory3 = createModalHistory(host3);
    let dossierScrollTop = 340;
    let dossierCloses3 = 0;
    let dossierRestores3 = 0;
    let trailerCloses3 = 0;
    modalHistory3.open('search', () => {}, () => {});
    modalHistory3.open('search-filter', () => {}, () => {});
    modalHistory3.invalidate('search-filter');
    modalHistory3.open(
        'dossier',
        () => {
            dossierCloses3 += 1;
            dossierScrollTop = 0;
        },
        () => {
            dossierRestores3 += 1;
            dossierScrollTop = 0;
        }
    );
    modalHistory3.open('trailer', () => { trailerCloses3 += 1; }, () => {});
    assert.equal(host3.index, 4);

    assert.equal(modalHistory3.close('trailer'), true);
    host3.flushBack();
    assert.equal(trailerCloses3, 1);
    assert.equal(dossierCloses3, 0);
    assert.equal(dossierRestores3, 0);
    assert.equal(dossierScrollTop, 340);
    assert.equal(modalHistory3.isTop('dossier'), true);
    assert.equal(host3.index, 3);
});
