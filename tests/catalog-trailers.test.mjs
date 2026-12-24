import test from 'node:test';
import assert from 'node:assert/strict';

import { createCategorySpecs } from '../scripts/catalog/category-specs.mjs';
import { applyCatalogTrailers, syncTrailersIntoItems } from '../scripts/catalog/trailers.mjs';

test('applyCatalogTrailers keeps backfilled fields and locked ids during search fallback', async () => {
    const spec = {
        id: 'movie_cn',
        kind: 'movie',
        trailerSource: {
            mid: '8465957',
            sourceSlug: 'bilibili_up_8465957',
            cacheRelativePath: '.cache/bilibili/up-8465957-videos.json',
            overridesRelativePath: 'scripts/data/movie_cn_trailer_overrides.json',
            searchSuffix: '乌鸦预告片'
        }
    };
    const backfilledItems = [
        {
            id: 999999,
            title: '测试影片',
            release_date: '2026-05-01',
            douban_rating: '8.4',
            douban_link_google: 'https://movie.douban.com/subject/999999/',
            douban_link_verified: true
        }
    ];

    const result = await applyCatalogTrailers({
        spec,
        completeItems: backfilledItems,
        latestItems: backfilledItems,
        existingItems: backfilledItems,
        rootDir: '/tmp',
        config: { enableSearchFallback: true },
        loadDatasetImpl: async () => ({ rows: [], overrides: [], metadata: { status: 'cache' } }),
        searchFallbackImpl: async () => [
            { bvid: 'BV1fallback', title: '《测试影片》官方预告', publishedAt: '2026-04-01T00:00:00.000Z' }
        ]
    });

    assert.equal(result.completeItems.length, 1);
    assert.equal(result.completeItems[0].id, 999999);
    assert.equal(result.completeItems[0].douban_rating, '8.4');
    assert.equal(result.completeItems[0].trailers[0].bvid, 'BV1fallback');
    assert.equal(result.latestItems[0].trailers[0].bvid, 'BV1fallback');
    assert.equal(result.trailersById.get('999999')[0].bvid, 'BV1fallback');
    assert.ok(result.sourceResults.some((source) => source.slug === 'bilibili_search_html'));
});

test('syncTrailersIntoItems replaces or removes trailers without mutating other fields', () => {
    const trailersById = new Map([['1', [{ bvid: 'BV1new', title: '新预告' }]]]);
    const synced = syncTrailersIntoItems(
        [
            { id: 1, title: '片甲', douban_rating: '7.5' },
            { id: 2, title: '片乙', trailers: [{ bvid: 'BVold', title: '旧预告' }] }
        ],
        trailersById
    );
    assert.equal(synced[0].douban_rating, '7.5');
    assert.equal(synced[0].trailers[0].bvid, 'BV1new');
    assert.equal(synced[1].trailers, undefined);
});

test('applyCatalogTrailers supports four-arg call without rootDir/existingItems and preserves trailers on upstream failure', async () => {
    const spec = {
        id: 'movie_cn',
        kind: 'movie',
        trailerSource: {
            mid: '8465957',
            sourceSlug: 'bilibili_up_8465957',
            cacheRelativePath: '.cache/bilibili/up-8465957-videos.json',
            overridesRelativePath: 'scripts/data/movie_cn_trailer_overrides.json',
            searchSuffix: '预告片'
        }
    };
    const completeItems = [
        {
            id: 101,
            title: '既有预告影片',
            release_date: '2026-05-01',
            trailers: [{ bvid: 'BV1keep', title: '保留预告' }]
        }
    ];
    const latestItems = [...completeItems];

    let capturedRootDir = null;
    const result = await applyCatalogTrailers({
        spec,
        completeItems,
        latestItems,
        config: { enableSearchFallback: false },
        loadDatasetImpl: async (params) => {
            capturedRootDir = params.rootDir;
            return {
                rows: [],
                overrides: [],
                metadata: { status: 'failed', message: 'http_503' }
            };
        }
    });

    assert.ok(capturedRootDir && typeof capturedRootDir === 'string');
    assert.equal(result.status, 'degraded');
    assert.equal(result.degraded, true);
    assert.equal(result.completeItems[0].trailers[0].bvid, 'BV1keep');
    assert.equal(result.latestItems[0].trailers[0].bvid, 'BV1keep');
    assert.equal(result.trailersById.get('101')[0].bvid, 'BV1keep');
    assert.equal(result.sourceResults[0].fetchError, 'http_503');

    // config.rootDir 覆盖默认值。
    let overrideRootDir = null;
    await applyCatalogTrailers({
        spec,
        completeItems,
        latestItems,
        config: { rootDir: '/tmp/custom-cinescope-root', enableSearchFallback: false },
        loadDatasetImpl: async (params) => {
            overrideRootDir = params.rootDir;
            return { rows: [], overrides: [], metadata: { status: 'cache' } };
        }
    });
    assert.equal(overrideRootDir, '/tmp/custom-cinescope-root');
});

