import test from 'node:test';
import assert from 'node:assert/strict';

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    backfillFromExistingItems,
    buildCategoryData,
    createDoubanLookup,
    dedupeByNameAndYear,
    extractSubjectDate,
    fetchAllCollectionItems,
    fetchDoubanUserStatuses,
    fetchPosterWithSafeRedirects,
    fetchTmdbDetail,
    findDoubanMatch,
    isAllowedPosterUrl,
    isExplicitEmptyDoubanPeopleHtml,
    isSuspiciousDoubanPeopleHtml,
    isValidPosterBuffer,
    isValidTmdbDetailMatch,
    materializePoster,
    mergeTmdbFallbackIntoItem,
    normalizeDoubanTvEntry,
    parseDoubanPeoplePage,
    pickBestTmdbSearchResult,
    readResponseBufferWithLimit,
    resolveCategoryPayloadsWithPairFallback,
    sanitizePosterUrl,
    selectLatestItems
} from '../scripts/generate_douban_catalog.mjs';
import { applyCatalogTrailers } from '../scripts/catalog/trailers.mjs';
import { resolveStableIdConflicts } from '../scripts/lib/catalog-dedupe.mjs';

const NOW = new Date('2026-12-24T00:00:00Z');

function createTvItem(date, name) {
    return {
        id: `${name}-${date}`,
        name,
        first_air_date: date
    };
}

test('selectLatestItems returns all current-quarter items for quarter-based latest specs', () => {
    const items = [
        createTvItem('2026-06-20', '六月剧'),
        createTvItem('2026-05-10', '五月剧'),
        createTvItem('2026-04-01', '四月剧'),
        createTvItem('2026-03-31', '三月剧'),
        createTvItem('2026-02-01', '二月剧')
    ];

    const selected = selectLatestItems(
        {
            id: 'tv_cn',
            kind: 'tv',
            latestCount: 18,
            latestSelectionMode: 'current_quarter_all'
        },
        items,
        new Date('2026-05-09T12:00:00+08:00')
    );

    assert.deepEqual(selected.map((item) => item.name), ['六月剧', '五月剧', '四月剧']);
});

test('selectLatestItems falls back to latestCount when quarter has no items', () => {
    const items = [
        createTvItem('2026-03-31', '三月剧'),
        createTvItem('2026-02-01', '二月剧'),
        createTvItem('2026-01-01', '一月剧')
    ];

    const selected = selectLatestItems(
        {
            id: 'tv_jp',
            kind: 'tv',
            latestCount: 2,
            latestSelectionMode: 'current_quarter_all'
        },
        items,
        new Date('2026-05-09T12:00:00+08:00')
    );

    assert.deepEqual(selected.map((item) => item.name), ['三月剧', '二月剧']);
});

test('selectLatestItems keeps latestWindowDays behavior for window-based latest specs', () => {
    const items = [
        createTvItem('2026-07-01', '七月剧'),
        createTvItem('2026-06-15', '六月剧'),
        createTvItem('2026-05-20', '五月剧'),
        createTvItem('2026-02-01', '二月剧')
    ];

    const selected = selectLatestItems(
        {
            id: 'tv_jp',
            kind: 'tv',
            latestCount: 3,
            latestWindowDays: 60
        },
        items,
        new Date('2026-05-09T12:00:00+08:00')
    );

    assert.deepEqual(selected.map((item) => item.name), ['七月剧', '六月剧', '五月剧']);
});

test('extractSubjectDate and normalizeDoubanTvEntry reject placeholder future dates and avoid false ended state', () => {
    assert.equal(extractSubjectDate([], '2030', null, { now: NOW }), null);
    assert.equal(extractSubjectDate([], '2029', null, { now: NOW }), null);
    assert.equal(extractSubjectDate(['2027-02-06(中国大陆)'], '2027', null, { now: NOW }), '2027-02-06');
    assert.equal(extractSubjectDate(['2026-02-30'], '', null, { now: NOW }), null);

    // 占位远期剧在归一化阶段（海报下载前）即返回 null。
    assert.equal(
        normalizeDoubanTvEntry({ id: 35736156, title: '咸鱼飞升', year: '2030' }, null, { minDate: '2020-01-01', now: NOW }),
        null
    );

    // 未知连载状态不强行合成 in_production: false。
    const unknownStatusShow = normalizeDoubanTvEntry(
        { id: 1001, title: '待播剧', year: '2027' },
        { pubdate: ['2027-02-06'], episodes_info: '' },
        { minDate: '2020-01-01', now: NOW }
    );
    assert.equal(unknownStatusShow.in_production, null);

    const finishedShow = normalizeDoubanTvEntry(
        { id: 1002, title: '完结剧', year: '2026' },
        { pubdate: ['2026-01-10'], episodes_info: '24集全' },
        { minDate: '2020-01-01', now: NOW }
    );
    assert.equal(finishedShow.in_production, false);
});

test('backfillFromExistingItems preserves valid 2020 archive items and drops placeholder future items', () => {
    const existing = [
        { id: 1, name: '2020老剧', first_air_date: '2020-05-01', seasons: [{ douban_link_google: 'https://movie.douban.com/subject/1/' }] },
        { id: 2, name: '咸鱼飞升', first_air_date: '2030-01-01', seasons: [{ douban_link_google: 'https://movie.douban.com/subject/2/' }] },
        { id: 3, name: '近期待播', first_air_date: '2027-02-06', seasons: [{ douban_link_google: 'https://movie.douban.com/subject/3/' }] }
    ];
    const result = backfillFromExistingItems('tv', [], existing, { minDate: '2020-01-01', now: NOW });
    assert.deepEqual(result.map((item) => item.id), [3, 1]);
});

test('resolveCategoryPayloadsWithPairFallback keeps paired snapshot and recomputes report', () => {
    const spec = { id: 'tv_cn', kind: 'tv', minDate: '2020-01-01' };
    const prevLatest = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [{ id: 1, name: '旧剧', first_air_date: '2026-01-01', seasons: [{ season_number: 1, air_date: '2026-01-01' }] }]
    };
    const prevComplete = {
        metadata: { total_items: 2, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [
            { id: 1, name: '旧剧', first_air_date: '2026-01-01', seasons: [{ season_number: 1, air_date: '2026-01-01' }] },
            { id: 2, name: '旧剧二', first_air_date: '2025-06-01', seasons: [{ season_number: 1, air_date: '2025-06-01' }] }
        ]
    };
    const resolved = resolveCategoryPayloadsWithPairFallback(
        spec,
        {
            freshSourceCount: 0,
            latestPayload: { shows: [] },
            completePayload: { shows: [] },
            fallbackSummary: { total: 1, byStatus: [['503', 1]], sampleIds: ['1'] },
            report: { counts: { latest: 0, complete: 0 } }
        },
        prevLatest,
        prevComplete,
        { minDate: '2020-01-01', now: NOW }
    );
    assert.equal(resolved.latestPayload.shows.length, 1);
    assert.equal(resolved.completePayload.shows.length, 2);
    assert.equal(resolved.latestPayload.metadata.last_updated, '2026-12-20T00:00:00.000Z');
    assert.equal(resolved.report.counts.latest, 1);
    assert.equal(resolved.report.counts.complete, 2);
    assert.equal(resolved.report.quality.total_items, 2);
    assert.equal(resolved.report.fallback_summary.preserved_previous_snapshot, true);
    assert.match(resolved.warning, /preserved paired previous snapshot/);
});

test('buildCategoryData reports freshSourceCount=0 on empty upstream and pair fallback rejects missing or dirty snapshot pairs', async () => {
    const spec = {
        id: 'tv_cn',
        kind: 'tv',
        label: '国产剧',
        minDate: '2020-01-01',
        latestCount: 10,
        doubanSources: [{ slug: 'tv_domestic', totalLimit: 10 }]
    };
    const cleanOldShow = {
        id: 1,
        name: '健康旧剧',
        first_air_date: '2026-01-15',
        last_air_date: '2026-01-15',
        seasons: [{ season_number: 1, id: 1, air_date: '2026-01-15' }]
    };
    const prevLatest = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [cleanOldShow]
    };
    const prevComplete = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [cleanOldShow]
    };

    const emptyResult = await buildCategoryData(spec, null, prevComplete, NOW, {
        tmdbEnabled: false,
        fetchAllCollectionItemsImpl: async () => []
    });
    assert.equal(emptyResult.freshSourceCount, 0);
    assert.equal(emptyResult.completePayload.shows.length, 0);

    // 合格旧对可保留（含原 last_updated）并重算报告。
    const preserved = resolveCategoryPayloadsWithPairFallback(
        spec,
        emptyResult,
        prevLatest,
        prevComplete,
        { minDate: '2020-01-01', now: NOW }
    );
    assert.equal(preserved.completePayload.shows[0].id, 1);
    assert.equal(preserved.completePayload.metadata.last_updated, '2026-12-20T00:00:00.000Z');
    assert.equal(preserved.report.counts.complete, 1);

    // 缺一侧快照直接抛错。
    assert.throws(
        () =>
            resolveCategoryPayloadsWithPairFallback(
                spec,
                emptyResult,
                null,
                prevComplete,
                { minDate: '2020-01-01', now: NOW }
            ),
        /no valid paired previous snapshot/
    );

    // 旧对含 2030-01-01 占位日期直接抛错，不复活脏快照。
    const dirtyComplete = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [{
            id: 2,
            name: '脏旧剧',
            first_air_date: '2026-01-15',
            last_air_date: '2030-01-01',
            seasons: [{ season_number: 1, id: 2, air_date: '2026-01-15' }]
        }]
    };
    assert.throws(
        () =>
            resolveCategoryPayloadsWithPairFallback(
                spec,
                emptyResult,
                prevLatest,
                dirtyComplete,
                { minDate: '2020-01-01', now: NOW }
            ),
        /previous snapshot pair is invalid/
    );
});

