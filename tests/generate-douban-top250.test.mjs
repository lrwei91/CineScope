import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    generateDoubanTop250,
    isAllowedPosterUrl,
    isValidImageBuffer,
    parsePageItems,
    validateTop250Movies
} from '../scripts/generate_douban_top250.mjs';

const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 1)]);

function buildItemHtml({
    rank,
    subjectId,
    title,
    original = '',
    rating = '9.0',
    people = '1000',
    quote = '好片',
    year = '2020',
    omitRank = false,
    omitLink = false,
    posterUrl = null,
    httpLink = false
}) {
    const originalSpan = original ? `<span class="title">&nbsp;/&nbsp;${original}</span>` : '';
    const rankTag = omitRank ? '' : `<em>${rank}</em>`;
    const scheme = httpLink ? 'http' : 'https';
    const href = omitLink ? '' : `href="${scheme}://movie.douban.com/subject/${subjectId}/"`;
    const imgSrc = posterUrl === null
        ? `https://img9.doubanio.com/view/photo/s_ratio_poster/public/p${subjectId}.jpg`
        : posterUrl;
    return `
<li>
  <div class="item">
    <div class="pic">
      ${rankTag}
      <a ${href}>
        <img src="${imgSrc}" />
      </a>
    </div>
    <div class="info">
      <div class="hd">
        <a ${href}>
          <span class="title">${title}</span>${originalSpan}
          <span class="other">&nbsp;/&nbsp;别名${rank}</span>
        </a>
      </div>
      <div class="bd">
        <p>导演: 导演${rank}&nbsp;&nbsp;&nbsp;主演: 演员${rank}<br>${year}&nbsp;/&nbsp;中国大陆&nbsp;/&nbsp;剧情 喜剧</p>
        <div class="star">
          <span class="rating_num">${rating}</span>
          <span>${people}人评价</span>
        </div>
        <p class="quote"><span class="inq">${quote}</span></p>
      </div>
    </div>
  </div>
</li>`;
}

function buildPageHtml(pageIndex, count = 25, overrideFn = null) {
    const blocks = [];
    for (let i = 0; i < count; i += 1) {
        const rank = pageIndex * 25 + i + 1;
        const spec = overrideFn
            ? overrideFn(rank)
            : {
                  rank,
                  subjectId: 100000 + rank,
                  title: `电影${rank}`,
                  original: `Movie ${rank}`
              };
        blocks.push(buildItemHtml(spec));
    }
    return `<html><body><ol class="grid_view">${blocks.join('\n')}</ol></body></html>`;
}

async function seedAllValidPosters(root) {
    const posterDir = path.join(root, 'posters/douban/douban_top250');
    await mkdir(posterDir, { recursive: true });
    for (let rank = 1; rank <= 250; rank += 1) {
        await writeFile(path.join(posterDir, `${100000 + rank}.jpg`), JPEG_BYTES);
    }
}

test('parsePageItems parses metadata, upgrades http subject links to https and rejects missing rank or id', () => {
    const html = buildPageHtml(0, 1, (rank) => ({
        rank,
        subjectId: 100000 + rank,
        title: `电影${rank}`,
        original: `Movie ${rank}`,
        httpLink: true
    }));
    const items = parsePageItems(html, 0, { silent: true });
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 100001);
    assert.equal(items[0].top250_rank, 1);
    assert.equal(items[0].douban_link_google, 'https://movie.douban.com/subject/100001/');
    assert.equal(items[0].douban_link_verified, true);

    assert.throws(
        () => parsePageItems(buildItemHtml({ rank: 1, subjectId: 100001, title: '缺排名', omitRank: true }), 0, { silent: true }),
        /missing or invalid rank/
    );
    assert.throws(
        () => parsePageItems(buildItemHtml({ rank: 1, subjectId: 100001, title: '缺链接', omitLink: true }), 0, { silent: true }),
        /missing valid Douban subject link\/id/
    );

    const badPoster = parsePageItems(
        buildItemHtml({ rank: 1, subjectId: 100001, title: '坏海报', posterUrl: 'https://evil.example.com/p.jpg' }),
        0,
        { silent: true }
    );
    assert.equal(badPoster[0].poster_path, null);
});

