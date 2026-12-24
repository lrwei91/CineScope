import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFilters } from '../js/modules/filters.js';
import { normalizePayload } from '../js/modules/catalog-normalizer.js';
import { sameCatalogItems } from '../js/modules/catalog-view.js';
import { attachDoubanStatus, getDoubanStatuses } from '../js/modules/douban-sync.js';

const filters = { searchQuery: '', selectedRating: '全部', selectedGenres: [], specialFilterMode: null };
const movie = (overrides = {}) => ({ title: '作品', subtitle: '', date: '2020-01-01', genres: [], doubanVerified: true, doubanRating: 8, ...overrides });

test('collection sync preserves unchanged items and updates status without mutating input', () => {
    const item = movie({
        doubanVerified: true,
        doubanLink: 'https://movie.douban.com/subject/123/',
        doubanSubjectId: '123',
        doubanCollectionStatus: null
    });
    assert.equal(attachDoubanStatus(item), item);
    const statuses = getDoubanStatuses();
    try {
        statuses['123'] = { status: 'watched' };
        const updated = attachDoubanStatus(item);
        assert.notEqual(updated, item);
        assert.equal(updated.doubanCollectionStatus, 'watched');
        assert.equal(item.doubanCollectionStatus, null);
        assert.equal(attachDoubanStatus(updated), updated);
        delete statuses['123'];
        assert.equal(attachDoubanStatus(updated).doubanCollectionStatus, null);
    } finally {
        delete statuses['123'];
    }
});

test('search includes aliases and synopsis, with case and whitespace normalization', () => {
    const items = [movie({ aka: ['Alternate Title'] }), movie({ title: '另一部', overview: '侦探寻找失踪线索' })];
    assert.deepEqual(applyFilters(items, { ...filters, searchQuery: ' ALTERNATE ' }, 'movie_cn').filteredPastAndPresentItems, [items[0]]);
    assert.deepEqual(applyFilters(items, { ...filters, searchQuery: '失踪' }, 'movie_cn').filteredPastAndPresentItems, [items[1]]);
});

test('combined filters retain ordering and exclude unrated animation without mutating input', () => {
    const items = [movie({ doubanRating: 7 }), movie({ genres: ['动画'], doubanRating: null }), movie({ doubanRating: 9 }), movie({ date: '2019-01-01', doubanRating: 10 })];
    const snapshot = structuredClone(items);
    assert.deepEqual(applyFilters(items, filters, 'movie_cn').filteredPastAndPresentItems, [items[2], items[0], items[3]]);
    assert.deepEqual(applyFilters(items, { ...filters, selectedRating: '> 8 分' }, 'movie_cn').filteredPastAndPresentItems, [items[2], items[3]]);
    assert.deepEqual(applyFilters(items, { ...filters, selectedGenres: ['动画'] }, 'movie_cn').filteredPastAndPresentItems, []);
    assert.deepEqual(items, snapshot);
});

test('recent high score excludes invalid dates and preserves rating-first order', () => {
    const today = new Date();
    const date = `${today.getFullYear()}-01-01`;
    const items = [movie({ date, doubanRating: 8 }), movie({ date, doubanRating: 9 }), movie({ date: 'invalid', doubanRating: 10 })];
    const result = applyFilters(items, { ...filters, specialFilterMode: 'recent_high_score' }, 'movie_cn');
    assert.deepEqual(result.filteredPastAndPresentItems, [items[1], items[0]]);
});

test('visible catalog comparison detects order, metadata, collection and trailer changes', () => {
    const items = [movie(), movie({ title: '第二部' })];
    assert.equal(sameCatalogItems(items, structuredClone(items)), true);
    assert.equal(sameCatalogItems(items, [...items].reverse()), false);
    assert.equal(sameCatalogItems(items, items.slice(0, 1)), false);
    for (const change of [{ doubanCollectionStatus: 'collect' }, { overview: '更新简介' }, { trailers: [{ bvid: 'BV1' }] }]) {
        assert.equal(sameCatalogItems(items, [{ ...items[0], ...change }, items[1]]), false);
    }
});

function permute(list) {
    if (list.length <= 1) return [list];
    const result = [];
    for (let i = 0; i < list.length; i += 1) {
        const rest = [...list.slice(0, i), ...list.slice(i + 1)];
        for (const sub of permute(rest)) {
            result.push([list[i], ...sub]);
        }
    }
    return result;
}

