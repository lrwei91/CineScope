import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

import { parseArguments, refreshTrailers } from '../scripts/refresh_trailers.mjs';

async function seedCatalogFixture(rootDir) {
    await mkdir(path.join(rootDir, 'json'), { recursive: true });
    await mkdir(path.join(rootDir, 'scripts', 'data'), { recursive: true });

    const movieComplete = {
        metadata: { total_items: 2, last_updated: '2026-12-20T00:00:00.000Z' },
        movies: [
            {
                id: 101,
                title: '四渡',
                release_date: '2026-06-26',
                douban_link_google: 'https://movie.douban.com/subject/101/',
                douban_link_verified: true,
                douban_rating: '8.2',
                poster_path: 'posters/douban/movie_cn/101.jpg'
            },
            {
                id: 102,
                title: '旧片',
                release_date: '2026-05-01',
                trailers: [{ source: 'bilibili', bvid: 'BV1keepOld102', title: '《旧片》旧预告' }]
            }
        ]
    };
    const movieLatest = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        movies: [movieComplete.movies[0]]
    };

    const tvComplete = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [
            {
                id: 201,
                name: '长安的荔枝',
                first_air_date: '2026-12-10',
                seasons: [{
                    id: 201,
                    season_number: 1,
                    douban_link_google: 'https://movie.douban.com/subject/201/',
                    douban_link_verified: true
                }],
                trailers: [{ source: 'bilibili', bvid: 'BV1compKeep201', title: '《长安的荔枝》完整层旧预告' }]
            }
        ]
    };
    const tvLatest = {
        metadata: { total_items: 1, last_updated: '2026-12-20T00:00:00.000Z' },
        shows: [
            {
                ...tvComplete.shows[0],
                trailers: [{ source: 'bilibili', bvid: 'BV1latestOnly201', title: '《长安的荔枝》近期独有预告' }]
            }
        ]
    };

    const buildReport = {
        schema_version: 2,
        metadata: { mode: 'full', started_at: '2026-12-20T00:00:00.000Z', category_ids: ['movie_cn', 'tv_cn', 'tv_us'] },
        latest_run: { task: 'full', status: 'success', completed_at: '2026-12-20T00:10:00.000Z' },
        last_full_build: { started_at: '2026-12-20T00:00:00.000Z', completed_at: '2026-12-20T00:10:00.000Z', category_ids: ['movie_cn', 'tv_cn', 'tv_us'] },
        task_statuses: {
            full: { status: 'success', last_run_at: '2026-12-20T00:10:00.000Z', last_success_at: '2026-12-20T00:10:00.000Z' },
            trailers: { status: 'success', last_run_at: '2026-12-21T08:00:00.000Z', last_success_at: '2026-12-21T08:00:00.000Z' }
        },
        douban_statuses: { status: 'success' },
        douban_top250: { status: 'success' },
        categories: [
            { id: 'movie_cn', counts: { complete: 2, latest: 1 }, quality: { total_items: 2 } },
            { id: 'tv_cn', counts: { complete: 1, latest: 1 }, quality: { total_items: 1 } },
            { id: 'tv_us', counts: { complete: 10, latest: 2 }, quality: { total_items: 10 } }
        ]
    };

    await writeFile(path.join(rootDir, 'json', 'movie_cn_complete.json'), `${JSON.stringify(movieComplete, null, 2)}\n`);
    await writeFile(path.join(rootDir, 'json', 'movie_cn_latest.json'), `${JSON.stringify(movieLatest, null, 2)}\n`);
    await writeFile(path.join(rootDir, 'json', 'tv_cn_complete.json'), `${JSON.stringify(tvComplete, null, 2)}\n`);
    await writeFile(path.join(rootDir, 'json', 'tv_cn_latest.json'), `${JSON.stringify(tvLatest, null, 2)}\n`);
    await writeFile(path.join(rootDir, 'json', 'build_report.json'), `${JSON.stringify(buildReport, null, 2)}\n`);
    await writeFile(path.join(rootDir, 'scripts', 'data', 'movie_cn_trailer_overrides.json'), '{"mid":"8465957","overrides":[]}\n');
    await writeFile(path.join(rootDir, 'scripts', 'data', 'tv_cn_trailer_overrides.json'), '{"mid":"229864363","overrides":[]}\n');
}

