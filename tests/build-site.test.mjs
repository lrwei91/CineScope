import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { CATEGORY_CONFIG, DOUBAN_STATUS_URL } from '../js/modules/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataPaths = [...new Set([
    DOUBAN_STATUS_URL, 'json/build_report.json',
    ...Object.values(CATEGORY_CONFIG).flatMap((category) =>
        [category.latestUrl, category.completeUrl, category.boxOfficeUrl, category.tvHeatUrl].filter(Boolean))
])];

async function fixture(t) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cinescope-build-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const directory of ['scripts', 'js/modules', 'assets', 'json', 'posters/douban/test']) {
        await mkdir(path.join(root, directory), { recursive: true });
    }
    for (const script of ['build-site.mjs', 'build-poster-thumbnails.py']) {
        await cp(path.join(ROOT, 'scripts', script), path.join(root, 'scripts', script));
    }
    await cp(path.join(ROOT, 'js/modules/config.js'), path.join(root, 'js/modules/config.js'));
    await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    for (const file of ['index.html', 'app.js', 'share.js', 'style.css', 'share.css', 'favicon.svg', 'favicon.png', 'manifest.webmanifest', 'sw.js']) {
        const content = file === 'index.html'
            ? '<html lang="zh-CN"></html>'
            : file === 'sw.js'
              ? '// sw fixture\n'.repeat(30)
              : 'fixture';
        await writeFile(path.join(root, file), content);
    }
    for (const file of dataPaths) await writeFile(path.join(root, file), '{}');
    return root;
}

function build(root, overrides) {
    return spawnSync(process.execPath, ['scripts/build-site.mjs'], {
        cwd: root, encoding: 'utf8', env: { ...process.env, SITE_OUTPUT_DIR: '.site', ...overrides }
    });
}

