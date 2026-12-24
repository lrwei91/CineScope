import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';

import {
    buildCatalogTrailerLookupKeys,
    buildTrailerCandidateKeys,
    extractBilibiliSearchResultsFromJson,
    fetchBilibiliTrailerRows,
    loadBilibiliTrailerDataset,
    mergeTrailersIntoCatalogItems,
    mergeTrailersIntoMovies,
    scoreTrailerMovieMatch,
    searchBilibiliTrailerRowsForMovies,
    searchTrailerRowsForCatalogWithCache
} from '../scripts/lib/bilibili-trailers.mjs';

test('buildTrailerCandidateKeys extracts movie title from decorated Bilibili trailer title', () => {
    const keys = buildTrailerCandidateKeys('《四渡》首支正式预告发布 2026');

    assert.ok(keys.includes('四渡'));
    assert.ok(!keys.includes('首支正式预告发布'));
});

test('mergeTrailersIntoMovies matches trailers by normalized titles and preserves existing trailers on failure', () => {
    const movies = [
        {
            id: 1,
            title: '三国第一部：争洛阳',
            original_title: '三国第一部：争洛阳',
            release_date: '2026-07-10',
            aka: []
        },
        {
            id: 2,
            title: '大圣崛起',
            original_title: '大圣崛起',
            release_date: '2026-07-10',
            aka: ['混世之王：大圣崛起']
        }
    ];
    const trailers = [
        {
            title: '《三国第一部：争洛阳》终极预告',
            bvid: 'BV1abc411111',
            url: 'https://www.bilibili.com/video/BV1abc411111',
            embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1abc411111&page=1',
            cover: '',
            publishedAt: '2026-05-01T00:00:00.000Z'
        }
    ];
    const existingMovies = [
        {
            id: 2,
            trailers: [
                {
                    source: 'bilibili',
                    title: '《大圣崛起》先导预告',
                    bvid: 'BV1fallback2222',
                    url: 'https://www.bilibili.com/video/BV1fallback2222',
                    embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1fallback2222&page=1',
                    cover: '',
                    publishedAt: '2026-04-01T00:00:00.000Z'
                }
            ]
        }
    ];

    const merged = mergeTrailersIntoMovies(movies, trailers, { existingMovies });

    assert.equal(merged[0].trailers.length, 1);
    assert.equal(merged[0].trailers[0].bvid, 'BV1abc411111');
    assert.equal(merged[1].trailers.length, 1);
    assert.equal(merged[1].trailers[0].bvid, 'BV1fallback2222');
});

test('mergeTrailersIntoMovies lets manual overrides take precedence over auto match', () => {
    const movies = [
        {
            id: 1,
            title: '四渡',
            original_title: '四渡',
            release_date: '2026-06-26',
            aka: []
        }
    ];
    const trailers = [
        {
            title: '《四渡》预告片',
            bvid: 'BV1auto333333',
            url: 'https://www.bilibili.com/video/BV1auto333333',
            embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1auto333333&page=1',
            cover: '',
            publishedAt: '2026-05-01T00:00:00.000Z'
        }
    ];
    const overrides = [
        {
            match: { movieId: 1 },
            trailers: [
                {
                    title: '《四渡》手工指定预告',
                    bvid: 'BV1manual44444',
                    publishedAt: '2026-05-02T00:00:00.000Z'
                }
            ]
        }
    ];

    const merged = mergeTrailersIntoMovies(movies, trailers, { overrides });

    assert.equal(merged[0].trailers.length, 1);
    assert.equal(merged[0].trailers[0].bvid, 'BV1manual44444');
});

test('buildCatalogTrailerLookupKeys includes tv-specific title fields', () => {
    const keys = buildCatalogTrailerLookupKeys({
        name: '长安的荔枝',
        original_name: '长安的荔枝',
        aka: ['The Litchi Road']
    });

    assert.ok(keys.includes('长安的荔枝'));
    assert.ok(keys.includes('thelitchiroad'));
});