test('backfillFromExistingItems rejects dirty historical TV items, prevents bare-id/identity collisions, locks name and season identity', () => {
    const dirtyAndClean = [
        {
            id: 10,
            name: '主日期合法但last_air脏',
            first_air_date: '2025-05-01',
            last_air_date: '2030-01-01',
            seasons: [{ season_number: 1, id: 10, air_date: '2025-05-01' }]
        },
        {
            id: 11,
            name: '非首季占位脏剧',
            first_air_date: '2025-05-01',
            seasons: [
                { season_number: 1, id: 11, air_date: '2025-05-01' },
                { season_number: 2, id: 1102, air_date: '2030-01-01' }
            ]
        },
        {
            id: 12,
            tmdb_id: 500,
            name: '权威旧剧名',
            first_air_date: '2025-06-01',
            seasons: [
                {
                    season_number: 1,
                    id: 1201,
                    air_date: '2025-06-01',
                    douban_link_google: 'https://movie.douban.com/subject/120001/',
                    douban_link_verified: true,
                    douban_rating: '8.8'
                }
            ]
        }
    ];
    const incomingTv = [
        {
            id: 500,
            tmdb_id: 500,
            name: 'TMDB异译名',
            first_air_date: '2025-06-01',
            seasons: [
                {
                    season_number: 1,
                    id: 1201,
                    air_date: '2025-09-09',
                    douban_link_google: null,
                    douban_link_verified: false,
                    douban_rating: null
                }
            ]
        }
    ];
    const backfilledTv = backfillFromExistingItems('tv', incomingTv, dirtyAndClean, { minDate: '2020-01-01', now: NOW });
    assert.deepEqual(backfilledTv.map((item) => item.id), [12]);
    assert.equal(backfilledTv[0].name, '权威旧剧名');
    assert.equal(backfilledTv[0].seasons[0].id, 1201);
    assert.equal(backfilledTv[0].seasons[0].air_date, '2025-09-09');
    assert.equal(backfilledTv[0].seasons[0].douban_link_google, 'https://movie.douban.com/subject/120001/');
    assert.equal(backfilledTv[0].seasons[0].douban_link_verified, true);
    assert.equal(backfilledTv[0].seasons[0].douban_rating, '8.8');

    // 电影：无链 id=tmdb_id=100 不得误匹配旧片已核验 subject=100/tmdb_id=200；
    // 旧已验证豆瓣条目保留并交由 resolveStableIdConflicts 统一解冲，绝不丢失旧豆瓣行。
    const oldMovies = [
        {
            id: 100,
            tmdb_id: 200,
            title: '旧豆瓣片100',
            release_date: '2026-01-01',
            douban_link_google: 'https://movie.douban.com/subject/100/',
            douban_link_verified: true,
            douban_rating: '9.1'
        }
    ];
    const newMovies = [
        {
            id: 100,
            tmdb_id: 100,
            title: '新TMDB同号片',
            release_date: '2026-02-02',
            douban_link_google: 'https://evil.example/subject/100/',
            douban_link_verified: false,
            douban_rating: null
        }
    ];
    const backfilledMovies = backfillFromExistingItems('movie', newMovies, oldMovies, { minDate: '2020-01-01', now: NOW });
    assert.equal(backfilledMovies.length, 2);
    const resolvedMovies = resolveStableIdConflicts('movie', backfilledMovies);
    const preservedDouban = resolvedMovies.find((item) => item.title === '旧豆瓣片100');
    const shiftedTmdb = resolvedMovies.find((item) => item.title === '新TMDB同号片');
    assert.equal(preservedDouban.id, 100);
    assert.equal(preservedDouban.douban_link_verified, true);
    assert.equal(preservedDouban.douban_rating, '9.1');
    assert.notEqual(shiftedTmdb.id, 100);
    assert.equal(shiftedTmdb.tmdb_id, 100);
    assert.equal(shiftedTmdb.douban_link_verified, false);
    assert.equal(shiftedTmdb.douban_rating, null);
    assert.equal(new Set(resolvedMovies.map((item) => String(item.id))).size, 2);
});

test('findDoubanMatch rejects large year mismatch and TMDB fallback avoids wrong title or id overwrite', () => {
    const lookup = createDoubanLookup('tv', [
        { id: 1, name: '同名剧', first_air_date: '2020-01-01', seasons: [{}] }
    ]);
    assert.equal(findDoubanMatch('tv', lookup, { title: '同名剧', date: '2026-05-01' }), null);
    assert.equal(findDoubanMatch('tv', lookup, { title: '同名剧', date: '2021-05-01' }).id, 1);

    assert.equal(
        pickBestTmdbSearchResult([{ id: 9, name: '完全不同', first_air_date: '2026-01-01', popularity: 999 }], '目标剧名', '', '2026'),
        null
    );
    const merged = mergeTmdbFallbackIntoItem(
        'tv',
        { id: 35736156, name: '原剧名', overview: '', seasons: [{}] },
        { id: 777, name: 'TMDB译名', overview: '简介内容', poster_path: '/abc.jpg' }
    );
    assert.equal(merged.id, 35736156);
    assert.equal(merged.name, '原剧名');
    assert.equal(merged.tmdb_id, 777);
    assert.equal(merged.overview, '简介内容');
});

test('fetchDoubanUserStatuses detects suspicious pages and aborts instead of returning partial snapshot', async () => {
    assert.equal(isSuspiciousDoubanPeopleHtml('<html><title>登录豆瓣</title></html>'), true);
    assert.equal(isSuspiciousDoubanPeopleHtml('<div>检测到有异常请求</div>'), true);
    assert.equal(isSuspiciousDoubanPeopleHtml('<div>0部</div>'), false);

    await assert.rejects(
        () =>
            fetchDoubanUserStatuses('lrwei91', {
                sleepImpl: async () => {},
                fetchHtmlImpl: async (url) => {
                    if (url.includes('/wish')) {
                        return '<div class="item comment-item"><a href="https://movie.douban.com/subject/123/">x</a><span class="date">2026-01-01</span></div></div>';
                    }
                    throw new Error('HTTP 403');
                }
            }),
        /403/
    );
});

test('dedupeByNameAndYear buckets by date and poster validators enforce host and magic bytes', () => {
    const deduped = dedupeByNameAndYear('movie', [
        { id: 1, title: '片名', release_date: '2026-05-01' },
        {
            id: 2,
            title: '片名',
            release_date: '2026-05-01',
            douban_link_google: 'https://movie.douban.com/subject/2/',
            douban_link_verified: true
        },
        { id: 3, title: '片名', release_date: '2026-05-02' }
    ]);
    assert.deepEqual(deduped.map((item) => item.id), [2, 3]);
    // 未核验链接不得在同名同日去重中凭链接加分胜出。
    const unverifiedDeduped = dedupeByNameAndYear('movie', [
        { id: 1, title: '片名', release_date: '2026-05-01' },
        { id: 2, title: '片名', release_date: '2026-05-01', douban_link_google: 'https://movie.douban.com/subject/2/' }
    ]);
    assert.deepEqual(unverifiedDeduped.map((item) => item.id), [1]);
    assert.equal(isAllowedPosterUrl('https://img9.doubanio.com/a.jpg'), true);
    assert.equal(isAllowedPosterUrl('https://image.tmdb.org/t/p/w500/a.jpg'), true);
    assert.equal(isAllowedPosterUrl('https://evil.example.com/a.jpg'), false);
    assert.equal(isValidPosterBuffer(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 1)])), true);
    assert.equal(isValidPosterBuffer(Buffer.from('<html>blocked</html>')), false);
});

