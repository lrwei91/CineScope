import test from 'node:test';
import assert from 'node:assert/strict';

import {
    dedupeCatalogByStableId,
    extractVerifiedDoubanSubjectId,
    getRawDoubanLinkVerified,
    getRawDoubanMeta,
    selectCoherentDoubanFields,
    hasConflictingCatalogIdentity,
    resolveStableIdConflicts
} from '../scripts/lib/catalog-dedupe.mjs';

test('dedupeCatalogByStableId keeps the richer row and merges aliases and trailers', () => {
    const rows = dedupeCatalogByStableId('movie', [
        {
            id: 1,
            tmdb_id: 1201,
            title: '旧标题',
            aka: ['别名'],
            networks: [{ id: 10, name: '平台' }],
            trailers: [{ bvid: 'BV1', title: 'A' }]
        },
        {
            id: 1,
            tmdb_id: 1201,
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
        tmdb_id: 1202,
        title: '伪验证片',
        douban_link_google: 'https://movie.douban.com/subject/500/',
        douban_link_verified: 'false',
        douban_rating: '9.9'
    };
    assert.equal(getRawDoubanLinkVerified('movie', stringFalse), false);

    const verifiedOld = {
        id: 500,
        tmdb_id: 1202,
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
        tmdb_id: 1203,
        title: '新未核验',
        douban_link_google: 'https://movie.douban.com/subject/501/',
        douban_link_verified: false
    };
    const unverifiedStringFalse = {
        id: 501,
        tmdb_id: 1203,
        title: '旧字符串false',
        douban_link_google: 'https://movie.douban.com/subject/501/',
        douban_link_verified: 'false',
        douban_rating: '9.1'
    };
    const mergedUnverified = dedupeCatalogByStableId('movie', [unverifiedNew, unverifiedStringFalse]);
    assert.equal(mergedUnverified[0].douban_link_verified, false);
});

test('round 4: TV rating counts stay coherent with first season and resolveStableIdConflicts syncs season id and rejects unresolvable collisions', () => {
    const existingShow = {
        id: 37463990,
        tmdb_id: 300451,
        name: '疾风劲草',
        rating_count: 19758,
        rating_star_count: 3.5,
        seasons: [{
            season_number: 1,
            id: 37463990,
            air_date: '2026-12-04',
            douban_rating: '6.6',
            douban_link_google: 'https://movie.douban.com/subject/37463990/',
            douban_link_verified: true
        }]
    };
    const unratedTmdbUpdate = {
        id: 37463990,
        tmdb_id: 300451,
        name: '疾风劲草',
        rating_count: null,
        rating_star_count: null,
        seasons: [{
            season_number: 1,
            id: 37463990,
            air_date: '2026-12-04',
            douban_rating: null,
            douban_link_google: null,
            douban_link_verified: false
        }]
    };
    const unverifiedCounter = {
        id: 37463990,
        tmdb_id: 300451,
        name: '疾风劲草',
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
    };

    const dedupedKeepCounts = dedupeCatalogByStableId('tv', [unratedTmdbUpdate, existingShow]);
    assert.equal(dedupedKeepCounts[0].seasons[0].douban_rating, '6.6');
    assert.equal(dedupedKeepCounts[0].rating_count, 19758);
    assert.equal(dedupedKeepCounts[0].rating_star_count, 3.5);

    const dedupedNoMix = dedupeCatalogByStableId('tv', [unverifiedCounter, existingShow]);
    assert.equal(dedupedNoMix[0].seasons[0].douban_rating, '6.6');
    assert.equal(dedupedNoMix[0].rating_count, 19758);
    assert.equal(dedupedNoMix[0].rating_star_count, 3.5);

    // 同号新旧双剧：保留已验证豆瓣主 ID 与首季 ID，为确有真实 tmdb_id 的冲突剧同步重写顶层与首季 ID。
    const doubanTv = {
        id: 100,
        name: '豆瓣剧100',
        seasons: [{
            season_number: 1,
            id: 100,
            douban_link_google: 'https://movie.douban.com/subject/100/',
            douban_link_verified: true
        }]
    };
    const tmdbTv = {
        id: 100,
        tmdb_id: 100,
        name: 'TMDB同号剧100',
        seasons: [{ season_number: 1, id: 100 }]
    };
    const resolvedTv = resolveStableIdConflicts('tv', [doubanTv, tmdbTv]);
    assert.equal(resolvedTv[0].id, 100);
    assert.equal(resolvedTv[0].seasons[0].id, 100);
    assert.equal(resolvedTv[1].id, 1_000_000_100);
    assert.equal(resolvedTv[1].seasons[0].id, 1_000_000_100);
    assert.equal(resolvedTv[1].tmdb_id, 100);

    // 缺真实 tmdb_id 无法无损解冲时直接抛错，绝不从裸 ID 合成 tmdb_id。
    assert.throws(
        () => resolveStableIdConflicts('tv', [doubanTv, { id: 100, name: '无tmdb_id冲突剧', seasons: [{ season_number: 1, id: 100 }] }]),
        /lacks a valid real tmdb_id/
    );

    // 不同已验证豆瓣 subject 同号直接抛错。
    assert.throws(
        () =>
            resolveStableIdConflicts('tv', [
                doubanTv,
                {
                    id: 100,
                    name: '异subject冲突剧',
                    seasons: [{
                        season_number: 1,
                        id: 100,
                        douban_link_google: 'https://movie.douban.com/subject/200/',
                        douban_link_verified: true
                    }]
                }
            ]),
        /distinct verified Douban subjects/
    );
});

test('TV scores select one source including both counts and reject mismatched top-level links', () => {
    const season = {
        id: 44, season_number: 1, douban_link_google: 'https://movie.douban.com/subject/44/',
        douban_link_verified: true, douban_rating: '6.6'
    };
    const old = { id: 44, seasons: [season], rating_count: 19758, rating_star_count: 3.5 };
    const fresh = { ...old, seasons: [{ ...season, douban_rating: null }], rating_count: 9876, rating_star_count: 2 };
    const fields = selectCoherentDoubanFields(fresh.seasons[0], season, fresh, old);
    assert.deepEqual([fields.douban_rating, fields.rating_count, fields.rating_star_count], ['6.6', 19758, 3.5]);
    const conflict = {
        ...old, douban_link_google: 'https://movie.douban.com/subject/45/', douban_link_verified: false,
        rating_count: 9999, rating_star_count: 2
    };
    const meta = getRawDoubanMeta('tv', conflict);
    assert.deepEqual([meta.rating, meta.ratingCount, meta.ratingStarCount], ['6.6', null, null]);
    const [merged] = dedupeCatalogByStableId('tv', [fresh, conflict]);
    assert.deepEqual([merged.seasons[0].douban_rating, merged.rating_count, merged.rating_star_count], ['6.6', null, null]);
    const newScore = selectCoherentDoubanFields({ ...season, douban_rating: '8.0' }, season, {}, old);
    assert.deepEqual([newScore.douban_rating, newScore.rating_count, newScore.rating_star_count], ['8.0', null, null]);
});

test('same bare id requires a shared identity, and allocation never coerces untrusted TMDB ids', () => {
    const verified = {
        id: 333, name: '新剧', first_air_date: '2026-12-01',
        seasons: [{ id: 333, douban_link_verified: true, douban_link_google: 'https://movie.douban.com/subject/333/' }]
    };
    const other = { id: 333, name: '异作', first_air_date: '2023-05-05', seasons: [{ id: 333 }] };
    for (const tmdb_id of [true, false, [31], {}, 0, -1, 4.5, '31 ', '9007199254740993']) {
        const distinct = dedupeCatalogByStableId('tv', [verified, { ...other, tmdb_id }]);
        assert.equal(distinct.length, 2);
        assert.throws(() => resolveStableIdConflicts('tv', distinct), /lacks a valid real tmdb_id/);
    }
    assert.equal(dedupeCatalogByStableId('tv', [other, { ...other, first_air_date: '2023-01-01' }]).length, 1);
    const [first, second] = resolveStableIdConflicts('tv', [{ ...other, id: 201, tmdb_id: '31' }, verified]);
    assert.equal(first.id, 201);
    assert.notEqual(first.seasons[0].id, 333);
    assert.equal(second.seasons[0].id, 333);
    const merged = resolveStableIdConflicts('tv', [{ ...other, id: 205, tmdb_id: 55 }, { ...verified, tmdb_id: 55 }]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].id, 333);
    assert.equal(merged[0].seasons[0].id, 333);
});

test('季号是共享身份的硬性约束，字符串和数值季号按整数对齐', () => {
    const first = { id: 11, name: '星球', tmdb_id: 500, seasons: [{ id: 121, season_number: '1' }] };
    const second = { ...first, seasons: [{ id: 121, season_number: 2 }] };
    assert.equal(hasConflictingCatalogIdentity('tv', first, second), true);
    assert.equal(dedupeCatalogByStableId('tv', [first, second]).length, 2);
    const split = resolveStableIdConflicts('tv', [first, { ...second, id: 12 }]);
    assert.equal(split.length, 2);
    assert.notEqual(split[0].seasons[0].id, split[1].seasons[0].id);
    const same = { ...first, seasons: [{ id: 121, season_number: 1 }] };
    const [merged] = dedupeCatalogByStableId('tv', [first, same]);
    assert.equal(merged.seasons.length, 1);
    assert.equal(merged.seasons[0].season_number, 1);
    assert.equal(resolveStableIdConflicts('tv', [first, { ...same, id: 12 }]).length, 1);
    for (const name of [
        '星球第二季',
        '星球第2季',
        'Planet Season 2',
        '星球 S02',
        '《星球 S02E01》官方预告',
        '《星球》第<em class="keyword">二</em>季预告'
    ]) {
        assert.equal(hasConflictingCatalogIdentity('tv', first, { ...first, name }), true, name);
    }
});

test('首季 ID 冲突消解要求明确同季，禁止把 season_number: null 与 season_number: 2 合并', () => {
    const unknownSeason = { id: 903, name: '剧X', tmdb_id: 500, seasons: [{ id: 121, season_number: null }] };
    const seasonTwo = { id: 902, name: '剧X', tmdb_id: 500, seasons: [{ id: 121, season_number: 2 }] };
    for (const order of [[unknownSeason, seasonTwo], [seasonTwo, unknownSeason]]) {
        const resolved = resolveStableIdConflicts('tv', order);
        assert.equal(resolved.length, 2);
        assert.equal(resolved.find((r) => r.id === 903).seasons.length, 1);
        assert.equal(resolved.find((r) => r.id === 903).seasons[0].season_number, null);
        assert.equal(resolved.find((r) => r.id === 902).seasons.length, 1);
        assert.equal(resolved.find((r) => r.id === 902).seasons[0].season_number, 2);
        assert.notEqual(resolved[0].seasons[0].id, resolved[1].seasons[0].id);
    }

    // 标题含“第二季”但原始 seasons[0].season_number 为 null 时，同样禁止与显式 season_number: 2 合并出重复季 ID
    const titledUnknownSeason = { id: 904, name: '剧X第二季', tmdb_id: 500, seasons: [{ id: 121, season_number: null }] };
    const explicitSeasonTwo = { id: 905, name: '剧X第二季', tmdb_id: 500, seasons: [{ id: 121, season_number: 2 }] };
    for (const order of [[titledUnknownSeason, explicitSeasonTwo], [explicitSeasonTwo, titledUnknownSeason]]) {
        const resolved = resolveStableIdConflicts('tv', order);
        assert.equal(resolved.length, 2);
        const nullRow = resolved.find((r) => r.id === 904);
        const explicitRow = resolved.find((r) => r.id === 905);
        assert.equal(nullRow.seasons.length, 1);
        assert.equal(nullRow.seasons[0].season_number, null);
        assert.equal(explicitRow.seasons.length, 1);
        assert.equal(explicitRow.seasons[0].season_number, 2);
        assert.notEqual(nullRow.seasons[0].id, explicitRow.seasons[0].id);
        const allSeasonIds = resolved.flatMap((r) => r.seasons.map((s) => String(s.id)));
        assert.equal(new Set(allSeasonIds).size, allSeasonIds.length);
    }
});