test('mergeTrailersIntoCatalogItems matches tv trailers by normalized show titles', () => {
    const shows = [
        {
            id: 101,
            name: '长安的荔枝',
            original_name: '长安的荔枝',
            first_air_date: '2026-05-20',
            aka: ['The Litchi Road']
        }
    ];
    const trailers = [
        {
            title: '《长安的荔枝》首支预告',
            bvid: 'BV1tvmatch0001',
            url: 'https://www.bilibili.com/video/BV1tvmatch0001',
            embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1tvmatch0001&page=1',
            cover: '',
            publishedAt: '2026-05-10T00:00:00.000Z'
        }
    ];

    const merged = mergeTrailersIntoCatalogItems(shows, trailers);

    assert.equal(merged[0].trailers.length, 1);
    assert.equal(merged[0].trailers[0].bvid, 'BV1tvmatch0001');
});

test('loadBilibiliTrailerDataset falls back to cached rows when remote fetch fails', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'cinescope-bili-'));
    const cacheRelativePath = '.cache/bilibili/up-8465957-videos.json';
    const overrideRelativePath = 'scripts/data/movie_cn_trailer_overrides.json';
    const cachePath = path.join(rootDir, cacheRelativePath);
    const overridesPath = path.join(rootDir, overrideRelativePath);

    await mkdir(path.dirname(cachePath), { recursive: true });
    await mkdir(path.dirname(overridesPath), { recursive: true });
    await writeFile(
        cachePath,
        `${JSON.stringify({
            metadata: {
                last_updated: '2026-05-14T00:00:00.000Z',
                mid: '8465957'
            },
            rows: [
                {
                    title: '《四渡》正式预告',
                    bvid: 'BV1cached55555',
                    url: 'https://www.bilibili.com/video/BV1cached55555',
                    embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1cached55555&page=1',
                    cover: '',
                    publishedAt: '2026-05-01T00:00:00.000Z'
                }
            ]
        }, null, 2)}\n`,
        'utf8'
    );
    await writeFile(overridesPath, '{"mid":"8465957","overrides":[]}\n', 'utf8');

    const result = await loadBilibiliTrailerDataset({
        rootDir,
        cacheRelativePath,
        overridesRelativePath: overrideRelativePath,
        fetchImpl: async () => {
            throw new Error('blocked by captcha');
        }
    });

    assert.equal(result.metadata.status, 'cache');
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].bvid, 'BV1cached55555');
});

test('fetchBilibiliTrailerRows stops early in incremental mode after hitting known cached bvid', async () => {
    const payloads = [
        {
            code: 0,
            data: {
                page: { count: 90 },
                list: {
                    vlist: [
                        { title: '《新片》预告', bvid: 'BV1new888888', created: 1715600000 },
                        { title: '《消失的人》预告片', bvid: 'BV1cached55555', created: 1715500000 }
                    ]
                }
            }
        },
        {
            code: 0,
            data: {
                page: { count: 90 },
                list: {
                    vlist: [
                        { title: '《第二页影片》预告', bvid: 'BV1page29999', created: 1715400000 }
                    ]
                }
            }
        }
    ];
    let callCount = 0;

    const result = await fetchBilibiliTrailerRows({
        existingRows: [
            {
                title: '《消失的人》预告片',
                bvid: 'BV1cached55555',
                url: 'https://www.bilibili.com/video/BV1cached55555',
                embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1cached55555&page=1',
                cover: '',
                publishedAt: '2026-05-01T00:00:00.000Z'
            }
        ],
        fetchImpl: async () => {
            const payload = payloads[callCount];
            callCount += 1;
            return {
                ok: true,
                async text() {
                    return JSON.stringify(payload);
                }
            };
        }
    });

    assert.equal(callCount, 1);
    assert.equal(result.mode, 'incremental');
    assert.equal(result.rows.length, 2);
    assert.equal(result.rows[0].bvid, 'BV1new888888');
});