test('validateTop250Movies accepts complete 1..250 unique set and rejects duplicates or gaps', () => {
    const valid = Array.from({ length: 250 }, (_, idx) => ({ id: idx + 1, top250_rank: idx + 1 }));
    assert.doesNotThrow(() => validateTop250Movies(valid));
    assert.throws(() => validateTop250Movies(valid.slice(0, 249)), /expected 250/);

    const duplicateId = valid.map((item) => ({ ...item }));
    duplicateId[1].id = duplicateId[0].id;
    assert.throws(() => validateTop250Movies(duplicateId), /duplicate id/);

    const duplicateRank = valid.map((item) => ({ ...item }));
    duplicateRank[1].top250_rank = 1;
    assert.throws(() => validateTop250Movies(duplicateRank), /duplicate rank/);
});

test('generateDoubanTop250 writes all 250 movies, reuses local cache even without remote URL, and replaces corrupt cache', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cinescope-top250-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    assert.equal(isAllowedPosterUrl('https://img9.doubanio.com/view/photo/p1.jpg'), true);
    assert.equal(isAllowedPosterUrl('https://evil.example.com/p1.jpg'), false);
    assert.equal(isValidImageBuffer(JPEG_BYTES), true);
    assert.equal(isValidImageBuffer(Buffer.from('<html>blocked</html>')), false);
    assert.equal(isValidImageBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), true);
    assert.equal(isValidImageBuffer(Buffer.from('RIFF\x00\x00\x00\x00WEBP1234')), true);

    await seedAllValidPosters(root);
    // 预置一个损坏的缓存文件，确保不误复用而是重新下载合法图片。
    const corruptPosterPath = path.join(root, 'posters/douban/douban_top250/100001.jpg');
    await writeFile(corruptPosterPath, 'not-an-image-at-all');

    let posterDownloadCount = 0;
    const seenRedirectModes = [];
    const fetchImpl = async (url, options) => {
        const parsed = new URL(url);
        if (parsed.hostname === 'movie.douban.com') {
            const start = Number(parsed.searchParams.get('start') || '0');
            // #2 缺失远端 URL，但本地有有效缓存，仍应成功复用。
            return {
                ok: true,
                status: 200,
                text: async () =>
                    buildPageHtml(start / 25, 25, (rank) => ({
                        rank,
                        subjectId: 100000 + rank,
                        title: `电影${rank}`,
                        posterUrl: rank === 2 ? '' : null
                    }))
            };
        }
        seenRedirectModes.push(options?.redirect);
        posterDownloadCount += 1;
        return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => JPEG_BYTES };
    };

    const result = await generateDoubanTop250({
        silent: true,
        outputRoot: root,
        rootDir: root,
        fetchImpl,
        requestDelayMs: 0,
        posterDelayMs: 0,
        retryBaseDelayMs: 0
    });
    assert.equal(result.total_items, 250);
    assert.equal(posterDownloadCount, 1);
    assert.deepEqual(seenRedirectModes, ['manual']);
    const saved = JSON.parse(await readFile(path.join(root, 'json/douban_top250.json'), 'utf8'));
    assert.equal(saved.metadata.total_items, 250);
    assert.equal(saved.movies[0].poster_path, 'posters/douban/douban_top250/100001.jpg');
    assert.equal(saved.movies[1].poster_path, 'posters/douban/douban_top250/100002.jpg');
    assert.deepEqual(await readFile(corruptPosterPath), JPEG_BYTES);
});