test('fetchDoubanUserStatuses and parser handle pagination traps, empty markers, and duplicate pages strictly', async () => {
    assert.equal(isExplicitEmptyDoubanPeopleHtml('<div>共 10部</div>'), false);
    assert.equal(isExplicitEmptyDoubanPeopleHtml('<div>共 0部</div>'), true);
    assert.equal(isExplicitEmptyDoubanPeopleHtml('<div>还没有想看</div>'), true);

    const disabledNextHtml = `
        <div class="item comment-item"><a href="https://movie.douban.com/subject/123/">x</a><span class="date">2026-01-01</span></div></div>
        <div class="paginator"><span class="next">后页&gt;</span></div>
        <a href="?start=15">页脚链接</a>
    `;
    assert.equal(parseDoubanPeoplePage(disabledNextHtml, 'wishlist').hasNextPage, false);

    const activeNextHtml = `
        <div class="item comment-item"><a href="https://movie.douban.com/subject/123/">x</a><span class="date">2026-01-01</span></div></div>
        <div class="paginator"><span class="next"><a href="?start=1">后页&gt;</a></span></div>
    `;
    assert.equal(parseDoubanPeoplePage(activeNextHtml, 'wishlist').hasNextPage, true);

    // wish 第 1 页有后页而第 2 页返回非空异常 HTML 必须抛错。
    await assert.rejects(
        () =>
            fetchDoubanUserStatuses('lrwei91', {
                sleepImpl: async () => {},
                fetchHtmlImpl: async (url) => {
                    if (url.includes('/wish') && url.includes('start=0')) return activeNextHtml;
                    if (url.includes('/wish')) return '<html><div>unexpected empty markup 0部</div></html>';
                    return '<div>还没有标记</div>';
                }
            }),
        /Truncated Douban people pagination/
    );

    // 重复页指纹抛错。
    await assert.rejects(
        () =>
            fetchDoubanUserStatuses('lrwei91', {
                sleepImpl: async () => {},
                fetchHtmlImpl: async (url) => {
                    if (url.includes('/wish')) return activeNextHtml;
                    return '<div>还没有标记</div>';
                }
            }),
        /Duplicate Douban people page/
    );
});

test('poster redirect/stream guards reject cross-host 302, oversized streams, and clear disallowed URLs in buildCategoryData', async (t) => {
    // 1. 首跳允许域 -> 次跳外域 302 必须拦截。
    let redirectCalls = 0;
    await assert.rejects(
        () =>
            fetchPosterWithSafeRedirects('https://img9.doubanio.com/a.jpg', {
                fetchRawImpl: async () => {
                    redirectCalls += 1;
                    return {
                        ok: false,
                        status: 302,
                        headers: new Headers({ location: 'https://evil.example/b.jpg' }),
                        body: { cancel: async () => {} }
                    };
                }
            }),
        /Disallowed poster URL host/
    );
    assert.equal(redirectCalls, 1);
    assert.equal(isAllowedPosterUrl('https://img9.doubanio.com:8443/a.jpg'), false);
    assert.equal(isAllowedPosterUrl('https://user:pass@img9.doubanio.com/a.jpg'), false);

    // 2. Content-Length 超限与流式超限均中止并取消流。
    let headerCancelled = false;
    await assert.rejects(
        () =>
            readResponseBufferWithLimit({
                headers: new Headers({ 'content-length': String(10 * 1024 * 1024 + 10) }),
                body: { cancel: async () => { headerCancelled = true; } }
            }),
        /size limit/
    );
    assert.equal(headerCancelled, true);

    let streamCancelled = false;
    let emitted = 0;
    await assert.rejects(
        () =>
            readResponseBufferWithLimit({
                headers: new Headers(),
                body: {
                    getReader() {
                        return {
                            async read() {
                                emitted += 1;
                                if (emitted <= 3) {
                                    return { done: false, value: new Uint8Array(4 * 1024 * 1024) };
                                }
                                return { done: true, value: undefined };
                            },
                            async cancel() { streamCancelled = true; },
                            releaseLock() {}
                        };
                    }
                }
            }),
        /size limit/
    );
    assert.equal(streamCancelled, true);

    // 3. materializePoster 拒绝外域 URL 返回 null；buildCategoryData 同步清空顶层与首季 poster_path。
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'cinescope-poster-guard-'));
    t.after(() => rm(tmpRoot, { recursive: true, force: true }));
    assert.equal(
        await materializePoster('tv_cn', '123', 'https://evil.example/poster.jpg', {
            rootDir: tmpRoot,
            outputRoot: tmpRoot,
            skipDownloads: true
        }),
        null
    );

    const spec = {
        id: 'tv_cn',
        kind: 'tv',
        label: '国产剧',
        minDate: '2020-01-01',
        latestCount: 10,
        doubanSources: [{ slug: 'tv_domestic', totalLimit: 10 }]
    };
    const res = await buildCategoryData(spec, null, null, NOW, {
        tmdbEnabled: false,
        fetchAllCollectionItemsImpl: async () => [{ id: 12345, title: '外域海报测试剧', year: '2026' }],
        fetchDoubanSubjectDetailImpl: async () => ({
            id: '12345',
            title: '外域海报测试剧',
            pubdate: ['2026-06-01'],
            cover: { image: { large: { url: 'https://evil.example/bad.jpg' } } }
        }),
        materializePosterImpl: async () => null
    });
    assert.equal(res.completePayload.shows[0].poster_path, null);
    assert.equal(res.completePayload.shows[0].seasons[0].poster_path, null);
});

test('fetchAllCollectionItems, fetchTmdbDetail, and isValidTmdbDetailMatch reject bad payloads and mismatched ids', async () => {
    await assert.rejects(
        () =>
            fetchAllCollectionItems('bad_slug', 50, {
                fetchJsonImpl: async () => ({ message: 'blocked' }),
                useCache: false
            }),
        /Douban collection returned error payload/
    );

    await assert.rejects(
        () =>
            fetchAllCollectionItems('truncated_slug', 50, {
                fetchJsonImpl: async () => ({ total: 10, subject_collection_items: [] }),
                useCache: false
            }),
        /Incomplete Douban collection pagination/
    );

    // 失败时剔除 Promise 缓存，下次调用重新请求。
    let colCalls = 0;
    await assert.rejects(
        () =>
            fetchAllCollectionItems('retry_col_unique', 10, {
                fetchJsonImpl: async () => {
                    colCalls += 1;
                    throw new Error('boom');
                },
                useCache: true
            }),
        /boom/
    );
    const recoveredCol = await fetchAllCollectionItems('retry_col_unique', 10, {
        fetchJsonImpl: async () => {
            colCalls += 1;
            return { total: 1, subject_collection_items: [{ id: 1, title: 'ok' }] };
        },
        useCache: true
    });
    assert.equal(colCalls, 2);
    assert.equal(recoveredCol.length, 1);

    await assert.rejects(
        () =>
            fetchTmdbDetail('/tv', 123, {
                fetchTmdbJsonImpl: async () => ({ id: 999, name: 'wrong' }),
                useCache: false
            }),
        /TMDB detail id mismatch/
    );

    assert.equal(
        isValidTmdbDetailMatch(
            { id: 123, name: '正确剧名', first_air_date: '2026-05-01' },
            { title: '正确剧名', date: '2026-05-01', expectedId: 123 }
        ),
        true
    );
    assert.equal(
        isValidTmdbDetailMatch(
            { id: 456, name: '正确剧名', first_air_date: '2026-05-01' },
            { title: '正确剧名', date: '2026-05-01', expectedId: 123 }
        ),
        false
    );
    assert.equal(
        isValidTmdbDetailMatch(
            { id: 123, name: '完全不同', first_air_date: '2026-05-01' },
            { title: '正确剧名', date: '2026-05-01', expectedId: 123 }
        ),
        false
    );
    assert.equal(
        isValidTmdbDetailMatch(
            { id: 123, name: '正确剧名', first_air_date: '2020-05-01' },
            { title: '正确剧名', date: '2026-05-01', expectedId: 123 }
        ),
        false
    );
});

