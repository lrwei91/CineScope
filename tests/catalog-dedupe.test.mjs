import test from 'node:test';
import assert from 'node:assert/strict';

import {
    dedupeCatalogByStableId,
    extractVerifiedDoubanSubjectId,
    hasConflictingCatalogIdentity
} from '../scripts/lib/catalog-dedupe.mjs';

test('dedupeCatalogByStableId keeps the richer row and merges aliases and trailers', () => {
    const rows = dedupeCatalogByStableId('movie', [
        {
            id: 1,
            title: '旧标题',
            aka: ['别名'],
            networks: [{ id: 10, name: '平台' }],
            trailers: [{ bvid: 'BV1', title: 'A' }]
        },
        {
            id: 1,
            title: '正式标题',
            original_title: 'Original',
            douban_link_google: 'https://movie.douban.com/subject/1/',
            douban_rating: '8.0',
            networks: [{ id: 10, name: '平台' }],
            trailers: [{ bvid: 'BV2', title: 'B' }]
        }
    ]);

    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, '正式标题');
    assert.deepEqual(rows[0].trailers.map((trailer) => trailer.bvid), ['BV2', 'BV1']);
    assert.ok(rows[0].aka.includes('旧标题'));
    assert.ok(rows[0].aka.includes('别名'));
    assert.equal(rows[0].networks.length, 1);
});

test('extractVerifiedDoubanSubjectId enforces verified flag, HTTPS, standard host, no port or userinfo', () => {
    assert.equal(extractVerifiedDoubanSubjectId('https://movie.douban.com/subject/12345/', true), '12345');
    assert.equal(extractVerifiedDoubanSubjectId('https://m.douban.com/movie/subject/67890/', true), '67890');
    assert.equal(extractVerifiedDoubanSubjectId('https://movie.douban.com/subject/12345/', false), null);
    assert.equal(extractVerifiedDoubanSubjectId('http://movie.douban.com/subject/12345/', true), null);
    assert.equal(extractVerifiedDoubanSubjectId('https://movie.douban.com:8443/subject/12345/', true), null);
    assert.equal(extractVerifiedDoubanSubjectId('https://user:pass@movie.douban.com/subject/12345/', true), null);
    assert.equal(extractVerifiedDoubanSubjectId('https://evil.example/subject/12345/', true), null);
});

test('hasConflictingCatalogIdentity and dedupeCatalogByStableId refuse to merge conflicting identities', () => {
    const doubanItem = {
        id: 100,
        title: '豆瓣片',
        douban_link_google: 'https://movie.douban.com/subject/100/',
        douban_link_verified: true
    };
    const tmdbCollision = {
        id: 100,
        tmdb_id: 100,
        title: 'TMDB同号异片'
    };
    const otherDouban = {
        id: 100,
        title: '另一豆瓣片',
        douban_link_google: 'https://movie.douban.com/subject/999/',
        douban_link_verified: true
    };

    assert.equal(hasConflictingCatalogIdentity('movie', doubanItem, tmdbCollision), true);
    assert.equal(hasConflictingCatalogIdentity('movie', doubanItem, otherDouban), true);

    const rows = dedupeCatalogByStableId('movie', [doubanItem, tmdbCollision]);
    assert.equal(rows.length, 2);
});