test('fetchBilibiliTrailerRows ignores cache short-circuit in force bootstrap mode', async () => {
    const payloads = [
        {
            code: 0,
            data: {
                page: { count: 60 },
                list: {
                    vlist: [
                        { title: '《新片》预告', bvid: 'BV1new888888', created: 1715600000 },
                        { title: '《消失的人》预告片', bvid: 'BV1cached55555', created: 1715500000 }
                    ]
                }
            }
        },
        {
            code: 0,
            data: {
                page: { count: 60 },
                list: {
                    vlist: [
                        { title: '《第二页影片》预告', bvid: 'BV1page29999', created: 1715400000 }
                    ]
                }
            }
        }
    ];
    let callCount = 0;

    const result = await fetchBilibiliTrailerRows({
        existingRows: [
            {
                title: '《消失的人》预告片',
                bvid: 'BV1cached55555',
                url: 'https://www.bilibili.com/video/BV1cached55555',
                embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1cached55555&page=1',
                cover: '',
                publishedAt: '2026-05-01T00:00:00.000Z'
            }
        ],
        forceBootstrap: true,
        bootstrapPageLimit: 2,
        requestDelayMs: 0,
        requestJitterMs: 0,
        fetchImpl: async () => {
            const payload = payloads[callCount];
            callCount += 1;
            return {
                ok: true,
                async text() {
                    return JSON.stringify(payload);
                }
            };
        }
    });

    assert.equal(callCount, 2);
    assert.equal(result.mode, 'bootstrap');
    assert.equal(result.rows.length, 3);
});

test('fetchBilibiliTrailerRows retries transient rate-limit responses before succeeding', async () => {
    let callCount = 0;

    const result = await fetchBilibiliTrailerRows({
        bootstrapPageLimit: 1,
        requestDelayMs: 0,
        requestJitterMs: 0,
        retryBaseDelayMs: 0,
        maxRetries: 2,
        fetchImpl: async () => {
            callCount += 1;
            if (callCount === 1) {
                return {
                    ok: true,
                    async text() {
                        return JSON.stringify({
                            code: -352,
                            message: '请求过于频繁，请稍后再试'
                        });
                    }
                };
            }

            return {
                ok: true,
                async text() {
                    return JSON.stringify({
                        code: 0,
                        data: {
                            page: { count: 1 },
                            list: {
                                vlist: [
                                    { title: '《重试成功》预告', bvid: 'BV1retry12345', created: 1715600000 }
                                ]
                            }
                        }
                    });
                }
            };
        }
    });

    assert.equal(callCount, 2);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].bvid, 'BV1retry12345');
});

test('extractBilibiliSearchResultsFromJson reads video results from search API payload', () => {
    const payload = {
        code: 0,
        message: '0',
        ttl: 1,
        data: {
            result: [
                {
                    result_type: 'media_ft',
                    data: [{ title: '别的结果' }]
                },
                {
                    result_type: 'video',
                    data: [
                        {
                            title: '《消失的人》终极预告',
                            author: '乌鸦预告片',
                            mid: 8465957,
                            bvid: 'BV1test11111',
                            pic: '//i0.hdslb.com/test.jpg',
                            pubdate: 1715600000
                        }
                    ]
                }
            ]
        }
    };

    const results = extractBilibiliSearchResultsFromJson(JSON.stringify(payload));

    assert.equal(results.length, 1);
    assert.equal(results[0].bvid, 'BV1test11111');
});

