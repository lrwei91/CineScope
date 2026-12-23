import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateData } from '../scripts/validate-data.mjs';
import { getDoubanLinkVerified } from '../scripts/lib/catalog-fields.mjs';

const VALIDATOR_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/validate-data.mjs');
const categoryIds = ['tv_cn', 'movie_cn', 'tv_cn_variety', 'tv_kr', 'tv_jp', 'tv_us'];

async function writeJson(rootDir, relativePath, payload) {
    const targetPath = path.join(rootDir, relativePath);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, `${JSON.stringify(payload)}\n`, 'utf8');
}

async function createValidTop250(rootDir) {
    const posterPath = 'posters/douban/douban_top250/shared.jpg';
    const fullPosterPath = path.join(rootDir, posterPath);
    await mkdir(path.dirname(fullPosterPath), { recursive: true });
    await writeFile(fullPosterPath, 'jpg-bytes');
    return {
        metadata: { total_items: 250 },
        movies: Array.from({ length: 250 }, (_, idx) => {
            const rank = idx + 1;
            const id = 100000 + rank;
            return {
                id,
                title: `Top ${rank}`,
                top250_rank: rank,
                douban_link_google: `https://movie.douban.com/subject/${id}/`,
                douban_link_verified: true,
                poster_path: posterPath
            };
        })
    };
}

async function createFixture(t) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'cinescope-validation-'));
    t.after(() => rm(rootDir, { recursive: true, force: true }));
    for (const id of categoryIds) {
        const key = id === 'movie_cn' ? 'movies' : 'shows';
        const item = id === 'movie_cn'
            ? { id: 1, title: 'Movie', release_date: '2026-01-01' }
            : { id: 1, name: 'Show', first_air_date: '2026-01-01', seasons: [{}] };
        await writeJson(rootDir, `json/${id}_latest.json`, { metadata: { total_items: 1 }, [key]: [item] });
        await writeJson(rootDir, `json/${id}_complete.json`, { metadata: { total_items: 1 }, [key]: [item] });
    }
    await writeJson(rootDir, 'json/douban_top250.json', await createValidTop250(rootDir));
    await writeJson(rootDir, 'json/douban_statuses.json', {
        metadata: { total_items: 1 },
        statuses: { 123: { status: 'watched', updatedAt: '2026-01-01' } }
    });
    await writeJson(rootDir, 'json/maoyan_box_office.json', {
        metadata: { total_items: 1 },
        movies: [{ movie_name: '测试电影' }]
    });
    await writeJson(rootDir, 'json/maoyan_tv_heat.json', {
        metadata: { total_items: 1 },
        series: [{ series_name: '测试剧集' }]
    });
    await writeJson(rootDir, 'json/build_report.json', {
        schema_version: 2,
        latest_run: {},
        task_statuses: {},
        categories: categoryIds.map((id) => ({
            id,
            counts: { latest: 1, complete: 1 },
            quality: { total_items: 1 }
        }))
    });
    return rootDir;
}

test('data validator accepts a structurally valid fixture', async (t) => {
    const rootDir = await createFixture(t);
    const result = await validateData({ rootDir, baselineRef: null });
    assert.deepEqual(result.errors, []);
});

test('data validator rejects duplicate ids and latest items missing from complete', async (t) => {
    const rootDir = await createFixture(t);
    await writeJson(rootDir, 'json/tv_cn_latest.json', {
        metadata: { total_items: 2 },
        shows: [
            { id: 2, name: 'Missing', first_air_date: '2026-01-01', seasons: [{}] },
            { id: 2, name: 'Duplicate', first_air_date: '2026-01-01', seasons: [{}] }
        ]
    });
    const result = await validateData({ rootDir, baselineRef: null });
    assert.ok(result.errors.some((message) => message.includes('duplicate id 2')));
    assert.ok(result.errors.some((message) => message.includes('latest id 2 is missing from complete')));
});