test('round 3 integration: filtered-empty fresh source triggers fallback and pair validation checks calendar, totals, uniqueness, subset', async () => {
    const spec = {
        id: 'tv_cn',
        kind: 'tv',
        label: '国产剧',
        minDate: '2020-01-01',
        latestCount: 10,
        doubanSources: [{ slug: 'tv_domestic', totalLimit: 10 }],
        tmdb: { discoverPath: '/discover/tv' },
        includeCatalogItem: (item) => item.type !== 'Reality'
    };
    const oldShow = {
        id: 1,
        name: '健康国产剧',
        first_air_date: '2026-02-01',
        last_air_date: '2026-02-01',
        seasons: [{ season_number: 1, id: 1, air_date: '2026-02-01' }]
    };
    const validPrevLatest = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [oldShow]
    };
    const validPrevComplete = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [oldShow]
    };

    // 1. 仅返回一条会被 includeCatalogItem 过滤掉的 TMDB 真人秀 -> freshSourceCount 必须为 0 并保留旧对。
    const realityOnlyResult = await buildCategoryData(spec, null, validPrevComplete, NOW, {
        tmdbEnabled: true,
        fetchAllCollectionItemsImpl: async () => [],
        buildTmdbItemsImpl: async () => [{
            id: 999,
            name: '真人秀节目',
            type: 'Reality',
            first_air_date: '2026-05-01',
            seasons: [{ season_number: 1, id: 999, air_date: '2026-05-01' }]
        }]
    });
    assert.equal(realityOnlyResult.freshSourceCount, 0);
    const preserved = resolveCategoryPayloadsWithPairFallback(
        spec,
        realityOnlyResult,
        validPrevLatest,
        validPrevComplete,
        { minDate: '2020-01-01', now: NOW }
    );
    assert.ok(preserved.warning);
    assert.equal(preserved.latestPayload.metadata.last_updated, '2026-12-20T00:00:00.000Z');

    // 2. 旧对校验：非法日历时间、total_items 不符、重复 ID、latest 不属于 complete 均抛错。
    const badCalendarLatest = {
        metadata: { total_items: 1, last_updated: '2026-02-30T00:00:00.000Z' },
        shows: [oldShow]
    };
    assert.throws(
        () => resolveCategoryPayloadsWithPairFallback(spec, realityOnlyResult, badCalendarLatest, validPrevComplete, { minDate: '2020-01-01', now: NOW }),
        /timestamps=false/
    );
    const badTotalComplete = {
        metadata: { total_items: 99, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [oldShow]
    };
    assert.throws(
        () => resolveCategoryPayloadsWithPairFallback(spec, realityOnlyResult, validPrevLatest, badTotalComplete, { minDate: '2020-01-01', now: NOW }),
        /totals=false/
    );
    const dupIdComplete = {
        metadata: { total_items: 2, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [oldShow, { ...oldShow }]
    };
    assert.throws(
        () => resolveCategoryPayloadsWithPairFallback(spec, realityOnlyResult, validPrevLatest, dupIdComplete, { minDate: '2020-01-01', now: NOW }),
        /completeIds=false/
    );
    const orphanLatest = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [{ ...oldShow, id: 888 }]
    };
    assert.throws(
        () => resolveCategoryPayloadsWithPairFallback(spec, realityOnlyResult, orphanLatest, validPrevComplete, { minDate: '2020-01-01', now: NOW }),
        /subset=false/
    );
});

test('round 3 integration: Douban people pagination handles attributed paginator, nextStart mismatch, and nonzero total vs empty comment', async () => {
    const pagerHtml = `
        <h1>想看(2部)</h1>
        <div class="item comment-item"><a href="https://movie.douban.com/subject/111/">x</a><span class="date">2026-01-01</span></div></div>
        <div class="paginator" id="pager"><span class="next"><a href="?start=1&amp;sort=time">后页&gt;</a></span></div>
    `;
    const parsed = parseDoubanPeoplePage(pagerHtml, 'wishlist');
    assert.equal(parsed.hasNextPage, true);
    assert.equal(parsed.nextStart, 1);
    assert.equal(parsed.reportedTotal, 2);

    // 声明想看(10部) + 暂无评论绝不得误判为空态。
    assert.equal(isExplicitEmptyDoubanPeopleHtml('<h1>想看(10部)</h1><div class="article"><p>暂无评论</p></div>'), false);

    // 只解析出 1 张卡而 next 指向 start=15 必须抛错拒写残缺快照。
    const skippedCardHtml = `
        <h1>想看(16部)</h1>
        <div class="item comment-item"><a href="https://movie.douban.com/subject/111/">x</a><span class="date">2026-01-01</span></div></div>
        <div class="paginator" id="pager"><span class="next"><a href="?start=15">后页&gt;</a></span></div>
    `;
    await assert.rejects(
        () =>
            fetchDoubanUserStatuses('lrwei91', {
                sleepImpl: async () => {},
                fetchHtmlImpl: async (url) => {
                    if (url.includes('/wish')) return skippedCardHtml;
                    return '<div>还没有标记</div>';
                }
            }),
        /Partial Douban people page parsed/
    );

    // 正常翻页（带 id="pager" 属性的 paginator）读取全部页。
    const statuses = await fetchDoubanUserStatuses('lrwei91', {
        sleepImpl: async () => {},
        fetchHtmlImpl: async (url) => {
            if (url.includes('/wish') && url.includes('start=0')) return pagerHtml;
            if (url.includes('/wish') && url.includes('start=1')) {
                return `
                    <h1>想看(2部)</h1>
                    <div class="item comment-item"><a href="https://movie.douban.com/subject/222/">y</a><span class="date">2026-01-02</span></div></div>
                    <div class="paginator" id="pager"><span class="next">后页&gt;</span></div>
                `;
            }
            return '<div>还没有标记</div>';
        }
    });
    assert.deepEqual(Object.keys(statuses).sort(), ['111', '222']);
});

test('round 3 integration: coherent douban ratings, string "false", season id preservation with exact date correction, poster trimming, and unique IDs', async () => {
    // 1. 同一电影（同 tmdb_id）中，字符串 "false" 与未核验新评分 9.9 绝不覆写已核验旧评分 8.5；
    //    且未匹配旧记录时字符串 "false" 也会被规范化为布尔 false。
    const oldMovie = {
        id: 700,
        tmdb_id: 7000,
        title: '老电影',
        release_date: '2026-03-01',
        douban_link_google: 'https://movie.douban.com/subject/700/',
        douban_link_verified: true,
        douban_rating: '8.5',
        rating_count: 2500
    };
    const newUnverifiedMovie = {
        id: 700,
        tmdb_id: 7000,
        title: '老电影',
        release_date: '2026-03-01',
        douban_link_google: 'https://movie.douban.com/subject/700/',
        douban_link_verified: 'false',
        douban_rating: '9.9',
        rating_count: 1
    };
    const coherentRes = backfillFromExistingItems('movie', [newUnverifiedMovie], [oldMovie], { minDate: '2020-01-01', now: NOW });
    assert.equal(coherentRes[0].douban_link_verified, true);
    assert.equal(coherentRes[0].douban_rating, '8.5');
    assert.equal(coherentRes[0].rating_count, 2500);

    const unmatchedStringFalse = backfillFromExistingItems(
        'movie',
        [{ id: 701, title: '未匹配新片', release_date: '2026-04-01', douban_link_verified: 'false' }],
        [oldMovie],
        { minDate: '2020-01-01', now: NOW }
    );
    assert.strictEqual(unmatchedStringFalse[0].douban_link_verified, false);

    // 2. TV discover 首季保留既有豆瓣季 ID（300451 != TMDB 剧 ID 777），并允许可靠精确新日期 2027-02-06 纠正旧 2027-01-01。
    const oldTv = {
        id: 333,
        tmdb_id: 777,
        name: '疾风劲草',
        first_air_date: '2027-01-01',
        last_air_date: '2027-01-01',
        seasons: [{
            season_number: 1,
            id: 300451,
            air_date: '2027-01-01',
            douban_link_google: 'https://movie.douban.com/subject/37463990/',
            douban_link_verified: true,
            douban_rating: '8.3'
        }]
    };
    const discoverTv = {
        id: 777,
        tmdb_id: 777,
        name: 'TMDB译名',
        first_air_date: '2027-02-06',
        last_air_date: '2027-02-06',
        poster_path: ' //example.invalid/not.jpg ',
        seasons: [{
            season_number: 1,
            id: 777,
            air_date: '2027-02-06',
            poster_path: ' https://evil.example/a.jpg ',
            douban_link_google: null,
            douban_link_verified: false,
            douban_rating: null
        }]
    };
    const mergedTv = backfillFromExistingItems('tv', [discoverTv], [oldTv], { minDate: '2020-01-01', now: NOW });
    assert.equal(mergedTv[0].id, 333);
    assert.equal(mergedTv[0].name, '疾风劲草');
    assert.equal(mergedTv[0].seasons[0].id, 300451);
    assert.equal(mergedTv[0].seasons[0].air_date, '2027-02-06');
    assert.equal(mergedTv[0].poster_path, null);
    assert.equal(mergedTv[0].seasons[0].poster_path, null);

    // 3. 协议相对与前置空格海报 URL 预规范化清洗。
    assert.equal(sanitizePosterUrl(' //example.invalid/not.jpg '), null);
    assert.equal(sanitizePosterUrl('  https://evil.example/bad.jpg'), null);
    assert.equal(sanitizePosterUrl('  /tmdbPoster.jpg  '), '/tmdbPoster.jpg');
    assert.equal(sanitizePosterUrl('  https://img9.doubanio.com/ok.jpg  '), 'https://img9.doubanio.com/ok.jpg');
    assert.equal(sanitizePosterUrl('posters/douban/tv_cn/1.jpg'), 'posters/douban/tv_cn/1.jpg');

    // 4. buildCategoryData 遇到同号异片冲突输出唯一 ID，并记录首次 403 无缓存到 fallback_summary（含 sampleIdsByStatus）。
    const spec = {
        id: 'movie_cn',
        kind: 'movie',
        label: '院线电影',
        minDate: '2020-01-01',
        latestCount: 10,
        doubanSources: [{ slug: 'movie_showing', totalLimit: 10 }],
        tmdb: { discoverPath: '/discover/movie' }
    };
    const buildRes = await buildCategoryData(spec, null, null, NOW, {
        tmdbEnabled: true,
        fetchAllCollectionItemsImpl: async () => [{ id: 100, title: '豆瓣电影100', year: '2026' }],
        fetchDoubanSubjectDetailImpl: async (_kind, id, options) => {
            options?.onFallback?.({ kind: 'movie', subjectId: String(id), status: 403, hasStale: false });
            return null;
        },
        materializePosterImpl: async () => null,
        buildTmdbItemsImpl: async () => [{
            id: 100,
            tmdb_id: 100,
            title: 'TMDB同号异片',
            release_date: '2026-06-01',
            poster_path: '/ok.jpg',
            douban_link_google: null,
            douban_link_verified: false
        }],
        enrichItemsWithTmdbFallbackImpl: async (_spec, items) => items,
        applyCatalogTrailersImpl: async ({ completeItems, latestItems }) => ({
            completeItems,
            latestItems,
            sourceResults: []
        })
    });
    assert.equal(buildRes.completePayload.movies.length, 2);
    assert.equal(new Set(buildRes.completePayload.movies.map((m) => String(m.id))).size, 2);
    assert.equal(buildRes.report.fallback_summary.total, 1);
    assert.deepEqual(buildRes.report.fallback_summary.byStatus, [['403', 1]]);
    assert.deepEqual(buildRes.report.fallback_summary.sampleIds, ['100']);
    assert.deepEqual(buildRes.report.fallback_summary.sampleIdsByStatus, { 403: ['100'] });
});