test('refreshTrailers updates only trailers across complete/latest and preserves build_report categories', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cinescope-refresh-trailers-'));
    const projectRoot = path.join(tempRoot, 'project');
    const outputRoot = path.join(tempRoot, 'staging');
    await seedCatalogFixture(projectRoot);

    try {
        const result = await refreshTrailers({
            categories: ['movie_cn', 'tv_cn'],
            projectRoot,
            outputRoot,
            config: { enableSearchFallback: false, requestDelayMs: 0, requestJitterMs: 0, retryBaseDelayMs: 0 },
            loadDatasetImpl: async ({ mid }) => {
                if (String(mid) === '8465957') {
                    return {
                        rows: [{ bvid: 'BV1newSidu101', title: '《四渡》官方正式预告', publishedAt: '2026-12-22T00:00:00.000Z' }],
                        overrides: [],
                        metadata: { status: 'remote' }
                    };
                }
                return {
                    rows: [{ bvid: 'BV1newTv201', title: '《长安的荔枝》定档预告', publishedAt: '2026-12-22T00:00:00.000Z' }],
                    overrides: [],
                    metadata: { status: 'remote' }
                };
            },
            searchWithCacheImpl: async () => []
        });

        assert.equal(result.status, 'success');
        const nextMovieComplete = JSON.parse(await readFile(path.join(outputRoot, 'json', 'movie_cn_complete.json'), 'utf8'));
        const nextMovieLatest = JSON.parse(await readFile(path.join(outputRoot, 'json', 'movie_cn_latest.json'), 'utf8'));
        assert.equal(nextMovieComplete.movies[0].trailers[0].bvid, 'BV1newSidu101');
        // 原有豆瓣评分、链接、海报与历史旧片预告全部完好保留
        assert.equal(nextMovieComplete.movies[0].douban_rating, '8.2');
        assert.equal(nextMovieComplete.movies[0].poster_path, 'posters/douban/movie_cn/101.jpg');
        assert.equal(nextMovieComplete.movies[1].trailers[0].bvid, 'BV1keepOld102');
        assert.equal(nextMovieLatest.movies[0].trailers[0].bvid, 'BV1newSidu101');
        assert.equal(nextMovieComplete.metadata.total_items, 2);

        const nextReport = JSON.parse(await readFile(path.join(outputRoot, 'json', 'build_report.json'), 'utf8'));
        assert.equal(nextReport.schema_version, 2);
        assert.equal(nextReport.metadata.mode, 'partial');
        assert.equal(nextReport.last_full_build.completed_at, '2026-12-20T00:10:00.000Z');
        assert.equal(nextReport.latest_run.task, 'trailers');
        assert.equal(nextReport.latest_run.status, 'success');
        assert.equal(nextReport.task_statuses.trailers.status, 'success');
        assert.equal(nextReport.task_statuses.full.status, 'success');
        assert.deepEqual(nextReport.categories.map((entry) => entry.id), ['movie_cn', 'tv_cn', 'tv_us']);
        assert.equal(nextReport.douban_top250.status, 'success');
        assert.equal(nextReport.douban_statuses.status, 'success');
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});