test('data validator enforces strict calendar dates, per-layer verified links and placeholder future dates', async (t) => {
    const rootDir = await createFixture(t);
    await writeJson(rootDir, 'json/tv_cn_latest.json', {
        metadata: { total_items: 1 },
        shows: [{
            id: 1,
            name: 'Mismatch Link Show',
            first_air_date: '2026-02-30',
            douban_link_verified: true,
            douban_link_google: 'https://example.com/bad',
            seasons: [{
                season_number: 1,
                air_date: '2026-04-31',
                douban_link_google: 'https://movie.douban.com/subject/123/',
                douban_link_verified: true
            }]
        }]
    });
    await writeJson(rootDir, 'json/movie_cn_complete.json', {
        metadata: { total_items: 3 },
        movies: [
            {
                id: 1,
                title: 'Placeholder Movie',
                release_date: '2030-01-01',
                poster_path: 'posters/douban/movie_cn/missing.jpg',
                douban_link_google: 'https://example.com/not-a-douban-subject',
                douban_link_verified: true
            },
            {
                id: 2,
                title: 'Near Spring Festival',
                release_date: '2027-02-06'
            },
            {
                id: 3,
                title: 'Exact Distant Date',
                release_date: '2029-05-15'
            }
        ]
    });

    const result = await validateData({ rootDir, baselineRef: null, now: '2026-12-23T00:00:00Z' });
    assert.ok(result.errors.some((message) => message.includes('invalid calendar date') && message.includes('2026-02-30')));
    assert.ok(result.errors.some((message) => message.includes('invalid calendar date') && message.includes('2026-04-31')));
    assert.ok(result.errors.some((message) => message.includes('tv_cn/latest: verified Douban link is invalid')));
    assert.ok(result.errors.some((message) => message.includes('missing local poster')));
    assert.ok(result.errors.some((message) => message.includes('placeholder future date') && message.includes('2030-01-01')));
    assert.ok(!result.errors.some((message) => message.includes('2027-02-06')));
    assert.ok(!result.warnings.some((message) => message.includes('2027-02-06')));
    assert.ok(result.warnings.some((message) => message.includes('unusually distant release date') && message.includes('2029-05-15')));
    assert.ok(!result.errors.some((message) => message.includes('2029-05-15')));
});

test('data validator enforces required metadata totals, top250/statuses/maoyan semantics and handles non-array report categories', async (t) => {
    const rootDir = await createFixture(t);
    await writeJson(rootDir, 'json/tv_cn_latest.json', {
        shows: [{
            id: 1,
            name: 'Show',
            first_air_date: '2026-01-01',
            poster_path: '/posters/douban/tv_cn/1.jpg',
            seasons: [
                { season_number: 1, poster_path: 'posters/../../secret.jpg' },
                { season_number: 2, poster_path: 'posters/douban/tv_cn/missing-s2.jpg' }
            ]
        }]
    });
    await writeJson(rootDir, 'json/douban_top250.json', {
        metadata: { total_items: 2 },
        movies: [
            { id: 7, top250_rank: 1, douban_link_google: 'https://example.com/bad', poster_path: '' },
            { id: 7, top250_rank: 1, douban_link_google: 'https://movie.douban.com/subject/7/', poster_path: 'posters/missing.jpg' }
        ]
    });
    await writeJson(rootDir, 'json/douban_statuses.json', {
        metadata: { total_items: 9 },
        statuses: { 1: { status: 'watched' } }
    });
    await writeJson(rootDir, 'json/maoyan_box_office.json', { metadata: { total_items: 0 }, movies: [] });
    await writeJson(rootDir, 'json/maoyan_tv_heat.json', { metadata: { total_items: 1 }, series: [{ series_name: '  ' }] });
    await writeJson(rootDir, 'json/build_report.json', {
        schema_version: 2,
        latest_run: {},
        task_statuses: {},
        categories: 'not-an-array'
    });

    const result = await validateData({ rootDir, baselineRef: null });
    assert.ok(result.errors.some((message) => message.includes('leading slash')));
    assert.ok(result.errors.some((message) => message.includes('escapes posters/')));
    assert.ok(result.errors.some((message) => message.includes('seasons[1].poster_path')));
    assert.ok(result.errors.some((message) => message.includes('json/tv_cn_latest.json: missing metadata object')));
    assert.ok(result.errors.some((message) => message.includes('douban_top250: expected 250 movies')));
    assert.ok(result.errors.some((message) => message.includes('douban_top250: duplicate id 7')));
    assert.ok(result.errors.some((message) => message.includes('douban_top250: duplicate top250_rank 1')));
    assert.ok(result.errors.some((message) => message.includes('douban_statuses.json: metadata.total_items (9)')));
    assert.ok(result.errors.some((message) => message.includes('maoyan_box_office: movies collection is empty')));
    assert.ok(result.errors.some((message) => message.includes('maoyan_tv_heat: row 0 is missing valid series_name')));
    assert.ok(result.errors.some((message) => message.includes('build_report: categories must be an array')));
});

