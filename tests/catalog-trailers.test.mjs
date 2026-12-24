import test from 'node:test';
import assert from 'node:assert/strict';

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