test('refreshTrailers degrades safely on upstream failure without wiping dual-layer trailers or writing in dryRun', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cinescope-refresh-degraded-'));
    const projectRoot = path.join(tempRoot, 'project');
    const outputRoot = path.join(tempRoot, 'staging');
    await seedCatalogFixture(projectRoot);

    try {
        const dryResult = await refreshTrailers({
            categories: ['tv_cn'],
            projectRoot,
            outputRoot,
            dryRun: true,
            config: { enableSearchFallback: false },
            loadDatasetImpl: async () => ({ rows: [], overrides: [], metadata: { status: 'failed', message: 'http_412' } }),
            searchWithCacheImpl: async () => []
        });
        assert.equal(dryResult.status, 'degraded');
        assert.equal(dryResult.categories[0].degraded, true);
        // dryRun 绝不落盘
        await assert.rejects(() => readFile(path.join(outputRoot, 'json', 'build_report.json'), 'utf8'));

        const liveResult = await refreshTrailers({
            categories: ['tv_cn'],
            projectRoot,
            outputRoot,
            dryRun: false,
            config: { enableSearchFallback: false },
            loadDatasetImpl: async () => ({ rows: [], overrides: [], metadata: { status: 'failed', message: 'http_412' } }),
            searchWithCacheImpl: async () => []
        });
        assert.equal(liveResult.status, 'degraded');
        assert.equal(liveResult.categories[0].completeChanged, false);
        assert.equal(liveResult.categories[0].latestChanged, false);
        // 既有双层预告各自完整保留，不被写空
        const unchangedComplete = JSON.parse(await readFile(path.join(projectRoot, 'json', 'tv_cn_complete.json'), 'utf8'));
        const unchangedLatest = JSON.parse(await readFile(path.join(projectRoot, 'json', 'tv_cn_latest.json'), 'utf8'));
        assert.equal(unchangedComplete.shows[0].trailers[0].bvid, 'BV1compKeep201');
        assert.equal(unchangedLatest.shows[0].trailers[0].bvid, 'BV1latestOnly201');
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});

test('refreshTrailers parseArguments and unsupported category rejection', async () => {
    const parsed = parseArguments(['--categories', 'tv_cn,movie_cn', '--dry-run']);
    assert.deepEqual(parsed.categories, ['tv_cn', 'movie_cn']);
    assert.equal(parsed.dryRun, true);
    assert.throws(() => parseArguments(['--categories', '--dry-run']));
    await assert.rejects(() => refreshTrailers({ categories: ['tv_us'] }), /Unsupported trailer refresh category/);
});

test('refreshTrailers isolates Bilibili cache writes into staging outputRoot and skips cache write in dryRun', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cinescope-refresh-cache-iso-'));
    const projectRoot = path.join(tempRoot, 'project');
    const outputRoot = path.join(tempRoot, 'staging');
    await seedCatalogFixture(projectRoot);

    const { loadBilibiliTrailerDataset } = await import('../scripts/lib/bilibili-trailers.mjs');
    const mockFetch = async () => ({
        ok: true,
        status: 200,
        async text() {
            return JSON.stringify({
                code: 0,
                data: {
                    page: { count: 1 },
                    list: {
                        vlist: [{ title: '《四渡》官方正式预告', bvid: 'BV1stageIso01', created: 1715600000 }]
                    }
                }
            });
        }
    });

    try {
        // dryRun 绝不写入 projectRoot 或 outputRoot 的 .cache/bilibili/
        const dryRes = await refreshTrailers({
            categories: ['movie_cn'],
            projectRoot,
            outputRoot,
            dryRun: true,
            config: { enableSearchFallback: false, requestDelayMs: 0, requestJitterMs: 0, retryBaseDelayMs: 0 },
            loadDatasetImpl: (args) => loadBilibiliTrailerDataset({ ...args, cacheRootDir: outputRoot, writeCache: false, fetchImpl: mockFetch })
        });
        assert.equal(dryRes.status, 'success');
        await assert.rejects(() => readFile(path.join(projectRoot, '.cache', 'bilibili', 'up-8465957-videos.json'), 'utf8'));
        await assert.rejects(() => readFile(path.join(outputRoot, '.cache', 'bilibili', 'up-8465957-videos.json'), 'utf8'));

        // 非 dryRun 仅写 staging outputRoot/.cache/bilibili/，绝不碰 projectRoot
        const liveRes = await refreshTrailers({
            categories: ['movie_cn'],
            projectRoot,
            outputRoot,
            dryRun: false,
            config: { enableSearchFallback: false, requestDelayMs: 0, requestJitterMs: 0, retryBaseDelayMs: 0 },
            loadDatasetImpl: (args) => loadBilibiliTrailerDataset({ ...args, cacheRootDir: outputRoot, writeCache: true, fetchImpl: mockFetch })
        });
        assert.equal(liveRes.status, 'success');
        await assert.rejects(() => readFile(path.join(projectRoot, '.cache', 'bilibili', 'up-8465957-videos.json'), 'utf8'));
        const stagedBiliCache = JSON.parse(await readFile(path.join(outputRoot, '.cache', 'bilibili', 'up-8465957-videos.json'), 'utf8'));
        assert.equal(stagedBiliCache.rows[0].bvid, 'BV1stageIso01');
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});