test('searchBilibiliTrailerRowsForMovies filters search API results to the target up mid', async () => {
    const movies = [
        {
            id: 1,
            title: '消失的人',
            original_title: '消失的人',
            release_date: '2026-05-01',
            aka: []
        }
    ];
    let fetchCount = 0;

    const rows = await searchBilibiliTrailerRowsForMovies({
        movies,
        requestDelayMs: 0,
        requestJitterMs: 0,
        retryBaseDelayMs: 0,
        fetchImpl: async () => {
            fetchCount += 1;
            return {
                ok: true,
                async text() {
                    return JSON.stringify({
                        code: 0,
                        message: '0',
                        ttl: 1,
                        data: {
                            result: [
                                {
                                    result_type: 'video',
                                    data: [
                                        {
                                            title: '《消失的人》终极预告',
                                            author: '乌鸦预告片',
                                            mid: 8465957,
                                            bvid: 'BV1target1111',
                                            pic: '//i0.hdslb.com/target.jpg',
                                            pubdate: 1715600000
                                        },
                                        {
                                            title: '《消失的人》影评',
                                            author: '别的作者',
                                            mid: 123456,
                                            bvid: 'BV1other22222',
                                            pic: '//i0.hdslb.com/other.jpg',
                                            pubdate: 1715600001
                                        }
                                    ]
                                }
                            ]
                        }
                    });
                }
            };
        }
    });

    assert.equal(fetchCount, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].bvid, 'BV1target1111');
});

test('loadBilibiliTrailerDataset rejects abnormal 200 payloads and preserves healthy local cache', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'cinescope-bili-guard-'));
    const cacheRelativePath = '.cache/bilibili/up-8465957-videos.json';
    const overridesRelativePath = 'scripts/data/movie_cn_trailer_overrides.json';
    const cachePath = path.join(rootDir, cacheRelativePath);
    const overridesPath = path.join(rootDir, overridesRelativePath);

    await mkdir(path.dirname(cachePath), { recursive: true });
    await mkdir(path.dirname(overridesPath), { recursive: true });
    const initialCacheText = `${JSON.stringify({
        metadata: { last_updated: '2026-05-14T00:00:00.000Z', mid: '8465957' },
        rows: [
            {
                title: '《健康片》正式预告',
                bvid: 'BV1healthy0001',
                url: 'https://www.bilibili.com/video/BV1healthy0001',
                embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1healthy0001&page=1',
                cover: '',
                publishedAt: '2026-05-01T00:00:00.000Z'
            }
        ]
    }, null, 2)}\n`;
    await writeFile(cachePath, initialCacheText, 'utf8');
    await writeFile(overridesPath, '{"mid":"8465957","overrides":[]}\n', 'utf8');

    const badPayloads = [
        '{}',
        JSON.stringify({ code: null, data: { list: { vlist: [] } } }),
        JSON.stringify({ code: 0, data: { v_voucher: 'voucher_blocked', list: { vlist: [] } } }),
        JSON.stringify({ code: 0, data: {} }),
        JSON.stringify({ code: 0, data: { page: { count: 10 }, list: { vlist: [] } } }),
        '<html><body>访问被拒绝</body></html>'
    ];

    for (const body of badPayloads) {
        const result = await loadBilibiliTrailerDataset({
            rootDir,
            cacheRelativePath,
            overridesRelativePath,
            maxRetries: 0,
            retryBaseDelayMs: 0,
            requestDelayMs: 0,
            requestJitterMs: 0,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                async text() {
                    return body;
                }
            })
        });
        assert.equal(result.metadata.status, 'cache');
        assert.equal(result.rows.length, 1);
        assert.equal(result.rows[0].bvid, 'BV1healthy0001');
    }

    // 确认本地健康缓存文件未被改写或破坏
    const { readFile } = await import('node:fs/promises');
    assert.equal(await readFile(cachePath, 'utf8'), initialCacheText);
});

test('extractBilibiliSearchResultsFromJson rejects malformed 200 shapes and risk-control vouchers', () => {
    for (const bad of [
        '',
        '{}',
        JSON.stringify({ code: null, data: { result: [] } }),
        JSON.stringify({ code: 0, data: { v_voucher: 'blocked', result: [] } }),
        JSON.stringify({ code: 0, data: {} })
    ]) {
        assert.throws(() => extractBilibiliSearchResultsFromJson(bad));
    }
});

