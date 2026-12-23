import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateData } from '../scripts/validate-data.mjs';

const VALIDATOR_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/validate-data.mjs');
const categoryIds = ['tv_cn', 'movie_cn', 'tv_cn_variety', 'tv_kr', 'tv_jp', 'tv_us'];

async function writeJson(rootDir, relativePath, payload) {
    const targetPath = path.join(rootDir, relativePath);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, `${JSON.stringify(payload)}\n`, 'utf8');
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
    await writeJson(rootDir, 'json/douban_top250.json', { metadata: { total_items: 1 }, movies: [{ id: 1 }] });
    await writeJson(rootDir, 'json/douban_statuses.json', { statuses: {}, metadata: {} });
    await writeJson(rootDir, 'json/maoyan_box_office.json', { metadata: { total_items: 0 }, movies: [] });
    await writeJson(rootDir, 'json/maoyan_tv_heat.json', { metadata: { total_items: 0 }, series: [] });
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
        shows: [
            { id: 2, name: 'Missing', first_air_date: '2026-01-01', seasons: [{}] },
            { id: 2, name: 'Duplicate', first_air_date: '2026-01-01', seasons: [{}] }
        ]
    });
    const result = await validateData({ rootDir, baselineRef: null });
    assert.ok(result.errors.some((message) => message.includes('duplicate id 2')));
    assert.ok(result.errors.some((message) => message.includes('latest id 2 is missing from complete')));
});

test('data validator rejects missing local posters, invalid verified links, and placeholder future dates while allowing near or exact distant dates', async (t) => {
    const rootDir = await createFixture(t);
    await writeJson(rootDir, 'json/movie_cn_complete.json', {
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
    assert.ok(result.errors.some((message) => message.includes('missing local poster')));
    assert.ok(result.errors.some((message) => message.includes('verified Douban link is invalid')));
    assert.ok(result.errors.some((message) => message.includes('placeholder future date') && message.includes('2030-01-01')));
    assert.ok(!result.errors.some((message) => message.includes('2027-02-06')));
    assert.ok(!result.warnings.some((message) => message.includes('2027-02-06')));
    assert.ok(result.warnings.some((message) => message.includes('unusually distant release date') && message.includes('2029-05-15')));
    assert.ok(!result.errors.some((message) => message.includes('2029-05-15')));
});

test('data validator rejects escaping/leading-slash season posters, stale metadata totals, duplicate top250 ids and invalid maoyan payloads', async (t) => {
    const rootDir = await createFixture(t);
    await writeJson(rootDir, 'json/tv_cn_latest.json', {
        metadata: { total_items: 9 },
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
    await writeJson(rootDir, 'json/douban_top250.json', { movies: [{ id: 7 }, { id: 7 }] });
    await writeJson(rootDir, 'json/maoyan_box_office.json', []);
    await writeJson(rootDir, 'json/maoyan_tv_heat.json', { metadata: {} });
    await writeJson(rootDir, 'json/build_report.json', {
        schema_version: 2,
        latest_run: {},
        task_statuses: {},
        categories: categoryIds.map((id) => ({
            id,
            counts: { latest: id === 'tv_cn' ? 99 : 1, complete: 1 },
            quality: { total_items: 1 }
        }))
    });

    const result = await validateData({ rootDir, baselineRef: null });
    assert.ok(result.errors.some((message) => message.includes('leading slash')));
    assert.ok(result.errors.some((message) => message.includes('escapes posters/')));
    assert.ok(result.errors.some((message) => message.includes('seasons[1].poster_path')));
    assert.ok(result.errors.some((message) => message.includes('metadata.total_items (9)')));
    assert.ok(result.errors.some((message) => message.includes('douban_top250: duplicate id 7')));
    assert.ok(result.errors.some((message) => message.includes('maoyan_box_office.json: expected an object payload')));
    assert.ok(result.errors.some((message) => message.includes('maoyan_tv_heat: missing series array')));
    assert.ok(result.errors.some((message) => message.includes('build_report: tv_cn latest count is stale')));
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
