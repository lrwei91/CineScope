import test from 'node:test';
import assert from 'node:assert/strict';

import {
    dedupeCatalogByStableId,
    extractVerifiedDoubanSubjectId,
    getRawDoubanLinkVerified,
    hasConflictingCatalogIdentity,
    resolveStableIdConflicts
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
            douban_link_verified: true,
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

    // 解决冲突后 ID 唯一且绝不跨作品合并，豆瓣主 ID 保持原值。
    const conflictFree = resolveStableIdConflicts('movie', rows);
    assert.equal(conflictFree.length, 2);
    assert.equal(conflictFree[0].id, 100);
    assert.notEqual(conflictFree[1].id, 100);
    assert.equal(conflictFree[1].tmdb_id, 100);
    assert.equal(new Set(conflictFree.map((item) => String(item.id))).size, 2);
});

test('dedupeCatalogByStableId rejects string "false" verified flag and never merges ratings across sources', () => {
    const stringFalse = {
        id: 500,
        title: '伪验证片',
        douban_link_google: 'https://movie.douban.com/subject/500/',
        douban_link_verified: 'false',
        douban_rating: '9.9'
    };
    assert.equal(getRawDoubanLinkVerified('movie', stringFalse), false);

    const verifiedOld = {
        id: 500,
        title: '已核验片',
        douban_link_google: 'https://movie.douban.com/subject/500/',
        douban_link_verified: true,
        douban_rating: '8.5',
        rating_count: 1000
    };
    const merged = dedupeCatalogByStableId('movie', [stringFalse, verifiedOld]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].douban_link_verified, true);
    assert.equal(merged[0].douban_rating, '8.5');
    assert.equal(merged[0].rating_count, 1000);

    // 双方均未核验时，绝不泄漏 true 到未核验链接。
    const unverifiedNew = {
        id: 501,
        title: '新未核验',
        douban_link_google: 'https://movie.douban.com/subject/501/',
        douban_link_verified: false
    };
    const unverifiedStringFalse = {
        id: 501,
        title: '旧字符串false',
        douban_link_google: 'https://movie.douban.com/subject/501/',
        douban_link_verified: 'false',
        douban_rating: '9.1'
    };
    const mergedUnverified = dedupeCatalogByStableId('movie', [unverifiedNew, unverifiedStringFalse]);
    assert.equal(mergedUnverified[0].douban_link_verified, false);
});
