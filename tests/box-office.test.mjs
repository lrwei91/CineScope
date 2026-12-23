import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
    createBoxOfficeFallbackPayload,
    createTvHeatFallbackPayload,
    createBoxOfficePayload,
    fetchMaoyanBoxOfficePayload,
    fetchMaoyanTvHeatPayload,
    mergeBoxOfficeIntoMovies,
    normalizeBoxOfficeRows,
    normalizeBoxOfficeTitle,
    createTvHeatPayload,
    isTvHeatPayloadShape,
    mergeTvHeatIntoCatalogItems,
    normalizeTvHeatRows
} from '../scripts/lib/box-office.mjs';

test('box office upstream failure preserves snapshot time and explicitly marks stale data', () => {
    const cached = createBoxOfficePayload([{ movieName: '电影', box_office_desc: '100万' }], {
        updatedAt: '2026-08-12T00:00:00.000Z'
    });
    const fallback = createBoxOfficeFallbackPayload(cached, new Error('request failed (403)'));
    assert.equal(fallback.metadata.status, 'stale_upstream');
    assert.equal(fallback.metadata.last_updated, cached.metadata.last_updated);
    assert.deepEqual(fallback.movies, cached.movies);
    assert.match(fallback.metadata.message, /http_403/);
    assert.equal(cached.metadata.status, 'ok');
    for (const invalid of [null, {}, { metadata: {}, movies: [] }, { metadata: { last_updated: '' }, movies: [{ movie_name: 'a' }] }, { metadata: { last_updated: '2026-08-12T00:00:00.000Z' }, movies: [{ movie_name: '  ' }] }]) {
        assert.equal(createBoxOfficeFallbackPayload(invalid, new Error('403')), null);
    }
});