test('generateDoubanTop250 refuses to overwrite existing JSON on disallowed poster, cross-origin redirect, oversized stream or write failure', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cinescope-top250-fail-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'json'), { recursive: true });
    await seedAllValidPosters(root);
    const existingPath = path.join(root, 'json/douban_top250.json');
    const sentinel = '{"metadata":{"total_items":250},"movies":[{"id":999}]}\n';
    await writeFile(existingPath, sentinel, 'utf8');

    // 1. 单条缺排名：零海报请求，旧文件不变。
    let posterRequests = 0;
    await assert.rejects(
        () =>
            generateDoubanTop250({
                silent: true,
                outputRoot: root,
                rootDir: root,
                requestDelayMs: 0,
                retryBaseDelayMs: 0,
                fetchImpl: async (url) => {
                    const parsed = new URL(url);
                    if (parsed.hostname !== 'movie.douban.com') {
                        posterRequests += 1;
                        return { ok: true, status: 200, arrayBuffer: async () => Buffer.alloc(0) };
                    }
                    const start = Number(parsed.searchParams.get('start') || '0');
                    return {
                        ok: true,
                        status: 200,
                        text: async () =>
                            buildPageHtml(start / 25, 25, (rank) => ({
                                rank,
                                subjectId: 100000 + rank,
                                title: `电影${rank}`,
                                omitRank: rank === 5
                            }))
                    };
                }
            }),
        /missing or invalid rank/
    );
    assert.equal(posterRequests, 0);
    assert.equal(await readFile(existingPath, 'utf8'), sentinel);

    // 2. 非允许域名海报且无本地缓存：抛错中止且旧 JSON 逐字节不变。
    await rm(path.join(root, 'posters/douban/douban_top250/100002.jpg'), { force: true });
    await assert.rejects(
        () =>
            generateDoubanTop250({
                silent: true,
                outputRoot: root,
                rootDir: root,
                requestDelayMs: 0,
                posterDelayMs: 0,
                retryBaseDelayMs: 0,
                fetchImpl: async (url) => {
                    const start = Number(new URL(url).searchParams.get('start') || '0');
                    return {
                        ok: true,
                        status: 200,
                        text: async () =>
                            buildPageHtml(start / 25, 25, (rank) => ({
                                rank,
                                subjectId: 100000 + rank,
                                title: `电影${rank}`,
                                posterUrl: rank === 2 ? 'https://evil.example.com/bad.jpg' : null
                            }))
                    };
                }
            }),
        /missing local poster/
    );
    assert.equal(await readFile(existingPath, 'utf8'), sentinel);

    // 3. 跨域 302 重定向到非允许域名：抛错中止且旧 JSON 逐字节不变。
    await assert.rejects(
        () =>
            generateDoubanTop250({
                silent: true,
                outputRoot: root,
                rootDir: root,
                requestDelayMs: 0,
                posterDelayMs: 0,
                retryBaseDelayMs: 0,
                fetchImpl: async (url) => {
                    const parsed = new URL(url);
                    if (parsed.hostname === 'movie.douban.com') {
                        const start = Number(parsed.searchParams.get('start') || '0');
                        return { ok: true, status: 200, text: async () => buildPageHtml(start / 25, 25) };
                    }
                    return {
                        ok: false,
                        status: 302,
                        headers: new Headers({ location: 'https://evil.example.com/hijack.jpg' }),
                        body: null
                    };
                }
            }),
        /missing local poster/
    );
    assert.equal(await readFile(existingPath, 'utf8'), sentinel);

    // 4. 超 10 MiB 流式响应：必须取消流并抛错中止，旧 JSON 逐字节不变。
    let oversizedCancelled = false;
    await assert.rejects(
        () =>
            generateDoubanTop250({
                silent: true,
                outputRoot: root,
                rootDir: root,
                requestDelayMs: 0,
                posterDelayMs: 0,
                retryBaseDelayMs: 0,
                fetchImpl: async (url) => {
                    const parsed = new URL(url);
                    if (parsed.hostname === 'movie.douban.com') {
                        const start = Number(parsed.searchParams.get('start') || '0');
                        return { ok: true, status: 200, text: async () => buildPageHtml(start / 25, 25) };
                    }
                    const stream = new ReadableStream({
                        pull(controller) {
                            controller.enqueue(new Uint8Array(6 * 1024 * 1024));
                        },
                        cancel() {
                            oversizedCancelled = true;
                        }
                    });
                    return { ok: true, status: 200, headers: new Headers(), body: stream };
                }
            }),
        /missing local poster/
    );
    assert.equal(oversizedCancelled, true, 'oversized stream must be cancelled immediately');
    assert.equal(await readFile(existingPath, 'utf8'), sentinel);

    // 5. 恢复缺失海报后注入原子 rename 失败：旧文件逐字节不变，临时文件已清理。
    await writeFile(path.join(root, 'posters/douban/douban_top250/100002.jpg'), JPEG_BYTES);
    await assert.rejects(
        () =>
            generateDoubanTop250({
                silent: true,
                outputRoot: root,
                rootDir: root,
                requestDelayMs: 0,
                retryBaseDelayMs: 0,
                renameImpl: async () => {
                    throw new Error('simulated rename failure');
                },
                fetchImpl: async (url) => {
                    const start = Number(new URL(url).searchParams.get('start') || '0');
                    return { ok: true, status: 200, text: async () => buildPageHtml(start / 25, 25) };
                }
            }),
        /simulated rename failure/
    );
    assert.equal(await readFile(existingPath, 'utf8'), sentinel);
    const jsonEntries = await readdir(path.join(root, 'json'));
    assert.deepEqual(jsonEntries, ['douban_top250.json']);
});
