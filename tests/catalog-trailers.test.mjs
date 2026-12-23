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