test('round 3 integration: collection rejects business error/total drop/duplicate page and TMDB rejects success=false', async () => {
    // 1. 集合业务错误 code: 403 抛错且不毒化缓存。
    let colAttempt = 0;
    await assert.rejects(
        () =>
            fetchAllCollectionItems('col_biz_err_r3', 50, {
                fetchJsonImpl: async () => {
                    colAttempt += 1;
                    return { code: 403, subject_collection_items: [] };
                },
                useCache: true
            }),
        /business error code=403/
    );
    const colRecovered = await fetchAllCollectionItems('col_biz_err_r3', 50, {
        fetchJsonImpl: async () => {
            colAttempt += 1;
            return { total: 1, subject_collection_items: [{ id: 1, title: '片一' }] };
        },
        useCache: true
    });
    assert.equal(colAttempt, 2);
    assert.equal(colRecovered.length, 1);

    // 2. 第 2 页 total 突降为 0 抛错。
    await assert.rejects(
        () =>
            fetchAllCollectionItems('col_total_drop_r3', 100, {
                fetchJsonImpl: async (url) => {
                    if (url.includes('start=0')) return { total: 2, subject_collection_items: [{ id: 1, title: '片一' }] };
                    return { total: 0, subject_collection_items: [] };
                },
                useCache: false
            }),
        /total dropped unexpectedly/
    );

    // 3. 重复同页凑总数抛错。
    await assert.rejects(
        () =>
            fetchAllCollectionItems('col_dup_page_r3', 100, {
                fetchJsonImpl: async () => ({ total: 2, subject_collection_items: [{ id: 1, title: '片一' }] }),
                useCache: false
            }),
        /Duplicate Douban collection item id=1/
    );

    // 4. TMDB success: false 错误体抛错并剔除 Promise 缓存。
    let tmdbAttempt = 0;
    await assert.rejects(
        () =>
            fetchTmdbDetail('/tv', 88888, {
                fetchTmdbJsonImpl: async () => {
                    tmdbAttempt += 1;
                    return { success: false, status_code: 34, id: 88888 };
                },
                useCache: true
            }),
        /TMDB detail error payload/
    );
    const tmdbRecovered = await fetchTmdbDetail('/tv', 88888, {
        fetchTmdbJsonImpl: async () => {
            tmdbAttempt += 1;
            return { id: 88888, name: '恢复剧' };
        },
        useCache: true
    });
    assert.equal(tmdbAttempt, 2);
    assert.equal(tmdbRecovered.name, '恢复剧');
});

test('round 4 integration: Douban people rejects overlapping IDs, bad card links, and sidebar zero counts', async () => {
    // 1. 模拟“想看(4部)”两页 [1,2]、[2,3] 重叠 ID -> 必须整批抛错保旧。
    const page0 = `
        <h1>想看(4部)</h1>
        <div class="item comment-item"><a href="https://movie.douban.com/subject/1/">a</a><span class="date">2026-01-01</span></div></div>
        <div class="item comment-item"><a href="https://movie.douban.com/subject/2/">b</a><span class="date">2026-01-02</span></div></div>
        <div class="paginator"><span class="next"><a href="?start=2">后页&gt;</a></span></div>
    `;
    const page1Overlap = `
        <h1>想看(4部)</h1>
        <div class="item comment-item"><a href="https://movie.douban.com/subject/2/">b</a><span class="date">2026-01-02</span></div></div>
        <div class="item comment-item"><a href="https://movie.douban.com/subject/3/">c</a><span class="date">2026-01-03</span></div></div>
        <div class="paginator"><span class="next">后页&gt;</span></div>
    `;
    await assert.rejects(
        () =>
            fetchDoubanUserStatuses('lrwei91', {
                sleepImpl: async () => {},
                fetchHtmlImpl: async (url) => {
                    if (url.includes('/wish') && url.includes('start=0')) return page0;
                    if (url.includes('/wish')) return page1Overlap;
                    return '<div>还没有标记</div>';
                }
            }),
        /Overlapping Douban people subject id=2/
    );

    // 2. 无总数末页 1 正常卡 + 1 坏链接卡片 -> 必须抛错。
    const badCardHtml = `
        <div class="item comment-item"><a href="https://movie.douban.com/subject/10/">ok</a><span class="date">2026-01-01</span></div></div>
        <div class="item comment-item"><a href="https://movie.douban.com/subject/bad/">broken</a><span class="date">2026-01-02</span></div></div>
    `;
    await assert.rejects(
        () =>
            fetchDoubanUserStatuses('lrwei91', {
                sleepImpl: async () => {},
                fetchHtmlImpl: async (url) => {
                    if (url.includes('/wish')) return badCardHtml;
                    return '<div>还没有标记</div>';
                }
            }),
        /Invalid Douban people card link/
    );

    // 3. 侧栏“看过(0部)”在主标题“想看(10部)”前绝不得误判为空。
    const sidebarZeroHtml = `
        <div class="aside"><a>看过(0部)</a></div>
        <div class="article"><h1>想看(10部)</h1><div class="grid-view"><p>暂无评论</p></div></div>
    `;
    assert.equal(isExplicitEmptyDoubanPeopleHtml(sidebarZeroHtml, 'wish'), false);
    assert.equal(parseDoubanPeoplePage(sidebarZeroHtml, 'wishlist', 'wish').reportedTotal, 10);
});