test('Maoyan generator succeeds with stale staged caches when both APIs return 403', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cinescope-maoyan-'));
    try {
        await mkdir(path.join(root, 'json'));
        const box = createBoxOfficePayload([{ movieName: '电影' }], { updatedAt: '2026-08-12T00:00:00.000Z' });
        const heat = createTvHeatPayload([{ seriesName: '剧集' }]);
        await writeFile(path.join(root, 'json/maoyan_box_office.json'), JSON.stringify(box));
        await writeFile(path.join(root, 'json/maoyan_tv_heat.json'), JSON.stringify(heat));
        const generatorUrl = new URL('../scripts/generate_maoyan_cache.mjs', import.meta.url).href;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
            globalThis.fetch = async () => ({ ok: false, status: 403 });
            const { generateMaoyanCache } = await import(${JSON.stringify(generatorUrl)});
            await generateMaoyanCache();
        `], { env: { ...process.env, CINESCOPE_OUTPUT_ROOT: root }, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        const savedBox = JSON.parse(await readFile(path.join(root, 'json/maoyan_box_office.json'), 'utf8'));
        const savedHeat = JSON.parse(await readFile(path.join(root, 'json/maoyan_tv_heat.json'), 'utf8'));
        assert.equal(savedBox.metadata.status, 'stale_upstream');
        assert.equal(savedHeat.metadata.status, 'stale_upstream');
        assert.equal(savedBox.metadata.last_updated, box.metadata.last_updated);
        assert.deepEqual(savedBox.movies, box.movies);
        await writeFile(path.join(root, 'json/maoyan_box_office.json'), '{}');
        const failed = spawnSync(process.execPath, ['--input-type=module', '-e', `
            globalThis.fetch = async () => ({ ok: false, status: 403 });
            const { generateMaoyanCache } = await import(${JSON.stringify(generatorUrl)});
            await generateMaoyanCache();
        `], { env: { ...process.env, CINESCOPE_OUTPUT_ROOT: root }, encoding: 'utf8' });
        assert.notEqual(failed.status, 0);
        assert.match(failed.stderr, /http_403/);
        assert.equal(await readFile(path.join(root, 'json/maoyan_box_office.json'), 'utf8'), '{}');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('normalizeBoxOfficeTitle removes punctuation used in Chinese movie titles', () => {
    assert.equal(normalizeBoxOfficeTitle('三国第一部：争洛阳'), '三国第一部争洛阳');
    assert.equal(normalizeBoxOfficeTitle('熊出没·重启未来'), '熊出没重启未来');
});

test('normalizeBoxOfficeRows keeps Maoyan ranking and core display metrics', () => {
    const rows = normalizeBoxOfficeRows(
        [
            {
                top: 1,
                movieId: 1294273,
                movieName: '哪吒之魔童闹海',
                releaseInfo: '上映25天',
                box_office_desc: '536.55万',
                avgSeatView: '15.5%',
                avgShowView: '22.7',
                boxRate: '90.2%',
                showCount: 234524,
                showCountRate: '57.1%',
                splitBoxRate: '90.2%',
                sumBoxDesc: '129.48亿',
                sumSplitBoxDesc: '116.92亿'
            }
        ],
        '2026-05-05T00:00:00.000Z'
    );

    assert.deepEqual(rows[0], {
        source: 'maoyan',
        updated_at: '2026-05-05T00:00:00.000Z',
        rank: 1,
        maoyan_movie_id: 1294273,
        movie_name: '哪吒之魔童闹海',
        release_info: '上映25天',
        real_time_box_office: '536.55万',
        cumulative_box_office: '129.48亿',
        split_cumulative_box_office: '116.92亿',
        box_office_rate: '90.2%',
        split_box_office_rate: '90.2%',
        show_count: 234524,
        show_count_rate: '57.1%',
        seat_occupancy: '15.5%',
        avg_show_view: '22.7',
        title_key: '哪吒之魔童闹海'
    });
});

test('mergeBoxOfficeIntoMovies matches by title and aliases', () => {
    const movies = [
        {
            id: 1,
            title: '封神第二部',
            original_title: '封神第二部',
            aka: ['封神第二部：战火西岐']
        }
    ];
    const boxOfficeRows = normalizeBoxOfficeRows([
        {
            rank: 8,
            movie_id: 1245203,
            movie_name: '封神第二部：战火西岐',
            sum_box_desc: '11.75亿',
            box_office_rate: '0.4%',
            show_count_rate: '3.1%'
        }
    ]);

    const mergedMovies = mergeBoxOfficeIntoMovies(movies, boxOfficeRows);

    assert.equal(mergedMovies[0].box_office.rank, 8);
    assert.equal(mergedMovies[0].box_office.cumulative_box_office, '11.75亿');
    assert.equal(mergedMovies[0].box_office.title_key, undefined);
});

test('createBoxOfficePayload strips internal title keys from persisted rows', () => {
    const payload = createBoxOfficePayload(
        [
            {
                top: 1,
                movie_id: 1294273,
                movie_name: '哪吒之魔童闹海',
                sum_box_desc: '129.48亿'
            }
        ],
        { updatedAt: '2026-05-05T00:00:00.000Z' }
    );

    assert.equal(payload.metadata.total_items, 1);
    assert.equal(payload.movies[0].title_key, undefined);
    assert.equal(payload.movies[0].cumulative_box_office, '129.48亿');
});

test('normalizeTvHeatRows keeps Maoyan ranking and heat metrics', () => {
    const rows = normalizeTvHeatRows(
        [
            {
                series_id: 1386256,
                series_name: '爱情没有神话',
                release_info: '上线8天',
                platform_desc: '多平台播放',
                curr_heat: 1890.44,
                curr_heat_desc: '1890.44',
                bar_value: 1890.44
            }
        ],
        '2026-05-05T00:00:00.000Z'
    );

    assert.deepEqual(rows[0], {
        source: 'maoyan',
        updated_at: '2026-05-05T00:00:00.000Z',
        rank: 1,
        maoyan_series_id: 1386256,
        series_name: '爱情没有神话',
        release_info: '上线8天',
        platform_desc: '多平台播放',
        curr_heat: '1890.44',
        curr_heat_desc: '1890.44',
        bar_value: 1890.44,
        title_key: '爱情没有神话'
    });
});

test('mergeTvHeatIntoCatalogItems matches by title and aliases', () => {
    const items = [
        {
            id: 1,
            title: '爱情没有神话',
            original_title: 'Love Without Myth',
            aka: ['爱情无神话']
        }
    ];
    const heatRows = normalizeTvHeatRows([
        {
            rank: 1,
            series_id: 1386256,
            series_name: '爱情没有神话',
            curr_heat: 1890.44,
            platform_desc: '多平台播放'
        }
    ]);

    const mergedItems = mergeTvHeatIntoCatalogItems(items, heatRows);

    assert.equal(mergedItems[0].tv_heat.rank, 1);
    assert.equal(mergedItems[0].tv_heat.curr_heat, '1890.44');
    assert.equal(mergedItems[0].tv_heat.title_key, undefined);
});

test('createTvHeatPayload strips internal title keys from persisted rows', () => {
    const payload = createTvHeatPayload(
        [
            {
                series_id: 1386256,
                series_name: '爱情没有神话',
                curr_heat: 1890.44
            }
        ],
        { updatedAt: '2026-05-05T00:00:00.000Z' }
    );

    assert.equal(payload.metadata.total_items, 1);
    assert.equal(payload.series[0].title_key, undefined);
    assert.equal(payload.series[0].curr_heat, '1890.44');
});

test('isTvHeatPayloadShape validates persisted TV heat payload structure', () => {
    assert.equal(isTvHeatPayloadShape({ metadata: {}, series: [] }), true);
    assert.equal(isTvHeatPayloadShape({ metadata: {} }), false);
    assert.equal(isTvHeatPayloadShape(null), false);
});

test('createTvHeatFallbackPayload marks cached TV heat payload as stale when upstream fails', () => {
    const cachedPayload = createTvHeatPayload(
        [
            {
                series_id: 1386256,
                series_name: '爱情没有神话',
                curr_heat: 1890.44
            }
        ],
        {
            updatedAt: '2026-05-05T00:00:00.000Z',
            message: '旧缓存'
        }
    );

    const payload = createTvHeatFallbackPayload(cachedPayload, new Error('数据异常'), {
        sourceUrl: 'https://example.com/tv'
    });

    assert.equal(payload.metadata.status, 'stale_upstream');
    assert.equal(payload.metadata.source_url, 'https://example.com/tv');
    assert.match(payload.metadata.message, /upstream_error/);
    assert.match(payload.metadata.message, /2026-05-05T00:00:00.000Z/);
    assert.equal(payload.series.length, 1);
});

test('fetchMaoyan payloads pass timeout signal, reject empty 200 payloads, handle bad timestamps and prevent credential leaks', async () => {
    let seenSignal = null;
    await assert.rejects(
        () =>
            fetchMaoyanBoxOfficePayload({
                apiUrl: 'https://user:supersecret@example.com/movie?token=leaked-token#frag',
                fetchImpl: async (_url, options) => {
                    seenSignal = options?.signal;
                    return { ok: true, json: async () => ({ code: 200, data: {} }) };
                }
            }),
        /invalid_payload/
    );
    assert.ok(seenSignal, 'fetch should include an AbortSignal timeout');

    await assert.rejects(
        () =>
            fetchMaoyanTvHeatPayload({
                apiUrl: 'https://example.com/tv?key=leaked-key',
                fetchImpl: async () => ({ ok: true, json: async () => ({ code: 200, data: { list: [{ seriesName: '   ' }] } }) })
            }),
        /empty_payload/
    );

    const box = await fetchMaoyanBoxOfficePayload({
        apiUrl: 'https://user:supersecret@example.com/movie?token=leaked-token#frag',
        fetchImpl: async () => ({
            ok: true,
            json: async () => ({
                code: 200,
                message: 'internal leak token=leaked-token',
                data: {
                    updated_at: 'not-a-valid-date',
                    list: [{ movieName: '测试电影', sumBoxDesc: '100万' }]
                }
            })
        })
    });
    assert.equal(box.metadata.source_url, 'https://example.com/movie');
    assert.ok(!Number.isNaN(Date.parse(box.metadata.last_updated)));
    assert.equal(box.movies[0].movie_name, '测试电影');
    assert.ok(!JSON.stringify(box).includes('supersecret'));
    assert.ok(!JSON.stringify(box).includes('leaked-token'));

    const fallback = createBoxOfficeFallbackPayload(
        box,
        new Error('failed connecting to https://admin:pw123@example.com?token=leaked-token'),
        { sourceUrl: 'https://admin:pw123@example.com/movie?token=leaked-token' }
    );
    assert.equal(fallback.metadata.source_url, 'https://example.com/movie');
    assert.ok(!JSON.stringify(fallback).includes('pw123'));
    assert.ok(!JSON.stringify(fallback).includes('leaked-token'));
    for (const malformedUrl of [
        'dummy:fakePASS@example.test/movie?token=fakeTOKEN',
        'https://dummy:prefix@fakePASS@example.test:bad/movie'
    ]) {
        const sanitizedFallback = createBoxOfficeFallbackPayload(box, new Error('network'), { sourceUrl: malformedUrl });
        assert.equal(sanitizedFallback.metadata.source_url, '');
        assert.ok(!JSON.stringify(sanitizedFallback).includes('fakePASS'));
        assert.ok(!JSON.stringify(sanitizedFallback).includes('fakeTOKEN'));
    }
    assert.equal(createTvHeatFallbackPayload({ metadata: { last_updated: '2026-05-05T00:00:00.000Z' }, series: [] }, new Error('empty')), null);
    assert.equal(createTvHeatFallbackPayload({ metadata: {}, series: [{ series_name: '剧集' }] }, new Error('no-date')), null);

    // 验证 CLI 日志也不泄漏 URL 中的凭据或 token。
    const root = await mkdtemp(path.join(tmpdir(), 'cinescope-maoyan-leak-'));
    try {
        await mkdir(path.join(root, 'json'));
        const cachedBox = createBoxOfficePayload([{ movieName: '电影' }], { updatedAt: '2026-08-12T00:00:00.000Z' });
        const cachedHeat = createTvHeatPayload([{ seriesName: '剧集' }], { updatedAt: '2026-08-12T00:00:00.000Z' });
        await writeFile(path.join(root, 'json/maoyan_box_office.json'), JSON.stringify(cachedBox));
        await writeFile(path.join(root, 'json/maoyan_tv_heat.json'), JSON.stringify(cachedHeat));
        const generatorUrl = new URL('../scripts/generate_maoyan_cache.mjs', import.meta.url).href;
        const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
            globalThis.fetch = async () => { throw new Error('boom https://u:pw999@example.com?t=tok999'); };
            const { generateMaoyanCache } = await import(${JSON.stringify(generatorUrl)});
            await generateMaoyanCache();
        `], {
            env: {
                ...process.env,
                CINESCOPE_OUTPUT_ROOT: root,
                MAOYAN_BOX_OFFICE_API_URL: 'https://u:pw999@example.com/movie?t=tok999',
                MAOYAN_TV_HEAT_API_URL: 'https://u:pw999@example.com/tv?t=tok999'
            },
            encoding: 'utf8'
        });
        assert.equal(run.status, 0, run.stderr);
        const combined = `${run.stdout}\n${run.stderr}\n${await readFile(path.join(root, 'json/maoyan_box_office.json'), 'utf8')}\n${await readFile(path.join(root, 'json/maoyan_tv_heat.json'), 'utf8')}`;
        assert.ok(!combined.includes('pw999'));
        assert.ok(!combined.includes('tok999'));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