test('refreshTrailers preserves last_full_build.completed_at, reports degraded status, and skips writing build_report on all-degraded no-change runs', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cinescope-refresh-report-guard-'));
    const projectRoot = path.join(tempRoot, 'project');
    const outputRootAllDegraded = path.join(tempRoot, 'staging-all-degraded');
    const outputRootPartialDegraded = path.join(tempRoot, 'staging-partial-degraded');
    await seedCatalogFixture(projectRoot);

    try {
        // 1) 全部分类降级且零预告变更：不篡改 last_full_build.completed_at、报告状态为 degraded、保留旧 last_success_at 且不刷写 build_report.json
        const allDegradedResult = await refreshTrailers({
            categories: ['movie_cn', 'tv_cn'],
            projectRoot,
            outputRoot: outputRootAllDegraded,
            dryRun: false,
            config: { enableSearchFallback: false },
            loadDatasetImpl: async () => ({ rows: [], overrides: [], metadata: { status: 'failed', message: 'http_412' } }),
            searchWithCacheImpl: async () => []
        });
        assert.equal(allDegradedResult.status, 'degraded');
        assert.equal(allDegradedResult.reportWritten, false);
        assert.equal(allDegradedResult.report.metadata.mode, 'partial');
        assert.equal(allDegradedResult.report.last_full_build.completed_at, '2026-12-20T00:10:00.000Z');
        assert.equal(allDegradedResult.report.latest_run.status, 'degraded');
        assert.equal(allDegradedResult.report.task_statuses.trailers.status, 'degraded');
        assert.equal(allDegradedResult.report.task_statuses.trailers.last_success_at, '2026-12-21T08:00:00.000Z');
        await assert.rejects(() => readFile(path.join(outputRootAllDegraded, 'json', 'build_report.json'), 'utf8'));

        // 2) 部分分类降级（movie_cn 更新成功，tv_cn 降级）：刷写报告但仍标记 degraded、保留旧 last_success_at 与 last_full_build.completed_at
        const partialDegradedResult = await refreshTrailers({
            categories: ['movie_cn', 'tv_cn'],
            projectRoot,
            outputRoot: outputRootPartialDegraded,
            dryRun: false,
            config: { enableSearchFallback: false, requestDelayMs: 0, requestJitterMs: 0, retryBaseDelayMs: 0 },
            loadDatasetImpl: async ({ mid }) => {
                if (String(mid) === '8465957') {
                    return {
                        rows: [{ bvid: 'BV1newPartial01', title: '《四渡》官方正式预告', publishedAt: '2026-12-22T00:00:00.000Z' }],
                        overrides: [],
                        metadata: { status: 'remote' }
                    };
                }
                return { rows: [], overrides: [], metadata: { status: 'failed', message: 'http_412' } };
            },
            searchWithCacheImpl: async () => []
        });
        assert.equal(partialDegradedResult.status, 'degraded');
        assert.equal(partialDegradedResult.reportWritten, true);
        const writtenReport = JSON.parse(await readFile(path.join(outputRootPartialDegraded, 'json', 'build_report.json'), 'utf8'));
        assert.equal(writtenReport.metadata.mode, 'partial');
        assert.equal(writtenReport.last_full_build.completed_at, '2026-12-20T00:10:00.000Z');
        assert.equal(writtenReport.latest_run.status, 'degraded');
        assert.equal(writtenReport.task_statuses.trailers.status, 'degraded');
        assert.equal(writtenReport.task_statuses.trailers.last_success_at, '2026-12-21T08:00:00.000Z');
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});