test('静态发布保留标准 JSON 和嵌套引用海报，精简冗余字段、预压缩并排除未引用海报', async (t) => {
    const root = await fixture(t);
    const moviePayload = {
        metadata: { last_updated: '2026-12-05T00:00:00Z' },
        movies: [{
            id: 1,
            title: '测试电影',
            poster_path: 'posters/douban/test/used.jpg',
            backdrop_path: '/unused.jpg',
            homepage: 'https://unused.example',
            popularity: 99.5,
            genres: [{ id: 18, name: '剧情' }],
            actors: [{ id: 7, name: '演员甲' }],
            overview: '一段足够长的简介文本用于触发预压缩测试。'.repeat(12),
            douban_link_verified: false
        }]
    };
    const showPayload = {
        metadata: { last_updated: '2026-12-05T00:00:00Z' },
        shows: [{
            id: 2,
            name: '测试剧集',
            poster_path: 'posters/douban/test/used.jpg',
            overview: '重复简介内容',
            networks: [{ id: 1, name: 'Tencent Video', logo_path: '/logo.png', origin_country: 'CN' }],
            seasons: [{
                id: 21,
                air_date: '2026-12-01',
                poster_path: '/posters/douban/test/season.jpg',
                overview: '重复简介内容',
                episode_count: 24,
                vote_average: 8.1
            }]
        }]
    };
    await writeFile(path.join(root, 'json/movie_cn_complete.json'), JSON.stringify(moviePayload, null, 2));
    await writeFile(path.join(root, 'json/tv_cn_complete.json'), JSON.stringify(showPayload, null, 2));
    await writeFile(path.join(root, 'json/movie_cn_complete 2.json'), 'invalid backup');
    for (const name of ['used.jpg', 'season.jpg', 'orphan.jpg']) {
        await writeFile(path.join(root, 'posters/douban/test', name), name);
    }
    await mkdir(path.join(root, '.site'), { recursive: true });
    await writeFile(path.join(root, '.site/previous-release.txt'), 'old');
    const result = build(root, { SITE_PYTHON: path.join(root, 'missing-python') });
    assert.equal(result.status, 0, result.stderr);
    const builtJsonFiles = (await readdir(path.join(root, '.site/json'))).filter((name) => name.endsWith('.json')).sort();
    assert.deepEqual(builtJsonFiles, dataPaths.map((p) => path.basename(p)).sort());
    const builtSw = await readFile(path.join(root, '.site/sw.js'), 'utf8');
    assert.equal(builtSw, '// sw fixture\n'.repeat(30));
    assert.equal(gunzipSync(await readFile(path.join(root, '.site/sw.js.gz'))).toString('utf8'), builtSw);
    assert.deepEqual((await readdir(path.join(root, '.site/posters/douban/test'))).sort(), ['season.jpg', 'used.jpg']);

    const builtMovieText = await readFile(path.join(root, '.site/json/movie_cn_complete.json'), 'utf8');
    const builtMovie = JSON.parse(builtMovieText);
    assert.equal(builtMovie.movies[0].backdrop_path, undefined);
    assert.equal(builtMovie.movies[0].homepage, undefined);
    assert.equal(builtMovie.movies[0].douban_link_verified, undefined);
    assert.deepEqual(builtMovie.movies[0].genres, [{ name: '剧情' }]);
    assert.deepEqual(builtMovie.movies[0].actors, [{ name: '演员甲' }]);

    const builtMovieGz = await readFile(path.join(root, '.site/json/movie_cn_complete.json.gz'));
    assert.equal(gunzipSync(builtMovieGz).toString('utf8'), builtMovieText);

    const builtShow = JSON.parse(await readFile(path.join(root, '.site/json/tv_cn_complete.json'), 'utf8'));
    assert.deepEqual(builtShow.shows[0].networks, [{ name: 'Tencent Video' }]);
    assert.equal(builtShow.shows[0].seasons[0].overview, undefined, '与主条目一致的季简介应去重');
    assert.equal(builtShow.shows[0].seasons[0].episode_count, undefined);
    assert.equal(builtShow.shows[0].seasons[0].poster_path, '/posters/douban/test/season.jpg', '不同季海报应保留');

    assert.ok(!(await readdir(path.join(root, '.site'))).includes('previous-release.txt'));
    assert.ok((await readdir(path.join(root, 'posters/douban/test'))).includes('orphan.jpg'), '不删除源海报');
    assert.doesNotMatch(await readFile(path.join(root, '.site/index.html'), 'utf8'), /data-poster-thumbnails/);
});

const python = process.env.SITE_PYTHON || 'python3';
const hasPillow = spawnSync(python, ['-c', 'from PIL import Image; Image.Resampling']).status === 0;

test('生成缩略图的构建保留原图并在页面启用缩略图', { skip: !hasPillow }, async (t) => {
    const root = await fixture(t);
    const posterPath = 'posters/douban/test/cover.jpg';
    const original = spawnSync(python, [
        '-c', 'from PIL import Image; import sys; Image.new("RGB", (1080, 1620), "#542459").save(sys.stdout.buffer, "JPEG")'
    ]);
    assert.equal(original.status, 0, original.stderr.toString());
    await writeFile(path.join(root, posterPath), original.stdout);
    await writeFile(path.join(root, 'json/movie_cn_complete.json'), JSON.stringify({ poster_path: posterPath }));

    const result = build(root);
    assert.equal(result.status, 0, result.stderr);
    const builtHtml = await readFile(path.join(root, '.site/index.html'), 'utf8');
    assert.match(builtHtml, /data-poster-thumbnails="v1"/);
    assert.deepEqual(await readFile(path.join(root, '.site', posterPath)), original.stdout);
    const thumbnail = await readFile(path.join(root, '.site/poster-thumbnails/v1/douban/test/cover.jpg.jpg'));
    assert.ok(thumbnail.length < original.stdout.length);

    const avifProbe = spawnSync(python, [
        '-c',
        'import io; from PIL import Image; b=io.BytesIO(); Image.new("RGB",(8,8),"#542459").save(b,"AVIF",quality=50)'
    ]);
    const avifSupported = avifProbe.status === 0;
    const avifPath = path.join(root, '.site/poster-thumbnails/v1/douban/test/cover.jpg.avif');
    const hasAvifFile = await readFile(avifPath).then(() => true, () => false);
    if (avifSupported) {
        assert.equal(hasAvifFile, true, 'AVIF support must keep full coverage without deleting sibling file');
        const avif = await readFile(avifPath);
        if (avif.length < thumbnail.length) {
            assert.match(builtHtml, /data-poster-avif="v1"/);
        } else {
            assert.doesNotMatch(builtHtml, /data-poster-avif/, 'larger AVIF total must not enable AVIF');
        }
    } else {
        assert.equal(hasAvifFile, false);
        assert.doesNotMatch(builtHtml, /data-poster-avif/);
    }
});