test('applyCatalogTrailers restores existing trailers on failed full refresh without leaking across conflicts', async () => {
    const spec = {
        id: 'movie_cn',
        kind: 'movie',
        trailerSource: {
            mid: '8465957',
            sourceSlug: 'bilibili_up_8465957',
            cacheRelativePath: '.cache/bilibili/up-8465957-videos.json',
            overridesRelativePath: 'scripts/data/movie_cn_trailer_overrides.json',
            searchSuffix: '预告片'
        }
    };
    const freshComplete = [
        {
            id: 35736156,
            title: '流浪地球3',
            release_date: '2027-02-06',
            douban_link_google: 'https://movie.douban.com/subject/35736156/',
            douban_link_verified: true
        },
        {
            id: 100,
            tmdb_id: 100,
            title: '同名异片TMDB',
            release_date: '2026-05-01'
        }
    ];
    const existingItems = [
        {
            id: 35736156,
            title: '流浪地球3',
            release_date: '2027-02-06',
            douban_link_google: 'https://movie.douban.com/subject/35736156/',
            douban_link_verified: true,
            trailers: [{ bvid: 'BV1wandering3', title: '流浪地球3预告' }]
        },
        {
            id: 100,
            title: '旧豆瓣片100',
            release_date: '2026-01-01',
            douban_link_google: 'https://movie.douban.com/subject/100/',
            douban_link_verified: true,
            trailers: [{ bvid: 'BV1conflict', title: '不得串源预告' }]
        }
    ];

    const result = await applyCatalogTrailers({
        spec,
        completeItems: freshComplete,
        latestItems: freshComplete,
        existingItems,
        config: { enableSearchFallback: false },
        loadDatasetImpl: async () => ({
            rows: [],
            overrides: [],
            metadata: { status: 'failed', message: 'http_412' }
        })
    });

    assert.equal(result.status, 'degraded');
    assert.equal(result.degraded, true);
    assert.equal(result.completeItems[0].trailers[0].bvid, 'BV1wandering3');
    assert.equal(result.latestItems[0].trailers[0].bvid, 'BV1wandering3');
    assert.equal(result.trailersById.get('35736156')[0].bvid, 'BV1wandering3');
    // 冲突身份条目绝不串入旧豆瓣片预告。
    assert.equal(result.completeItems[1].trailers, undefined);
    assert.equal(result.latestItems[1].trailers, undefined);
    assert.equal(result.trailersById.has('100'), false);
});

test('applyCatalogTrailers degraded branch preserves latest-only trailers and refuses cross-subject trailer bleed', async () => {
    const spec = {
        id: 'tv_cn',
        kind: 'tv',
        trailerSource: {
            mid: '8465957',
            sourceSlug: 'bilibili_up_8465957',
            cacheRelativePath: '.cache/bilibili/up-8465957-videos.json',
            overridesRelativePath: 'scripts/data/tv_cn_trailer_overrides.json',
            searchSuffix: '预告片'
        }
    };
    const completeItems = [
        {
            id: 200,
            name: '心诉',
            seasons: [{
                season_number: 1,
                id: 200,
                douban_link_google: 'https://movie.douban.com/subject/200/',
                douban_link_verified: true
            }],
            trailers: [{ bvid: 'BV1xinsu_only', title: '心诉唯一预告' }]
        }
    ];
    const latestItems = [
        {
            id: 200,
            name: '同号异剧201',
            seasons: [{
                season_number: 1,
                id: 200,
                douban_link_google: 'https://movie.douban.com/subject/201/',
                douban_link_verified: true
            }]
        },
        {
            id: 300,
            name: '仅latest有预告剧',
            seasons: [{
                season_number: 1,
                id: 300,
                douban_link_google: 'https://movie.douban.com/subject/300/',
                douban_link_verified: true
            }],
            trailers: [{ bvid: 'BV1latest_only', title: 'latest独有预告' }]
        }
    ];

    const result = await applyCatalogTrailers({
        spec,
        completeItems,
        latestItems,
        config: { enableSearchFallback: false },
        loadDatasetImpl: async () => ({
            rows: [],
            overrides: [],
            metadata: { status: 'failed', message: 'http_412' }
        })
    });

    assert.equal(result.status, 'degraded');
    assert.equal(result.completeItems[0].trailers.length, 1);
    assert.equal(result.completeItems[0].trailers[0].bvid, 'BV1xinsu_only');
    // 同 ID 不同已验证豆瓣 subject (200 vs 201) 绝不串预告。
    assert.equal(result.latestItems[0].trailers, undefined);
    // latest 独有预告原样保留且纳入 trailersById。
    assert.equal(result.latestItems[1].trailers[0].bvid, 'BV1latest_only');
    assert.equal(result.trailersById.get('300')[0].bvid, 'BV1latest_only');
});