test('round 4 integration: 疾风劲草 stays in tv_cn_latest and preserves rating counts when detail returns 403', async () => {
    const existingShow = {
        id: 37463990,
        tmdb_id: 300451,
        name: '疾风劲草',
        first_air_date: '2026-12-04',
        last_air_date: '2026-12-04',
        poster_path: 'posters/douban/tv_cn/37463990.jpg',
        rating_count: 19758,
        rating_star_count: 3.5,
        seasons: [{
            season_number: 1,
            id: 37463990,
            air_date: '2026-12-04',
            poster_path: 'posters/douban/tv_cn/37463990.jpg',
            douban_rating: '6.6',
            douban_link_google: 'https://movie.douban.com/subject/37463990/',
            douban_link_verified: true
        }],
        trailers: [{ bvid: 'BV1VN1hzgES4', title: '疾风劲草预告' }]
    };
    const spec = {
        id: 'tv_cn',
        kind: 'tv',
        label: '国产剧',
        minDate: '2020-01-01',
        latestCount: 18,
        latestSelectionMode: 'current_quarter_all',
        doubanSources: [{ slug: 'tv_domestic', totalLimit: 10 }]
    };
    const prevComplete = {
        metadata: { total_items: 1, last_updated: '2026-12-23T00:00:00.000Z' },
        shows: [existingShow]
    };

    const res = await buildCategoryData(spec, null, prevComplete, NOW, {
        tmdbEnabled: false,
        fetchAllCollectionItemsImpl: async () => [{ id: 37463990, title: '疾风劲草', year: '2026' }],
        fetchDoubanSubjectDetailImpl: async (_kind, id, options) => {
            options?.onFallback?.({ kind: 'tv', subjectId: String(id), status: 403, hasStale: false });
            return null;
        },
        materializePosterImpl: async () => 'posters/douban/tv_cn/37463990.jpg',
        applyCatalogTrailersImpl: async ({ completeItems, latestItems }) => ({
            completeItems,
            latestItems,
            sourceResults: []
        })
    });

    assert.equal(res.latestPayload.shows.length, 1);
    const show = res.latestPayload.shows[0];
    assert.equal(show.id, 37463990);
    assert.equal(show.first_air_date, '2026-12-04');
    assert.equal(show.seasons[0].air_date, '2026-12-04');
    assert.equal(show.seasons[0].douban_rating, '6.6');
    assert.equal(show.rating_count, 19758);
    assert.equal(show.rating_star_count, 3.5);
    assert.equal(res.report.fallback_summary.byStatus[0][0], '403');
    // Symbol 不会泄漏进 JSON 输出。
    const serialized = JSON.stringify(show);
    assert.equal(serialized.includes('estimatedDate'), false);

    // TV 回填遇到未核验异源 subject 100 带 9999/2 绝不覆盖已验证 37463990 的 6.6 / 19758 / 3.5。
    const unverifiedTv = backfillFromExistingItems(
        'tv',
        [{
            id: 37463990,
            tmdb_id: 300451,
            name: '疾风劲草',
            first_air_date: '2026-12-04',
            rating_count: 9999,
            rating_star_count: 2,
            seasons: [{
                season_number: 1,
                id: 37463990,
                air_date: '2026-12-04',
                douban_rating: '9.9',
                douban_link_google: 'https://movie.douban.com/subject/100/',
                douban_link_verified: false
            }]
        }],
        [existingShow],
        { minDate: '2020-01-01', now: NOW }
    );
    assert.equal(unverifiedTv[0].seasons[0].douban_rating, '6.6');
    assert.equal(unverifiedTv[0].rating_count, 19758);
    assert.equal(unverifiedTv[0].rating_star_count, 3.5);
});

test('round 4 integration: invalid/overlapping collection rows, empty TMDB 200, and non-compliant fallback posters are rejected', async () => {
    // 1. 缺 ID 或非数字 ID 集合行拒绝并清除 Promise 缓存，绝不生成 /subject/undefined/。
    let invalidRowAttempt = 0;
    await assert.rejects(
        () =>
            fetchAllCollectionItems('col_invalid_row_r4', 10, {
                fetchJsonImpl: async () => {
                    invalidRowAttempt += 1;
                    return { total: 1, subject_collection_items: [{ title: '无ID脏行' }] };
                },
                useCache: true
            }),
        /Invalid Douban collection item/
    );
    const recoveredInvalid = await fetchAllCollectionItems('col_invalid_row_r4', 10, {
        fetchJsonImpl: async () => {
            invalidRowAttempt += 1;
            return { total: 1, subject_collection_items: [{ id: 123456, title: '合法行' }] };
        },
        useCache: true
    });
    assert.equal(invalidRowAttempt, 2);
    assert.equal(recoveredInvalid[0].id, 123456);
    assert.equal(normalizeDoubanTvEntry({ title: '无ID' }, null, { minDate: '2020-01-01', now: NOW }), null);
    assert.equal(normalizeDoubanTvEntry({ id: 'invalid', title: '坏ID' }, null, { minDate: '2020-01-01', now: NOW }), null);

    // 2. 跨页重叠 ID [1,2] / [2,3] 拒绝并清缓存。
    await assert.rejects(
        () =>
            fetchAllCollectionItems('col_overlap_r4', 10, {
                fetchJsonImpl: async (url) => {
                    if (url.includes('start=0')) {
                        return { total: 4, subject_collection_items: [{ id: 1, title: 'a' }, { id: 2, title: 'b' }] };
                    }
                    return { total: 4, subject_collection_items: [{ id: 2, title: 'b' }, { id: 3, title: 'c' }] };
                },
                useCache: false
            }),
        /Duplicate Douban collection item id=2/
    );

    // 3. TMDB 空壳 200（仅 {id:99}）与带 error/status_message 响应均抛错并清缓存。
    let emptyTmdbCalls = 0;
    await assert.rejects(
        () =>
            fetchTmdbDetail('/tv', 99, {
                fetchTmdbJsonImpl: async () => {
                    emptyTmdbCalls += 1;
                    return { id: 99 };
                },
                useCache: true
            }),
        /missing title\/name/
    );
    const recoveredTmdb = await fetchTmdbDetail('/tv', 99, {
        fetchTmdbJsonImpl: async () => {
            emptyTmdbCalls += 1;
            return { id: 99, name: '有效剧名' };
        },
        useCache: true
    });
    assert.equal(emptyTmdbCalls, 2);
    assert.equal(recoveredTmdb.name, '有效剧名');

    // 4. 空源回退拒绝顶层或季内不合规海报 URL（//example.invalid/x、前置空格外域）。
    const spec = { id: 'tv_cn', kind: 'tv', minDate: '2020-01-01' };
    const badPosterPair = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [{
            id: 1,
            name: '坏海报旧剧',
            first_air_date: '2026-05-01',
            poster_path: '//example.invalid/x.jpg',
            seasons: [{ season_number: 1, id: 1, air_date: '2026-05-01', poster_path: ' https://evil.example/x.jpg ' }]
        }]
    };
    assert.throws(
        () =>
            resolveCategoryPayloadsWithPairFallback(
                spec,
                { freshSourceCount: 0, latestPayload: { shows: [] }, completePayload: { shows: [] } },
                badPosterPair,
                badPosterPair,
                { minDate: '2020-01-01', now: NOW }
            ),
        /posters=false/
    );
});

test('收藏页按完整卡片计数，排除嵌套侧栏与评论，并严格核实主标题总数', async () => {
    const sidebar = '<div class="aside"><div>简介</div><a>想看(0部)</a></div>';
    const nested = '<div class="comment"><div>评论</div><h1>想看(0部)</h1></div>';
    const card = (id) => '<div class="comment-item other item"><div><a href="https://movie.douban.com/subject/' +
        id + '/">条目</a></div><div>' + nested + '</div></div>';
    const fetchWish = (html) => fetchDoubanUserStatuses('fixture', {
        fetchHtmlImpl: async (url) => url.includes('/wish') ? html : '<div>还没有标记</div>',
        sleepImpl: async () => {}
    });
    const valid = sidebar + '<h1>想看的电影 (2部)</h1><div class="grid-view">' + card(101) + card(102) + '</div>';
    assert.deepEqual(Object.keys(await fetchWish(valid)), ['101', '102']);
    assert.equal(parseDoubanPeoplePage(sidebar + '<h1>想看(10部)</h1>', 'wish').reportedTotal, 10);
    assert.equal(isExplicitEmptyDoubanPeopleHtml(sidebar, 'wish'), false);
    for (const bad of [card('bad'), card(102).slice(0, -6), '<div class="item comment-item"><div>截断']) {
        const html = sidebar + card(101) + bad;
        assert.ok(parseDoubanPeoplePage(html, 'wish').invalidCardCount > 0);
        await assert.rejects(fetchWish(html), /Invalid Douban people card/);
    }
    await assert.rejects(fetchWish('<h1>想看(1部)</h1>' + card(101) + card(102)), /Incomplete Douban people snapshot/);
    await assert.rejects(fetchWish(sidebar + '<h1>想看(10部)</h1><div class="grid-view">暂无评论</div>'), /Incomplete/);
});

const offlineDeps = {
    tmdbEnabled: false,
    fetchDoubanSubjectDetailImpl: async () => null,
    materializePosterImpl: async () => null
};

test('buildCategoryData 不合并同号异作，独立消解历史首季 ID 冲突', async () => {
    const spec = { id: 'tv_cn', kind: 'tv', minDate: '2020-01-01', latestCount: 10, doubanSources: [{ slug: 'fixture' }] };
    const deps = {
        ...offlineDeps,
        fetchAllCollectionItemsImpl: async () => [{ id: 333, title: '新剧', year: 2026 }]
    };
    const old = { id: 333, name: '旧剧', first_air_date: '2022-04-03', seasons: [{ id: 333, season_number: 1 }] };
    for (const tmdb_id of [undefined, true, [31]]) {
        await assert.rejects(buildCategoryData(spec, null, { shows: [{ ...old, tmdb_id }] }, NOW, deps),
            /lacks a valid real tmdb_id/);
    }
    const result = await buildCategoryData(spec, null, { shows: [{ ...old, id: 200, tmdb_id: 31 }] }, NOW, deps);
    for (const payload of [result.completePayload, result.latestPayload]) {
        assert.deepEqual(payload.shows.map((item) => item.id), [333, 200]);
        assert.equal(payload.shows[0].seasons[0].id, 333);
        assert.equal(new Set(payload.shows.map((item) => item.seasons[0].id)).size, 2);
    }
});

