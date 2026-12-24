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

    // 电影：无链 id=tmdb_id=100 不得误匹配旧片已核验 subject=100/tmdb_id=200，且冲突裸 ID 不进 preservedItems。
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
    const mergedMovies = backfillFromExistingItems('movie', newMovies, oldMovies, { minDate: '2020-01-01', now: NOW });
    assert.equal(mergedMovies.length, 1);
    assert.equal(mergedMovies[0].title, '新TMDB同号片');
    assert.equal(mergedMovies[0].douban_link_verified, false);
    assert.equal(mergedMovies[0].douban_rating, null);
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
            return { total: 1, subject_collection_items: [{ id: 1 }] };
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
                    if (url.includes('start=0')) return { total: 2, subject_collection_items: [{ id: 1 }] };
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
                fetchJsonImpl: async () => ({ total: 2, subject_collection_items: [{ id: 1 }] }),
                useCache: false
            }),
        /Duplicate Douban collection page/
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