test('failed tv_cn feed isolates both snapshots even with partial search hits or same bare ids', async () => {
    const spec = createCategorySpecs({ endOfCurrentYear: '2026-12-31' }).find((row) => row.id === 'tv_cn');
    const show = (id, subject, name) => ({
        id, name, first_air_date: '2026-12-01',
        seasons: [{ id, douban_link_google: 'https://movie.douban.com/subject/' + subject + '/', douban_link_verified: true }]
    });
    const completeItems = [
        { ...show(200, 200, '心诉'), trailers: [{ bvid: 'BV1old200' }] },
        { id: 400, name: '老剧', first_air_date: '2021-01-01', trailers: [{ bvid: 'BV1old400' }] },
        show(500, 500, '确实命中')
    ];
    const latestItems = [
        show(200, 201, '同号异作'),
        { ...show(300, 300, '只在近期'), trailers: [{ bvid: 'BV1keep300' }] },
        { id: 400, name: '新剧', first_air_date: '2026-12-01' },
        show(500, 500, '确实命中')
    ];
    for (const searchRows of [[], [{ title: '《无关作品》官方预告', bvid: 'BV1unrelated' }]]) {
        const result = await applyCatalogTrailers({
            spec, completeItems, latestItems,
            config: { enableSearchFallback: true },
            loadDatasetImpl: async () => ({ rows: [], metadata: { status: 'failed' } }),
            searchWithCacheImpl: async () => searchRows,
            searchFallbackImpl: async () => [{ title: '《确实命中》官方预告', bvid: 'BV1hit' }]
        });
        assert.equal(result.degraded, true);
        assert.equal(result.completeItems[0].trailers[0].bvid, 'BV1old200');
        assert.equal(result.latestItems[0].trailers, undefined);
        assert.equal(result.latestItems[1].trailers[0].bvid, 'BV1keep300');
        assert.equal(result.latestItems[2].trailers, undefined);
        assert.equal(result.latestItems[3].trailers[0].bvid, 'BV1hit');
        assert.equal(result.trailersById.get('300')[0].bvid, 'BV1keep300');
    }
});

test('不同季不共用 TMDB 的旧预告，同名新预告无法区分季时不自动分配', async () => {
    const spec = { kind: 'tv', trailerSource: { sourceSlug: 'fixture' } };
    const first = {
        id: 61, name: '星球', tmdb_id: 500, first_air_date: '2026-12-10',
        seasons: [{ id: 601, season_number: '1' }]
    };
    const second = { ...first, id: 62, seasons: [{ id: 602, season_number: 2 }] };
    const old = { ...first, trailers: [{ bvid: 'BVseasonOne', title: '《星球第一季》预告' }] };
    for (const status of ['failed', 'cache', 'remote']) {
        const result = await applyCatalogTrailers({
            spec, completeItems: [first, second], latestItems: [second], existingItems: [old],
            loadDatasetImpl: async () => ({
                rows: [{ bvid: 'BVambiguous', title: '《星球》官方预告' }], metadata: { status }
            })
        });
        assert.deepEqual(result.completeItems[0].trailers, old.trailers);
        assert.equal(result.completeItems[1].trailers, undefined);
        assert.equal(result.latestItems[0].trailers, undefined);
        assert.equal(result.trailersById.has('62'), false);
    }
});

test('remote/cache 预告季号解析剥离 HTML 标签并识别 SxxExx，两层均拒绝跨季预告', async () => {
    const first = { id: 71, name: '漫长星球', tmdb_id: 500, seasons: [{ id: 701, season_number: 1 }] };
    for (const status of ['remote', 'cache']) {
        for (const title of [
            '《漫长星球第二季》官方预告',
            '《漫长星球 S02E01》官方预告',
            '《漫长星球》第<em class="keyword">二</em>季预告'
        ]) {
            const result = await applyCatalogTrailers({
                spec: { kind: 'tv', trailerSource: { sourceSlug: 'fixture' } },
                completeItems: [first], latestItems: [first],
                loadDatasetImpl: async () => ({
                    rows: [{ bvid: 'BVseasonTwo', title }],
                    metadata: { status }
                })
            });
            assert.equal(result.completeItems[0].trailers, undefined, `${status}:${title}`);
            assert.equal(result.latestItems[0].trailers, undefined, `${status}:${title}`);
        }
    }
});