test('详情 403 恢复旧季精确日、评分和元数据，且保留合法 false 与季度入选资格', async () => {
    const old = {
        id: 37463990, name: '疾风劲草', first_air_date: '2026-01-01', last_air_date: '2026-01-01',
        tmdb_id: 300451, imdb_id: 'tt46080257', number_of_episodes: 12, in_production: false, status: '12集全',
        rating_count: 19758, rating_star_count: 3.5,
        seasons: [{
            id: 37463990, season_number: 1, air_date: '2026-12-04', episode_count: 12,
            douban_link_google: 'https://movie.douban.com/subject/37463990/', douban_link_verified: true, douban_rating: '6.6'
        }]
    };
    const spec = {
        id: 'tv_cn', kind: 'tv', latestCount: 18, minDate: '2020-01-01',
        latestSelectionMode: 'current_quarter_all', doubanSources: [{ slug: 'fixture' }]
    };
    const shows = [old, ...Array.from({ length: 79 }, (_, i) => ({
        id: i + 1, name: '同期剧' + i, first_air_date: '2026-12-02'
    }))];
    const row = { id: '37463990', title: old.name, year: '2026', rating: { value: null, count: 9876, star_count: 2 } };
    const result = await buildCategoryData(spec, null, { shows }, NOW, {
        ...offlineDeps, fetchAllCollectionItemsImpl: async () => [row],
        fetchDoubanSubjectDetailImpl: async () => { throw Object.assign(new Error('blocked'), { status: 403 }); }
    });
    assert.equal(result.latestCount, 80);
    const show = result.latestPayload.shows[0];
    assert.equal(show.id, old.id);
    assert.equal(show.first_air_date, '2026-12-04');
    assert.equal(show.seasons[0].air_date, show.first_air_date);
    assert.equal(show.last_air_date, show.first_air_date);
    assert.deepEqual([show.seasons[0].douban_rating, show.rating_count, show.rating_star_count], ['6.6', 19758, 3.5]);
    assert.deepEqual([show.tmdb_id, show.imdb_id, show.number_of_episodes, show.seasons[0].episode_count, show.in_production],
        [300451, 'tt46080257', 12, 12, false]);
    const raw = normalizeDoubanTvEntry(row, null, { now: NOW });
    const [conflicted] = backfillFromExistingItems('tv', [raw], [{
        ...old, douban_link_google: 'https://movie.douban.com/subject/9999/',
        douban_link_verified: false, rating_count: 9999, rating_star_count: 2
    }], { now: NOW });
    assert.deepEqual([conflicted.seasons[0].douban_rating, conflicted.rating_count, conflicted.rating_star_count],
        ['6.6', null, null]);
    const [key] = Object.getOwnPropertySymbols(raw);
    assert.equal({ ...raw }[key], true);
    assert.equal(Object.getOwnPropertySymbols(JSON.parse(JSON.stringify(raw))).length, 0);
});

test('25 部电影全部回填后按修正日期重排，最新电影不会被 24 条上限截掉', async () => {
    const spec = { id: 'movie_cn', kind: 'movie', latestCount: 24, doubanSources: [{ slug: 'fixture' }] };
    const rows = Array.from({ length: 25 }, (_, i) => ({
        id: i + 1, title: '电影' + i, year: '2026', release_date: i < 24 ? '12.01' : null
    }));
    const movies = rows.map(({ id, title }) => ({
        id, title, release_date: id === 25 ? '2026-12-24' : '2026-12-01',
        douban_link_google: 'https://movie.douban.com/subject/' + id + '/', douban_link_verified: true
    }));
    const result = await buildCategoryData(spec, null, { movies }, NOW,
        { ...offlineDeps, fetchAllCollectionItemsImpl: async () => rows });
    assert.equal(result.completeCount, 25);
    assert.equal(result.latestCount, 24);
    assert.equal(result.latestPayload.movies[0].id, 25);
    assert.equal(result.completePayload.movies[0].release_date, '2026-12-24');
});

test('拒绝非法集合标题、非规范数字、超限 ID 和矛盾总数，重试可用且保留 totalLimit 截断', async () => {
    const good = { id: '99', title: '正常', year: 2026 };
    const invalid = [
        { id: 1, name: '只有 name' }, { id: 2, title: {} }, { id: 3, title: ' ' },
        ...['99\n', '\t99', '099', '9007199254740993', 9007199254740992, true, [99], '９９'].map((id) => ({ ...good, id }))
    ];
    const fetchRows = (total, rows) => fetchAllCollectionItems('bad-input', 1, {
        useCache: true, fetchJsonImpl: async () => ({ total, subject_collection_items: rows })
    });
    for (const row of invalid) {
        await assert.rejects(fetchRows(1, [row]), /Invalid Douban collection item/);
        assert.equal(normalizeDoubanTvEntry(row, null, { now: NOW }), null);
    }
    await assert.rejects(fetchRows(0, [good]), /exceed reported total/);
    const rows = [good, { ...good, id: '100' }];
    await assert.rejects(fetchRows(1, rows), /exceed reported total/);
    assert.deepEqual(await fetchRows(2, rows), [{ ...good, id: 99 }]);
    await assert.rejects(fetchAllCollectionItems('overflow', null, {
        fetchJsonImpl: async (url) => url.includes('start=0')
            ? { total: 2, subject_collection_items: [good] }
            : { subject_collection_items: [{ ...good, id: 100 }, { ...good, id: 101 }] }
    }), /exceed reported total/);
    const spec = { id: 'tv_cn', kind: 'tv', latestCount: 10, doubanSources: [{ slug: 'fixture' }] };
    let downstreamCalls = 0;
    const result = await buildCategoryData(spec, null, null, NOW, {
        ...offlineDeps,
        fetchAllCollectionItemsImpl: async () => [good, invalid[0]],
        fetchDoubanSubjectDetailImpl: async () => { downstreamCalls += 1; },
        materializePosterImpl: async () => { downstreamCalls += 1; }
    });
    assert.equal(result.freshSourceCount, 0);
    assert.equal(downstreamCalls, 0);
});

test('TMDB rejects non-string core titles and evicts failed requests before retry', async () => {
    for (const [path, field] of [['/tv', 'name'], ['/movie', 'title']]) {
        const request = (value) => fetchTmdbDetail(path, 78961, {
            useCache: true, fetchTmdbJsonImpl: async () => ({ id: 78961, [field]: value })
        });
        for (const title of [{}, 42, ' ', ['title']]) await assert.rejects(request(title), /missing title/);
        await assert.rejects(fetchTmdbDetail(path, [78961], { useCache: true }), /Invalid TMDB detail id/);
        assert.equal((await request('有效标题'))[field], '有效标题');
    }
});

test('空源回退在两层快照及所有季拒绝目录、绝对路径、反斜杠和控制字符海报', () => {
    const spec = { kind: 'tv', id: 'tv_cn' };
    const result = { freshSourceCount: 0 };
    const payload = {
        metadata: { total_items: 1, last_updated: NOW.toISOString() },
        shows: [{ id: 2, name: '测试', first_air_date: '2026-12-01', seasons: [{}, {}] }]
    };
    for (const path of ['posters/douban/tv_cn', 'https://img9.doubanio.com/', 'https://image.tmdb.org/t/p/w500/',
        'posters/douban/a.txt', 'posters/', '/posters/x.jpg', 'posters/dir/', 'posters/../x.jpg', '/\\evil.jpg',
        'posters/a\\b.jpg', 'https://img9.doubanio.com/te\nst.jpg', 'https://image.tmdb.org/x.jpg\t', '/a\u0000.jpg']) {
        assert.equal(sanitizePosterUrl(path), null);
        const bad = structuredClone(payload);
        bad.shows[0].seasons[1].poster_path = path;
        assert.throws(() => resolveCategoryPayloadsWithPairFallback(spec, result, payload, bad, { now: NOW }), /posters=false/);
        const badTop = structuredClone(payload);
        badTop.shows[0].poster_path = path;
        assert.throws(() => resolveCategoryPayloadsWithPairFallback(spec, result, badTop, payload, { now: NOW }), /posters=false/);
    }
});