test('data validator rejects drops above 20% against a real baseline commit', async (t) => {
    const rootDir = await createFixture(t);
    const baselineMovies = Array.from({ length: 10 }, (_, idx) => ({
        id: idx + 1,
        title: `Movie ${idx + 1}`,
        release_date: '2026-01-01'
    }));
    await writeJson(rootDir, 'json/movie_cn_complete.json', {
        metadata: { total_items: 10 },
        movies: baselineMovies
    });
    await writeJson(rootDir, 'json/build_report.json', {
        schema_version: 2,
        latest_run: {},
        task_statuses: {},
        categories: categoryIds.map((id) => ({
            id,
            counts: { latest: 1, complete: id === 'movie_cn' ? 10 : 1 },
            quality: { total_items: id === 'movie_cn' ? 10 : 1 }
        }))
    });
    const runGit = (...args) => spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
    assert.equal(runGit('init').status, 0);
    assert.equal(runGit('config', 'user.email', 'test@example.com').status, 0);
    assert.equal(runGit('config', 'user.name', 'Test').status, 0);
    assert.equal(runGit('add', '.').status, 0);
    assert.equal(runGit('commit', '-m', 'baseline').status, 0);

    await writeJson(rootDir, 'json/movie_cn_complete.json', {
        metadata: { total_items: 7 },
        movies: baselineMovies.slice(0, 7)
    });
    await writeJson(rootDir, 'json/build_report.json', {
        schema_version: 2,
        latest_run: {},
        task_statuses: {},
        categories: categoryIds.map((id) => ({
            id,
            counts: { latest: 1, complete: id === 'movie_cn' ? 7 : 1 },
            quality: { total_items: id === 'movie_cn' ? 7 : 1 }
        }))
    });

    const rejected = await validateData({ rootDir, baselineRef: 'HEAD' });
    assert.ok(rejected.errors.some((message) => message.includes('complete count dropped 30.0%')));
    const waived = await validateData({ rootDir, baselineRef: 'HEAD', allowLargeDrop: true });
    assert.equal(waived.errors.filter((message) => message.includes('complete count dropped')).length, 0);
});

test('data validator CLI rejects missing or flag-like path options', () => {
    for (const args of [['--root'], ['--root', '--allow-large-drop'], ['--poster-root'], ['--baseline-root', '-x']]) {
        const result = spawnSync(process.execPath, [VALIDATOR_PATH, ...args], { encoding: 'utf8' });
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Expected a valid/);
    }
});

test('an unreadable configured baseline is not an opt-out, even with a drop waiver', async (t) => {
    const rootDir = await createFixture(t);
    const result = await validateData({
        rootDir,
        baselineRoot: path.join(rootDir, 'missing-baseline'),
        baselineRef: 'HEAD',
        allowLargeDrop: true
    });
    assert.equal(result.errors.filter((message) => /configured baseline/.test(message)).length, categoryIds.length);
});

test('data validator rejects null seasons, directory poster_path, mismatched top250 link id and stale maoyan without valid timestamp', async (t) => {
    const rootDir = await createFixture(t);
    await writeJson(rootDir, 'json/tv_cn_latest.json', {
        metadata: { total_items: 1 },
        shows: [{ id: 1, name: 'Null Season', first_air_date: '2026-01-01', poster_path: 'posters/', seasons: [null] }]
    });
    const top250 = await createValidTop250(rootDir);
    top250.movies[0].douban_link_google = 'https://movie.douban.com/subject/999999/';
    top250.movies[1].douban_link_verified = false;
    top250.movies[2].id = '100003';
    await writeJson(rootDir, 'json/douban_top250.json', top250);
    await writeJson(rootDir, 'json/maoyan_box_office.json', {
        metadata: { total_items: 1, status: 'stale_upstream', last_updated: 'not-a-date' },
        movies: [{ movie_name: '测试电影' }]
    });
    await writeJson(rootDir, 'json/maoyan_tv_heat.json', {
        metadata: { total_items: 1, status: 'stale_upstream', last_updated: '' },
        series: [{ series_name: '测试剧集' }]
    });

    const result = await validateData({ rootDir, baselineRef: null });
    assert.ok(result.errors.some((message) => message.includes('seasons[0] must be an object')));
    assert.ok(result.errors.some((message) => message.includes('escapes posters/')));
    assert.ok(result.errors.some((message) => message.includes('mismatched verified Douban link')));
    assert.ok(result.errors.some((message) => message.includes('id must be a positive safe integer')));
    assert.ok(result.errors.some((message) => message.includes('maoyan_box_office: stale_upstream requires')));
    assert.ok(result.errors.some((message) => message.includes('maoyan_tv_heat: stale_upstream requires')));
});

test('getDoubanLinkVerified binds strictly to the same level as the selected link', () => {
    assert.equal(
        getDoubanLinkVerified('tv', {
            douban_link_verified: true,
            seasons: [{ douban_link_google: 'https://movie.douban.com/subject/123/', douban_link_verified: false }]
        }),
        false
    );
    assert.equal(
        getDoubanLinkVerified('tv', {
            douban_link_google: 'https://movie.douban.com/subject/456/',
            douban_link_verified: true,
            seasons: [{}]
        }),
        true
    );
});
