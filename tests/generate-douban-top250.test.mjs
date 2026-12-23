import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    generateDoubanTop250,
    isAllowedPosterUrl,
    isValidImageBuffer,
    parsePageItems,
    validateTop250Movies
} from '../scripts/generate_douban_top250.mjs';

function buildItemHtml({ rank, subjectId, title, original = '', rating = '9.0', people = '1000', quote = '好片', year = '2020' }) {
    const originalSpan = original ? `<span class="title">&nbsp;/&nbsp;${original}</span>` : '';
    return `
<li>
  <div class="item">
    <div class="pic">
      <em>${rank}</em>
      <a href="https://movie.douban.com/subject/${subjectId}/">
        <img src="https://img9.doubanio.com/view/photo/s_ratio_poster/public/p${subjectId}.jpg" />
      </a>
    </div>
    <div class="info">
      <div class="hd">
        <a href="https://movie.douban.com/subject/${subjectId}/">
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
        const spec = overrideFn ? overrideFn(rank) : {
            rank,
            subjectId: 100000 + rank,
            title: `电影${rank}`,
            original: `Movie ${rank}`
        };
        blocks.push(buildItemHtml(spec));
    }
    return `<html><body><ol class="grid_view">${blocks.join('\n')}</ol></body></html>`;
}

test('parsePageItems parses structured movie metadata from Top250 HTML', () => {
    const html = buildPageHtml(0, 1);
    const items = parsePageItems(html, 0, { silent: true });
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 100001);
    assert.equal(items[0].top250_rank, 1);
    assert.equal(items[0].title, '电影1');
    assert.equal(items[0].original_title, 'Movie 1');
    assert.equal(items[0].douban_rating, '9.0');
    assert.equal(items[0].rating_count, 1000);
    assert.equal(items[0].release_date, '2020-01-01');
    assert.equal(items[0].douban_link_verified, true);
    assert.deepEqual(items[0].directors, [{ id: 1, name: '导演1' }]);
    assert.deepEqual(items[0].actors, [{ id: 1, name: '演员1' }]);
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

test('generateDoubanTop250 writes all 250 movies and validates poster URLs and image magic bytes', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cinescope-top250-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 1)]);

    assert.equal(isAllowedPosterUrl('https://img9.doubanio.com/view/photo/p1.jpg'), true);
    assert.equal(isAllowedPosterUrl('https://evil.example.com/p1.jpg'), false);
    assert.equal(isValidImageBuffer(jpegBytes), true);
    assert.equal(isValidImageBuffer(Buffer.from('<html>blocked</html>')), false);
    assert.equal(isValidImageBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), true);
    assert.equal(isValidImageBuffer(Buffer.from('RIFF\x00\x00\x00\x00WEBP1234')), true);

    const seenSignals = [];
    const fetchImpl = async (url, options) => {
        seenSignals.push(Boolean(options?.signal));
        const parsed = new URL(url);
        if (parsed.hostname === 'movie.douban.com') {
            const start = Number(parsed.searchParams.get('start') || '0');
            return { ok: true, status: 200, text: async () => buildPageHtml(start / 25, 25) };
        }
        return { ok: true, status: 200, arrayBuffer: async () => jpegBytes };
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
    assert.ok(seenSignals.every(Boolean), 'every request should include timeout signal');
    const saved = JSON.parse(await readFile(path.join(root, 'json/douban_top250.json'), 'utf8'));
    assert.equal(saved.metadata.total_items, 250);
    assert.equal(saved.movies.length, 250);
    assert.equal(saved.movies[0].poster_path, 'posters/douban/douban_top250/100001.jpg');
});

test('generateDoubanTop250 aborts on missing page or duplicate id without overwriting existing file', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cinescope-top250-fail-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'json'), { recursive: true });
    const existingPath = path.join(root, 'json/douban_top250.json');
    const sentinel = '{"metadata":{"total_items":250},"movies":[{"id":999}]}\n';
    await writeFile(existingPath, sentinel, 'utf8');

    // 第 3 页返回 500，重试耗尽后不得覆盖旧文件。
    await assert.rejects(
        () =>
            generateDoubanTop250({
                silent: true,
                outputRoot: root,
                rootDir: root,
                requestDelayMs: 0,
                retryBaseDelayMs: 0,
                maxRetries: 2,
                skipPosters: true,
                fetchImpl: async (url) => {
                    const start = Number(new URL(url).searchParams.get('start') || '0');
                    if (start === 50) return { ok: false, status: 500, text: async () => '' };
                    return { ok: true, status: 200, text: async () => buildPageHtml(start / 25, 25) };
                }
            }),
        /HTTP 500/
    );
    assert.equal(await readFile(existingPath, 'utf8'), sentinel);

    // 全部 10 页返回但存在重复 ID，不得覆盖旧文件。
    await assert.rejects(
        () =>
            generateDoubanTop250({
                silent: true,
                outputRoot: root,
                rootDir: root,
                requestDelayMs: 0,
                retryBaseDelayMs: 0,
                skipPosters: true,
                fetchImpl: async (url) => {
                    const start = Number(new URL(url).searchParams.get('start') || '0');
                    const pageIndex = start / 25;
                    return {
                        ok: true,
                        status: 200,
                        text: async () =>
                            buildPageHtml(pageIndex, 25, (rank) => ({
                                rank,
                                subjectId: rank === 2 ? 100001 : 100000 + rank,
                                title: `电影${rank}`
                            }))
                    };
                }
            }),
        /duplicate id/
    );
    assert.equal(await readFile(existingPath, 'utf8'), sentinel);
});