test('normalizePayload mergeCatalogItems retains tmdbId/imdbId and bridges 3-row and 4-row external keys independent of input order', () => {
    const tvRowVerifiedTmdb = {
        id: 'row-verified-tmdb',
        name: '海贼王(真人版)第二季特别节目',
        tmdb_id: 111110,
        imdb_id: null,
        seasons: [{
            id: 's-1',
            season_number: 2,
            air_date: '2026-03-10',
            douban_link_google: 'https://movie.douban.com/subject/36600001/',
            douban_link_verified: true,
            douban_rating: '8.5'
        }]
    };
    const tvRowBridgeTmdbImdb = {
        id: 'row-bridge',
        name: '海贼王(真人版)第二季特别节目',
        tmdb_id: 111110,
        imdb_id: 'tt36600001',
        seasons: [{
            id: 's-2',
            season_number: 2,
            air_date: '2026-03-10'
        }]
    };
    const tvRowImdbOnly = {
        id: 'row-imdb-only',
        name: '海贼王(真人版)第二季特别节目',
        tmdb_id: null,
        imdb_id: 'tt36600001',
        seasons: [{
            id: 's-3',
            season_number: 2,
            air_date: '2026-03-10',
            overview: '特别节目简介'
        }]
    };
    const tvRowUnverifiedDoubanImdb = {
        id: 'row-unverified',
        name: '海贼王(真人版)第二季特别节目',
        tmdb_id: null,
        imdb_id: 'tt36600001',
        seasons: [{
            id: 's-4',
            season_number: 2,
            air_date: '2026-03-10',
            douban_link_google: 'https://movie.douban.com/subject/99999999/',
            douban_link_verified: false,
            douban_rating: '9.9'
        }]
    };

    // 3 行跨外部键（douban+tmdb / tmdb+imdb / imdb-only）全 6 种排列均收敛为 1 条且保留 tmdbId 与 imdbId
    for (const order of permute([tvRowVerifiedTmdb, tvRowBridgeTmdbImdb, tvRowImdbOnly])) {
        const normalized = normalizePayload({ shows: order }, { id: 'tv_us', kind: 'tv' });
        assert.equal(normalized.length, 1);
        assert.equal(normalized[0].tmdbId, 111110);
        assert.equal(normalized[0].imdbId, 'tt36600001');
        assert.equal(normalized[0].tmdbUrl, 'https://www.themoviedb.org/tv/111110');
        assert.equal(normalized[0].imdbUrl, 'https://www.imdb.com/title/tt36600001/');
        assert.equal(normalized[0].doubanSubjectId, '36600001');
        assert.equal(normalized[0].doubanVerified, true);
        assert.equal(normalized[0].doubanRating, '8.5');
    }

    // 4 行跨外部键（含未核验豆瓣行）全 24 种排列均收敛为 1 条，保留双侧内部 ID 且不污染已核验豆瓣信息
    for (const order of permute([tvRowVerifiedTmdb, tvRowBridgeTmdbImdb, tvRowImdbOnly, tvRowUnverifiedDoubanImdb])) {
        const normalized = normalizePayload({ shows: order }, { id: 'tv_us', kind: 'tv' });
        assert.equal(normalized.length, 1);
        assert.equal(normalized[0].tmdbId, 111110);
        assert.equal(normalized[0].imdbId, 'tt36600001');
        assert.equal(normalized[0].doubanSubjectId, '36600001');
        assert.equal(normalized[0].doubanVerified, true);
        assert.equal(normalized[0].doubanRating, '8.5');
    }

    // Movie 3 行跨外部键桥接全 6 种排列同样保留 tmdbId/imdbId
    const movieVerified = {
        id: 'm-1',
        title: '测试跨键电影',
        release_date: '2026-06-01',
        tmdb_id: 222220,
        douban_link_google: 'https://movie.douban.com/subject/37700001/',
        douban_link_verified: true,
        douban_rating: '7.8'
    };
    const movieBridge = {
        id: 'm-2',
        title: '测试跨键电影',
        release_date: '2026-06-01',
        tmdb_id: 222220,
        imdb_id: 'tt37700001'
    };
    const movieImdbOnly = {
        id: 'm-3',
        title: '测试跨键电影',
        release_date: '2026-06-01',
        imdb_id: 'tt37700001',
        overview: '完整简介'
    };
    for (const order of permute([movieVerified, movieBridge, movieImdbOnly])) {
        const normalized = normalizePayload({ movies: order }, { id: 'movie_cn', kind: 'movie' });
        assert.equal(normalized.length, 1);
        assert.equal(normalized[0].tmdbId, 222220);
        assert.equal(normalized[0].imdbId, 'tt37700001');
        assert.equal(normalized[0].imdbUrl, 'https://www.imdb.com/title/tt37700001/');
        assert.equal(normalized[0].doubanSubjectId, '37700001');
    }
});