test('mergeTrailersIntoCatalogItems blocks cross-season SxxExx/HTML trailers, tied scores, and ID-mismatched overrides', () => {
    const firstSeason = {
        id: 71,
        name: '漫长星球',
        tmdb_id: 500,
        seasons: [{ id: 701, season_number: 1 }]
    };
    const crossSeasonMerged = mergeTrailersIntoCatalogItems(
        [firstSeason],
        [
            { title: '《漫长星球 S02E01》官方预告', bvid: 'BV1s02e010001' },
            { title: '《漫长星球》第<em class="keyword">二</em>季预告', bvid: 'BV1htmls20001' }
        ]
    );
    assert.equal(crossSeasonMerged[0].trailers, undefined);

    // 同名同分并列不漂移错配
    const tied = mergeTrailersIntoCatalogItems(
        [
            { id: 1, title: '同名作品', release_date: '2026-05-01' },
            { id: 2, title: '同名作品', release_date: '2026-05-01' }
        ],
        [{ title: '《同名作品》预告', bvid: 'BV1tied000001' }]
    );
    assert.equal(tied[0].trailers, undefined);
    assert.equal(tied[1].trailers, undefined);

    // 显式指定 itemId/doubanSubjectId 未命中时绝不退回按标题错投
    const otherSubject = {
        id: 37354058,
        name: '成何体统',
        seasons: [{
            id: 37354058,
            douban_link_verified: true,
            douban_link_google: 'https://movie.douban.com/subject/37354058/'
        }]
    };
    const overrideResult = mergeTrailersIntoCatalogItems([otherSubject], [], {
        overrides: [
            {
                match: { itemId: 36514978, title: '成何体统' },
                trailers: [{ bvid: 'BV1yXnsz1EtX', title: '《成何体统》预告' }]
            }
        ]
    });
    assert.equal(overrideResult[0].trailers, undefined);
});

test('mergeTrailersIntoCatalogItems locks BVID of unmatched explicit-ID overrides and enforces AND across conflicting explicit IDs', () => {
    const otherSubject = {
        id: 37354058,
        name: '成何体统',
        first_air_date: '2026-02-06',
        seasons: [{
            id: 37354058,
            douban_link_verified: true,
            douban_link_google: 'https://movie.douban.com/subject/37354058/'
        }]
    };

    // 1) 未命中显式 itemId 覆盖 + 同 BVID 行出现在 trailerRows 中：BVID 先被锁定，零泄漏给同名条目 37354058
    const noLeakByItemId = mergeTrailersIntoCatalogItems(
        [otherSubject],
        [{ bvid: 'BV1yXnsz1EtX', title: '《成何体统》官方预告' }],
        {
            overrides: [
                {
                    match: { itemId: 36514978, title: '成何体统' },
                    trailers: [{ bvid: 'BV1yXnsz1EtX', title: '《成何体统》官方预告' }]
                }
            ]
        }
    );
    assert.equal(noLeakByItemId[0].trailers, undefined);

    // 2) douban_subject_id / doubanLink / douban_link / id 均识别为显式 ID 并锁定 BVID
    for (const matchSpec of [
        { id: 36514978, title: '成何体统' },
        { douban_subject_id: '36514978', title: '成何体统' },
        { doubanLink: 'https://movie.douban.com/subject/36514978/', title: '成何体统' },
        { douban_link: 'https://movie.douban.com/subject/36514978/', title: '成何体统' }
    ]) {
        const res = mergeTrailersIntoCatalogItems(
            [otherSubject],
            [{ bvid: 'BV1lockAll001', title: '《成何体统》官方预告' }],
            { overrides: [{ match: matchSpec, trailers: [{ bvid: 'BV1lockAll001', title: '《成何体统》官方预告' }] }] }
        );
        assert.equal(res[0].trailers, undefined, JSON.stringify(matchSpec));
    }

    // 3) 多显式 ID 冲突组合 { itemId: 37354058, doubanSubjectId: 36514978 } 必须按 AND 拒绝且不泄漏 BVID
    const conflictResult = mergeTrailersIntoCatalogItems(
        [otherSubject],
        [{ bvid: 'BV1conflict01', title: '《成何体统》官方预告' }],
        {
            overrides: [
                {
                    match: { itemId: 37354058, doubanSubjectId: 36514978 },
                    trailers: [{ bvid: 'BV1conflict01', title: '《成何体统》官方预告' }]
                }
            ]
        }
    );
    assert.equal(conflictResult[0].trailers, undefined);

    // 4) 多显式 ID 全部一致时精准命中
    const alignedResult = mergeTrailersIntoCatalogItems(
        [otherSubject],
        [],
        {
            overrides: [
                {
                    match: {
                        itemId: 37354058,
                        douban_subject_id: '37354058',
                        douban_link: 'https://movie.douban.com/subject/37354058/'
                    },
                    trailers: [{ bvid: 'BV1aligned001', title: '《成何体统》精准预告' }]
                }
            ]
        }
    );
    assert.equal(alignedResult[0].trailers[0].bvid, 'BV1aligned001');
});