test('仅当 AVIF 全量覆盖且总字节更小时才注入 data-poster-avif', async (t) => {
    const root = await fixture(t);
    await writeFile(path.join(root, 'posters/douban/test/used.jpg'), 'poster');
    await writeFile(path.join(root, 'json/movie_cn_complete.json'), JSON.stringify({
        poster_path: 'posters/douban/test/used.jpg'
    }));
    const fakePython = path.join(root, 'fake-python.sh');
    const buildWithAvifResult = async (payload) => {
        await writeFile(
            fakePython,
            `#!/bin/sh\nif [ "$1" = "-c" ]; then exit 0; fi\nprintf '%s' '${JSON.stringify(payload)}'\n`
        );
        await chmod(fakePython, 0o755);
        const result = build(root, { SITE_PYTHON: fakePython });
        assert.equal(result.status, 0, result.stderr);
        return readFile(path.join(root, '.site/index.html'), 'utf8');
    };

    const fullCoverage = await buildWithAvifResult({
        count: 2, original_bytes: 2000, thumbnail_bytes: 400,
        avif_count: 2, avif_bytes: 300, avif_supported: true
    });
    assert.match(fullCoverage, /data-poster-thumbnails="v1"/);
    assert.match(fullCoverage, /data-poster-avif="v1"/);

    const partialCoverage = await buildWithAvifResult({
        count: 2, original_bytes: 2000, thumbnail_bytes: 400,
        avif_count: 1, avif_bytes: 100, avif_supported: true
    });
    assert.match(partialCoverage, /data-poster-thumbnails="v1"/);
    assert.doesNotMatch(partialCoverage, /data-poster-avif/);

    const noSaving = await buildWithAvifResult({
        count: 2, original_bytes: 2000, thumbnail_bytes: 400,
        avif_count: 2, avif_bytes: 400, avif_supported: true
    });
    assert.doesNotMatch(noSaving, /data-poster-avif/);

    const unsupported = await buildWithAvifResult({
        count: 2, original_bytes: 2000, thumbnail_bytes: 400,
        avif_count: 2, avif_bytes: 100, avif_supported: false
    });
    assert.doesNotMatch(unsupported, /data-poster-avif/);
});

test('缺失片单引用的本地海报时构建失败，阻止发布缺图站点', async (t) => {
    const root = await fixture(t);
    await writeFile(path.join(root, 'json/movie_cn_complete.json'), JSON.stringify({ poster_path: 'posters/missing.jpg' }));
    const result = build(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing\.jpg/);
});

test('拒绝覆盖现有自定义目录，失败不清除旧版站点', async (t) => {
    const root = await fixture(t);
    const source = path.join(root, 'json', 'build_report.json');
    const before = await readFile(source, 'utf8');
    const refused = build(root, { SITE_OUTPUT_DIR: 'json' });
    assert.notEqual(refused.status, 0);
    assert.equal(await readFile(source, 'utf8'), before);

    await mkdir(path.join(root, '.site'));
    const previous = path.join(root, '.site', 'index.html');
    await writeFile(previous, 'last successful build');
    await writeFile(source, 'invalid-json');
    assert.notEqual(build(root).status, 0);
    assert.equal(await readFile(previous, 'utf8'), 'last successful build');
});