test('收藏分页按完整容器解析，拒绝截断分页与借用评论链接的坏卡片', async () => {
    const link = (id) => '<a href="https://movie.douban.com/subject/' + id + '/">作品</a>';
    const card = (id, comment = '') => '<div class="item comment-item"><div class="pic">' +
        link(id) + '</div><div class="info"><ul><li class="title">' + link(id) + '</li></ul>' + comment + '</div></div>';
    const pager = '<div class="paginator"><div><div>第 1 页</div></div>' +
        '<span class="next"><span>后页</span><a href="?start=1">下一页</a></span></div>';
    const fetchWish = (firstPage) => fetchDoubanUserStatuses('fixture', {
        sleepImpl: async () => {},
        fetchHtmlImpl: async (url) => {
            if (!url.includes('/wish')) return '<div>还没有标记</div>';
            return url.includes('start=0') ? firstPage : card(102);
        }
    });
    assert.deepEqual(Object.keys(await fetchWish(card(101) + pager)), ['101', '102']);
    await assert.rejects(fetchWish(card(101) + pager.slice(0, -6)), /Truncated Douban people paginator/);
    await assert.rejects(fetchWish(card(101) + '<div class="paginator"><div>1</div>'), /Truncated/);
    for (const tag of ['p', 'span', 'div', 'blockquote', 'em']) {
        const comment = '<' + tag + ' class="other comment"><em>推荐</em>' + link(666) + '</' + tag + '>';
        await assert.rejects(fetchWish('<h1>想看(1部)</h1>' + card('bad', comment)), /Invalid Douban people card/);
        assert.deepEqual(Object.keys(await fetchWish(card(101, comment))), ['101']);
    }
});

test('同名同日不同季不合并，字符串季号可回填同季评分、集数与精确日期', () => {
    const first = {
        id: 51, tmdb_id: 500, name: '星球第一季', first_air_date: '2026-12-12',
        actors: ['旧演员'], number_of_episodes: 14, rating_count: 987, rating_star_count: 4,
        seasons: [{
            id: 501, season_number: '1', air_date: '2026-12-12', episode_count: 14,
            douban_link_google: 'https://movie.douban.com/subject/51/', douban_link_verified: true, douban_rating: '8.1'
        }]
    };
    const second = {
        id: 52, tmdb_id: 500, name: '星球第二季', first_air_date: '2026-12-12',
        seasons: [{ id: 502, season_number: 2, air_date: '2026-12-12' }]
    };
    const backfilled = backfillFromExistingItems('tv', [second], [first], { now: NOW });
    assert.equal(backfilled.length, 2);
    const fresh = backfilled.find((item) => item.id === 52);
    assert.equal(fresh.number_of_episodes, undefined);
    assert.equal(fresh.actors, undefined);
    assert.equal(fresh.seasons[0].id, 502);
    const titles = ['星球第一季', '星球第二季'].map((name, i) => ({ id: i + 1, name, first_air_date: '2026-12-12' }));
    assert.equal(dedupeByNameAndYear('tv', titles).length, 2);
    const newFirst = normalizeDoubanTvEntry({ id: 51, title: first.name, year: '2026' }, null, { now: NOW });
    const [merged] = backfillFromExistingItems('tv', [newFirst], [first], { now: NOW });
    assert.equal(merged.first_air_date, first.first_air_date);
    assert.equal(merged.seasons[0].season_number, 1);
    assert.equal(merged.seasons[0].id, 501);
    assert.equal(merged.seasons[0].air_date, first.first_air_date);
    assert.equal(merged.seasons[0].douban_rating, '8.1');
    assert.equal(merged.rating_count, 987);
    assert.equal(merged.rating_star_count, 4);
    assert.equal(merged.number_of_episodes, 14);
    assert.equal(merged.seasons[0].episode_count, 14);
});

test('未完结优先于完结词，详情缺失时不得把连载剧标记为完结', () => {
    for (const episodes_info of [
        '未完结',
        '暂未完结',
        '尚未完结',
        '没有完结',
        '还没完结',
        '更新至4集（尚未完结）',
        '更新至4集（还没完结）',
        '更新至4集（没有完结）'
    ]) {
        const incoming = normalizeDoubanTvEntry({ id: 17, title: '连载剧', year: 2026, episodes_info }, null, { now: NOW });
        assert.equal(incoming.in_production, true, episodes_info);
        const [result] = backfillFromExistingItems('tv', [incoming], [{ ...incoming, in_production: true }], { now: NOW });
        assert.equal(result.in_production, true, episodes_info);
    }
});

test('buildCategoryData 双序保留共享首季 ID 但季号分别为 null 与 2 的两行旧剧，不误合并', async () => {
    const unknownSeason = {
        id: 903, name: '双季冲突剧', tmdb_id: 500, first_air_date: '2026-12-01',
        seasons: [{ id: 121, season_number: null, air_date: '2026-12-01' }]
    };
    const seasonTwo = {
        id: 902, name: '双季冲突剧', tmdb_id: 500, first_air_date: '2026-12-01',
        seasons: [{ id: 121, season_number: 2, air_date: '2026-12-01' }]
    };
    for (const oldOrder of [[unknownSeason, seasonTwo], [seasonTwo, unknownSeason]]) {
        const deps = offlineTrailerDeps('remote', [{ id: 777, title: '无关有效新源', year: 2026 }], oldOrder);
        const result = await buildCategoryData(trailerSpec, null, { shows: oldOrder }, NOW, deps);
        const rows = result.completePayload.shows;
        const row903 = rows.find((r) => r.id === 903);
        const row902 = rows.find((r) => r.id === 902);
        assert.ok(row903 && row902, 'both 903 and 902 must remain separate');
        assert.equal(row903.seasons.length, 1);
        assert.equal(row903.seasons[0].season_number, null);
        assert.equal(row902.seasons.length, 1);
        assert.equal(row902.seasons[0].season_number, 2);
        assert.notEqual(row903.seasons[0].id, row902.seasons[0].id);
    }
});

const trailerSpec = {
    id: 'tv_cn', kind: 'tv', minDate: '2020-01-01', latestCount: 20,
    doubanSources: [{ slug: 'fixture' }], trailerSource: { sourceSlug: 'fixture', searchFromCatalog: true }
};

function offlineTrailerDeps(status, freshRows, oldLatest, videos = []) {
    return {
        ...offlineDeps,
        existingLatestPayload: { shows: oldLatest },
        fetchAllCollectionItemsImpl: async () => freshRows,
        applyCatalogTrailersImpl: (args) => applyCatalogTrailers({
            ...args, config: { enableSearchFallback: false },
            loadDatasetImpl: async () => ({ metadata: { status }, rows: videos }),
            searchWithCacheImpl: async () => []
        })
    };
}

test('remote/cache 全链在旧剧重编号后不向新豆瓣同号作品复制预告', async () => {
    const old = {
        id: 333, tmdb_id: 31, name: '旧剧', first_air_date: '2024-12-18',
        seasons: [{ id: 333, season_number: 1 }], trailers: [{ bvid: 'BVold31', title: '《旧剧》预告' }]
    };
    for (const status of ['remote', 'cache']) {
        const deps = offlineTrailerDeps(status, [{ id: 333, title: '异作', year: 2026 }], [old],
            [{ bvid: 'BVunrelated', title: '《无关作品》预告' }]);
        const result = await buildCategoryData(trailerSpec, null, { shows: [old] }, NOW, deps);
        for (const payload of [result.completePayload, result.latestPayload]) {
            assert.equal(payload.shows.length, 2);
            assert.equal(payload.shows.find((row) => row.id === 333).trailers, undefined);
            assert.equal(payload.shows.find((row) => row.id === 1000000031).trailers[0].bvid, 'BVold31');
        }
    }
});

test('全量片单在 failed 时保留《心诉》两层独立的预告和仅 latest 有的 BV', async () => {
    const show = {
        id: 36883926, name: '心诉', tmdb_id: 279405, first_air_date: '2026-12-18',
        seasons: [{ season_number: 1, id: 36883926, air_date: '2026-12-18',
            douban_link_google: 'https://movie.douban.com/subject/36883926/', douban_link_verified: true }],
        trailers: [{ bvid: 'BV1zmCfz4Eiz' }, { bvid: 'BV1FpLxztENB' }]
    };
    const unique = { id: 12, name: '近期独有', first_air_date: '2026-12-04', trailers: [{ bvid: 'BVlatestOnly' }] };
    const oldLatest = [{ ...show, trailers: show.trailers.slice(0, 1) }, unique];
    for (const row of [{ id: show.id, title: show.name, year: '2026' }, { id: 101, title: '其他新剧', year: '2026' }]) {
        const result = await buildCategoryData(trailerSpec, null, { shows: [show, { ...unique, trailers: [] }] }, NOW,
            offlineTrailerDeps('failed', [row], oldLatest));
        assert.deepEqual(result.completePayload.shows.find((item) => item.id === show.id).trailers, show.trailers);
        assert.deepEqual(result.latestPayload.shows.find((item) => item.id === show.id).trailers, oldLatest[0].trailers);
        assert.deepEqual(result.latestPayload.shows.find((item) => item.id === unique.id).trailers, unique.trailers);
        assert.equal(result.completePayload.shows.find((item) => item.id === unique.id).trailers.length, 0);
    }
});