test('scoreTrailerYearAffinity uses first_air_date for TV items to break same-title ties', () => {
    const show2024 = { id: 1, name: '长安秘案', first_air_date: '2024-05-01' };
    const show2026 = { id: 2, name: '长安秘案', first_air_date: '2026-08-01' };
    const trailerRow = { title: '《长安秘案》2026 定档预告', bvid: 'BV1yearTv2026' };

    const score2024 = scoreTrailerMovieMatch(trailerRow, show2024);
    const score2026 = scoreTrailerMovieMatch(trailerRow, show2026);
    assert.ok(score2026 > score2024, `expected ${score2026} > ${score2024}`);

    const merged = mergeTrailersIntoCatalogItems([show2024, show2026], [trailerRow]);
    assert.equal(merged[0].trailers, undefined);
    assert.equal(merged[1].trailers[0].bvid, 'BV1yearTv2026');
});

test('searchTrailerRowsForCatalogWithCache caches clean empty queries for 7 days but skips caching failed queries', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'cinescope-search-cache-'));
    const cacheRelativePath = '.cache/bilibili/search-from-catalog.json';
    const items = [
        { id: 501, name: '正常无结果剧', first_air_date: '2026-05-01' },
        { id: 502, name: '限流失败剧', first_air_date: '2026-05-01' }
    ];
    const requestedUrls = [];

    const mockFetch = async (url) => {
        const decoded = decodeURIComponent(String(url));
        requestedUrls.push(decoded);
        if (decoded.includes('限流失败剧')) {
            throw new Error('HTTP 412 rate limited');
        }
        return {
            ok: true,
            status: 200,
            async text() {
                return JSON.stringify({ code: 0, message: '0', ttl: 1, data: { result: [] } });
            }
        };
    };

    const { readFile, rm } = await import('node:fs/promises');
    try {
        const firstRows = await searchTrailerRowsForCatalogWithCache({
            items,
            rootDir,
            cacheRelativePath,
            writeCache: true,
            requestDelayMs: 0,
            requestJitterMs: 0,
            retryBaseDelayMs: 0,
            maxRetries: 0,
            fetchImpl: mockFetch
        });
        assert.deepEqual(firstRows, []);

        const cacheData = JSON.parse(await readFile(path.join(rootDir, cacheRelativePath), 'utf8'));
        assert.ok(cacheData['501']?.searched_at, 'clean empty query should be cached');
        assert.deepEqual(cacheData['501'].rows, []);
        assert.equal(cacheData['502'], undefined, 'errored query must not be cached');

        // 第二轮：501 命中 7 天缓存不再发请求，502 未入缓存因此重新请求
        requestedUrls.length = 0;
        await searchTrailerRowsForCatalogWithCache({
            items,
            rootDir,
            cacheRelativePath,
            writeCache: true,
            requestDelayMs: 0,
            requestJitterMs: 0,
            retryBaseDelayMs: 0,
            maxRetries: 0,
            fetchImpl: mockFetch
        });
        assert.equal(requestedUrls.some((u) => u.includes('正常无结果剧')), false);
        assert.equal(requestedUrls.some((u) => u.includes('限流失败剧')), true);
    } finally {
        await rm(rootDir, { recursive: true, force: true });
    }
});