test('猫眼票房、猫眼剧集热度与 Top250 专用字段原样保留，且旧构建备份最多保留一份', async (t) => {
    const root = await fixture(t);
    const boxOfficePayload = {
        metadata: { status: 'ok', total_items: 1 },
        movies: [{
            source: 'maoyan',
            rank: 1,
            maoyan_movie_id: 1294273,
            movie_name: '哪吒之魔童闹海',
            cumulative_box_office: '129.48亿',
            real_time_box_office: '536.55万'
        }]
    };
    const tvHeatPayload = {
        metadata: { status: 'ok', total_items: 1 },
        series: [{
            source: 'maoyan',
            rank: 1,
            maoyan_series_id: 1386256,
            series_name: '测试热剧',
            curr_heat: '1890.44'
        }]
    };
    const top250Payload = {
        metadata: { source: 'douban-top250', total_items: 1 },
        movies: [{
            id: 1292052,
            title: '肖申克的救赎',
            top250_rank: 1,
            top250_quote: '希望让人自由。',
            type: 'movie'
        }]
    };
    await writeFile(path.join(root, 'json/maoyan_box_office.json'), JSON.stringify(boxOfficePayload));
    await writeFile(path.join(root, 'json/maoyan_tv_heat.json'), JSON.stringify(tvHeatPayload));
    await writeFile(path.join(root, 'json/douban_top250.json'), JSON.stringify(top250Payload));

    // 连续三次构建，验证 .cache/build-site-* 备份最多保留 1 份。
    for (let run = 0; run < 3; run += 1) {
        const result = build(root, { SITE_PYTHON: path.join(root, 'missing-python') });
        assert.equal(result.status, 0, result.stderr);
    }

    const builtBoxOffice = JSON.parse(await readFile(path.join(root, '.site/json/maoyan_box_office.json'), 'utf8'));
    assert.deepEqual(builtBoxOffice, boxOfficePayload);
    const builtTvHeat = JSON.parse(await readFile(path.join(root, '.site/json/maoyan_tv_heat.json'), 'utf8'));
    assert.deepEqual(builtTvHeat, tvHeatPayload);
    const builtTop250 = JSON.parse(await readFile(path.join(root, '.site/json/douban_top250.json'), 'utf8'));
    assert.deepEqual(builtTop250, top250Payload);

    const cacheEntries = (await readdir(path.join(root, '.cache'))).filter((name) => name.startsWith('build-site-'));
    assert.ok(cacheEntries.length <= 1, `expected at most 1 build-site backup, got ${cacheEntries.length}: ${cacheEntries.join(', ')}`);
});