test('人工覆盖指定 ID / subject 未命中或目标改名时绝不按标题错投给其他已核验 subject', async () => {
    const otherSubject = {
        id: 37354058, name: '成何体统', first_air_date: '2026-02-06',
        seasons: [{ id: 37354058, douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/37354058/' }]
    };
    const renamedTarget = {
        id: 36514978, name: '成何体统·改名版', first_air_date: '2026-02-06',
        seasons: [{ id: 36514978, douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/36514978/' }]
    };
    const override = {
        match: { itemId: 36514978, title: '成何体统' },
        trailers: [{ bvid: 'BV1yXnsz1EtX', title: '新剧《成何体统》发布预告' }]
    };

    // 复现 1：仅留同名另一已验证 subject 37354058 时，36514978 的覆盖必须跳过，绝不写入 37354058
    const missingTarget = await applyCatalogTrailers({
        spec: { kind: 'tv', trailerSource: { sourceSlug: 'fixture' } },
        completeItems: [otherSubject], latestItems: [otherSubject],
        loadDatasetImpl: async () => ({ metadata: { status: 'remote' }, rows: [], overrides: [override] })
    });
    assert.equal(missingTarget.completeItems[0].trailers, undefined);
    assert.equal(missingTarget.latestItems[0].trailers, undefined);

    // 复现 2：36514978 改名且另一同名 subject 37354058 在场时，必须精准投递给 36514978，绝不投给 37354058
    const renamedResult = await applyCatalogTrailers({
        spec: { kind: 'tv', trailerSource: { sourceSlug: 'fixture' } },
        completeItems: [otherSubject, renamedTarget], latestItems: [otherSubject, renamedTarget],
        loadDatasetImpl: async () => ({ metadata: { status: 'remote' }, rows: [], overrides: [override] })
    });
    assert.equal(renamedResult.completeItems[0].trailers, undefined);
    assert.equal(renamedResult.latestItems[0].trailers, undefined);
    assert.equal(renamedResult.completeItems[1].trailers[0].bvid, 'BV1yXnsz1EtX');
    assert.equal(renamedResult.latestItems[1].trailers[0].bvid, 'BV1yXnsz1EtX');
});

test('历史预告补缺先在完整历史集合判定身份唯一，同 TMDB 双季仅一季有预告时缺季条目拒绝错领', async () => {
    const oldSeason1 = {
        id: 61, name: '星球', tmdb_id: 500, first_air_date: '2025-01-01',
        seasons: [{ id: 601, season_number: 1 }],
        trailers: [{ bvid: 'BVseasonOne', title: '《星球第一季》预告' }]
    };
    const oldSeason2NoTrailer = {
        id: 62, name: '星球', tmdb_id: 500, first_air_date: '2026-01-01',
        seasons: [{ id: 602, season_number: 2 }]
    };
    const seasonlessTarget = {
        id: 63, name: '星球', tmdb_id: 500, first_air_date: '2026-01-01',
        seasons: [{ id: 603, season_number: null }]
    };
    const result = await applyCatalogTrailers({
        spec: { kind: 'tv', trailerSource: { sourceSlug: 'fixture' } },
        completeItems: [seasonlessTarget],
        latestItems: [seasonlessTarget],
        existingItems: [oldSeason1, oldSeason2NoTrailer],
        loadDatasetImpl: async () => ({ metadata: { status: 'failed' }, rows: [] })
    });
    assert.equal(result.completeItems[0].trailers, undefined);
    assert.equal(result.latestItems[0].trailers, undefined);
});

test('同名作品的人工覆盖按指定 ID 或已验证 subject 定位，不被列表顺序抢占', async () => {
    const unrelated = { id: 33, tmdb_id: 33, name: '成何体统', first_air_date: '2025-06-28' };
    const intended = {
        id: 280632, name: '成何体统', first_air_date: '2026-02-06',
        seasons: [{ douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/36514978/' }]
    };
    for (const itemId of [280632, 36514978]) {
        const result = await applyCatalogTrailers({
            spec: { kind: 'tv', trailerSource: { sourceSlug: 'fixture' } },
            completeItems: [unrelated, intended], latestItems: [intended],
            loadDatasetImpl: async () => ({
                metadata: { status: 'remote' }, rows: [],
                overrides: [{ match: { itemId, title: '成何体统' }, trailers: [{ bvid: 'BVmanual', title: '《成何体统》预告' }] }]
            })
        });
        assert.equal(result.completeItems[0].trailers, undefined);
        assert.equal(result.completeItems[1].trailers[0].bvid, 'BVmanual');
        assert.equal(result.latestItems[0].trailers[0].bvid, 'BVmanual');
    }
});
