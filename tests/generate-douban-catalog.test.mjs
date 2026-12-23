import test from 'node:test';
import assert from 'node:assert/strict';

import {
    backfillFromExistingItems,
    createDoubanLookup,
    dedupeByNameAndYear,
    extractSubjectDate,
    fetchDoubanUserStatuses,
    findDoubanMatch,
    isAllowedPosterUrl,
    isSuspiciousDoubanPeopleHtml,
    isValidPosterBuffer,
    mergeTmdbFallbackIntoItem,
    normalizeDoubanTvEntry,
    pickBestTmdbSearchResult,
    resolveCategoryPayloadsWithPairFallback,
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
    const spec = { id: 'tv_cn', kind: 'tv' };
    const prevLatest = { metadata: { total_items: 1 }, shows: [{ id: 1, name: '旧剧', first_air_date: '2026-01-01', seasons: [{}] }] };
    const prevComplete = {
        metadata: { total_items: 2 },
        shows: [
            { id: 1, name: '旧剧', first_air_date: '2026-01-01', seasons: [{}] },
            { id: 2, name: '旧剧二', first_air_date: '2025-06-01', seasons: [{}] }
        ]
    };
    const resolved = resolveCategoryPayloadsWithPairFallback(
        spec,
        {
            latestPayload: { shows: [] },
            completePayload: { shows: [] },
            fallbackSummary: { total: 1, byStatus: [['503', 1]], sampleIds: ['1'] },
            report: { counts: { latest: 0, complete: 0 } }
        },
        prevLatest,
        prevComplete
    );
    assert.equal(resolved.latestPayload.shows.length, 1);
    assert.equal(resolved.completePayload.shows.length, 2);
    assert.equal(resolved.report.counts.latest, 1);
    assert.equal(resolved.report.counts.complete, 2);
    assert.equal(resolved.report.quality.total_items, 2);
    assert.equal(resolved.report.fallback_summary.preserved_previous_snapshot, true);
    assert.match(resolved.warning, /preserved paired previous snapshot/);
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
        { id: 2, title: '片名', release_date: '2026-05-01', douban_link_google: 'https://movie.douban.com/subject/2/' },
        { id: 3, title: '片名', release_date: '2026-05-02' }
    ]);
    assert.deepEqual(deduped.map((item) => item.id), [2, 3]);
    assert.equal(isAllowedPosterUrl('https://img9.doubanio.com/a.jpg'), true);
    assert.equal(isAllowedPosterUrl('https://image.tmdb.org/t/p/w500/a.jpg'), true);
    assert.equal(isAllowedPosterUrl('https://evil.example.com/a.jpg'), false);
    assert.equal(isValidPosterBuffer(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 1)])), true);
    assert.equal(isValidPosterBuffer(Buffer.from('<html>blocked</html>')), false);
});