test('备份轮换仅清理同目标已完成的标记备份，保留哨兵、并发 pending 和其他目标目录', async (t) => {
    const root = await fixture(t);
    const cacheDir = path.join(root, '.cache');
    await mkdir(cacheDir, { recursive: true });

    const sentinelDir = path.join(cacheDir, 'build-site-manual-sentinel');
    const pendingDir = path.join(cacheDir, 'build-site-concurrent');
    const otherTargetDir = path.join(cacheDir, 'build-site-other-target');
    await mkdir(path.join(pendingDir, 'pending'), { recursive: true });
    await mkdir(path.join(pendingDir, 'previous'), { recursive: true });
    await mkdir(sentinelDir, { recursive: true });
    await writeFile(path.join(sentinelDir, 'keep.txt'), 'manual');
    await mkdir(path.join(otherTargetDir, 'previous'), { recursive: true });
    await writeFile(
        path.join(otherTargetDir, '.cinescope-build-site-backup.json'),
        JSON.stringify({
            schema_version: 1,
            kind: 'cinescope-build-site-backup',
            target: path.join(root, 'other-site'),
            state: 'completed'
        })
    );

    const ownedOldDir = path.join(cacheDir, 'build-site-owned-old');
    await mkdir(path.join(ownedOldDir, 'previous'), { recursive: true });
    await writeFile(
        path.join(ownedOldDir, '.cinescope-build-site-backup.json'),
        JSON.stringify({
            schema_version: 1,
            kind: 'cinescope-build-site-backup',
            target: path.join(root, '.site'),
            state: 'completed',
            completed_at_ms: Date.now() - 60_000
        })
    );

    const newerOwnedDir = path.join(cacheDir, 'build-site-owned-newer');
    await mkdir(path.join(newerOwnedDir, 'previous'), { recursive: true });
    await writeFile(
        path.join(newerOwnedDir, '.cinescope-build-site-backup.json'),
        JSON.stringify({
            schema_version: 1,
            kind: 'cinescope-build-site-backup',
            target: path.join(root, '.site'),
            state: 'completed',
            completed_at_ms: Date.now() + 60_000
        })
    );

    const missingPrevDir = path.join(cacheDir, 'build-site-missing-prev');
    await mkdir(missingPrevDir, { recursive: true });
    await writeFile(
        path.join(missingPrevDir, '.cinescope-build-site-backup.json'),
        JSON.stringify({
            schema_version: 1,
            kind: 'cinescope-build-site-backup',
            target: path.join(root, '.site'),
            state: 'completed',
            completed_at_ms: Date.now() - 60_000
        })
    );

    const extraFileDir = path.join(cacheDir, 'build-site-extra-file');
    await mkdir(path.join(extraFileDir, 'previous'), { recursive: true });
    await writeFile(path.join(extraFileDir, 'manual.txt'), 'keep');
    await writeFile(
        path.join(extraFileDir, '.cinescope-build-site-backup.json'),
        JSON.stringify({
            schema_version: 1,
            kind: 'cinescope-build-site-backup',
            target: path.join(root, '.site'),
            state: 'completed',
            completed_at_ms: Date.now() - 60_000
        })
    );

    // 首次构建未生成新备份，不应删除 ownedOldDir 及其他任何目录。
    const first = build(root, { SITE_PYTHON: path.join(root, 'missing-python') });
    assert.equal(first.status, 0, first.stderr);
    let entries = await readdir(cacheDir);
    assert.ok(entries.includes('build-site-owned-old'));
    assert.ok(entries.includes('build-site-owned-newer'));
    assert.ok(entries.includes('build-site-missing-prev'));
    assert.ok(entries.includes('build-site-extra-file'));
    assert.ok(entries.includes('build-site-manual-sentinel'));
    assert.ok(entries.includes('build-site-concurrent'));
    assert.ok(entries.includes('build-site-other-target'));

    // 第二次构建生成新备份后，仅清理早于本次、同目标且严格只含 previous+标记的 ownedOldDir。
    const second = build(root, { SITE_PYTHON: path.join(root, 'missing-python') });
    assert.equal(second.status, 0, second.stderr);
    entries = await readdir(cacheDir);
    assert.ok(!entries.includes('build-site-owned-old'));
    assert.ok(entries.includes('build-site-owned-newer'), '更新的同目标备份不得被删除');
    assert.ok(entries.includes('build-site-missing-prev'), '缺 previous 的目录不得被删除');
    assert.ok(entries.includes('build-site-extra-file'), '含额外 manual.txt 的目录不得被删除');
    assert.ok(entries.includes('build-site-manual-sentinel'));
    assert.ok(entries.includes('build-site-concurrent'));
    assert.ok(entries.includes('build-site-other-target'));

    // 自定义输出目录不替换 .site，不应清理上述任何目录。
    const custom = build(root, { SITE_OUTPUT_DIR: '.site-custom', SITE_PYTHON: path.join(root, 'missing-python') });
    assert.equal(custom.status, 0, custom.stderr);
    const afterCustom = await readdir(cacheDir);
    assert.deepEqual(afterCustom.sort(), entries.sort());
});
