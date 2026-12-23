import test from 'node:test';
import assert from 'node:assert/strict';

import { applyFilters, getVerifiedDoubanRating } from '../js/modules/filters.js';
import {
    extractDoubanSubjectId,
    normalizeBoxOffice,
    normalizeTrailerEmbedUrl,
    normalizeTvHeat
} from '../js/modules/catalog-normalizer.js';
import { resolveSubjectId } from '../js/modules/mobile-shell.js';
import { resolvePosterThumbnail, resolvePosterUrl } from '../js/modules/poster-url.js';
import { loadCategoryData } from '../js/modules/data-loader.js';
import { getShareRealtimeMetrics } from '../share.js';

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

test('resolveSubjectId only matches verified Douban links and never falls back to raw item IDs', () => {
    assert.equal(resolveSubjectId({ id: '999999-1-2026-01-01', doubanVerified: false, doubanSubjectId: '123456' }), null);
    assert.equal(resolveSubjectId({ id: '999999-1-2026-01-01', doubanVerified: true, doubanLink: '' }), null);
    assert.equal(
        resolveSubjectId({
            id: '999999-1-2026-01-01',
            doubanVerified: true,
            doubanLink: 'https://movie.douban.com/subject/35736156/'
        }),
        '35736156'
    );
    assert.equal(extractDoubanSubjectId('https://www.themoviedb.org/tv/12345'), null);
});

test('normalizeTrailerEmbedUrl survives malformed URLs without throwing', () => {
    assert.equal(normalizeTrailerEmbedUrl('http://[::1', ''), '');
    assert.equal(
        normalizeTrailerEmbedUrl('http://[::1', 'BV1safe00001'),
        'https://player.bilibili.com/player.html?bvid=BV1safe00001&page=1&qn=64&high_quality=1'
    );
});

test('realtime normalizers and share metrics expose stale_upstream snapshot date', () => {
    const boxOffice = normalizeBoxOffice(
        { rank: 1, movie_name: '测试片', real_time_box_office: '100万', box_office_rate: '10%' },
        { status: 'stale_upstream', last_updated: '2026-08-12T14:50:20.877Z', message: 'upstream 403' }
    );
    assert.equal(boxOffice.stale, true);
    assert.equal(boxOffice.snapshotUpdatedAt, '2026-08-12T14:50:20.877Z');

    const metrics = getShareRealtimeMetrics({ kind: 'movie', boxOffice });
    assert.match(metrics[0].detail, /快照 2026-08-12/);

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

test('loadCategoryData does not permanently cache failed realtime payload fetches', async () => {
    const originalFetch = globalThis.fetch;
    let maoyanAttempts = 0;

    globalThis.fetch = async (url) => {
        if (String(url).includes('maoyan_box_office')) {
            maoyanAttempts += 1;
            if (maoyanAttempts === 1) {
                return { ok: false, status: 503, async json() { return {}; } };
            }
            return {
                ok: true,
                async json() {
                    return {
                        metadata: { status: 'ok', last_updated: '2026-12-23T00:00:00.000Z' },
                        movies: [{ rank: 1, movie_name: '重试电影', real_time_box_office: '500万' }]
                    };
                }
            };
        }
        return {
            ok: true,
            async json() {
                return {
                    metadata: { last_updated: '2026-12-23T00:00:00.000Z' },
                    movies: [{ id: 'm1', title: '重试电影', release_date: '2026-12-20' }]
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

        await loadCategoryData('movie_cn', 'complete', categoryState, { forceRefresh: true });
        assert.equal(maoyanAttempts, 2);
        assert.equal(categoryState.movie_cn.items[0].boxOffice?.realTimeBoxOffice, '500万');
    } finally {
        globalThis.fetch = originalFetch;
    }
});
