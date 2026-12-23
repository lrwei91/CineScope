import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createDoubanSubjectCache } from '../scripts/lib/douban-subject-cache.mjs';

test('douban subject cache applies differentiated TTLs and caches 404 negative responses', async (t) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'cinescope-subject-cache-'));
    t.after(() => rm(rootDir, { recursive: true, force: true }));
    let currentTime = Date.parse('2026-12-01T00:00:00Z');
    const cache = createDoubanSubjectCache({
        rootDir,
        ttlDays: 14,
        noRatingTtlMs: 24 * 60 * 60 * 1000,
        blocked404TtlMs: 24 * 60 * 60 * 1000,
        now: () => currentTime
    });

    let calls = 0;
    const unrated = await cache.fetchDetail({
        kind: 'tv',
        subjectId: '100',
        endpoint: 'tv',
        fetchJson: async () => {
            calls += 1;
            return { id: '100', title: '未开分剧', rating: { value: 0 } };
        }
    });
    assert.equal(unrated.title, '未开分剧');
    assert.equal(calls, 1);

    // 2 小时后仍命中缓存。
    currentTime += 2 * 60 * 60 * 1000;
    await cache.fetchDetail({
        kind: 'tv',
        subjectId: '100',
        endpoint: 'tv',
        fetchJson: async () => {
            calls += 1;
            return { id: '100', title: '不应请求' };
        }
    });
    assert.equal(calls, 1);

    // 超过 1 天，无评分缓存重新抓取。
    currentTime += 24 * 60 * 60 * 1000;
    const rated = await cache.fetchDetail({
        kind: 'tv',
        subjectId: '100',
        endpoint: 'tv',
        fetchJson: async () => {
            calls += 1;
            return { id: '100', title: '已开分剧', rating: { value: 8.2 } };
        }
    });
    assert.equal(rated.title, '已开分剧');
    assert.equal(calls, 2);

    // 404 短冷却负缓存：首次失败写入 blocked_status: 404，冷却期内不重复打网络。
    let missingCalls = 0;
    const missingErr = Object.assign(new Error('not found'), { status: 404 });
    assert.equal(
        await cache.fetchDetail({
            kind: 'movie',
            subjectId: '404',
            endpoint: 'movie',
            fetchJson: async () => {
                missingCalls += 1;
                throw missingErr;
            }
        }),
        null
    );
    assert.equal(
        await cache.fetchDetail({
            kind: 'movie',
            subjectId: '404',
            endpoint: 'movie',
            fetchJson: async () => {
                missingCalls += 1;
                throw missingErr;
            }
        }),
        null
    );
    assert.equal(missingCalls, 1);
    const saved404 = JSON.parse(await readFile(path.join(rootDir, '.cache/douban/subjects/movie/404.json'), 'utf8'));
    assert.equal(saved404.blocked_status, 404);
});

test('douban subject cache preserves healthy stale cache on 403/404 and rejects malformed 200 payloads', async (t) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'cinescope-subject-guard-'));
    t.after(() => rm(rootDir, { recursive: true, force: true }));
    let currentTime = Date.parse('2026-12-01T00:00:00Z');
    const cache = createDoubanSubjectCache({
        rootDir,
        ttlDays: 1,
        blocked403TtlMs: 60_000,
        now: () => currentTime
    });

    await cache.fetchDetail({
        kind: 'movie',
        subjectId: '200',
        endpoint: 'movie',
        fetchJson: async () => ({ id: '200', title: '健康电影', rating: { value: 7.8 } })
    });

    // 过期后遇到 403：不得覆盖磁盘上的健康旧缓存，应回退旧值并进入短冷却。
    currentTime += 2 * 24 * 60 * 60 * 1000;
    const err403 = Object.assign(new Error('forbidden'), { status: 403 });
    const fallback = await cache.fetchDetail({
        kind: 'movie',
        subjectId: '200',
        endpoint: 'movie',
        fetchJson: async () => {
            throw err403;
        }
    });
    assert.equal(fallback.title, '健康电影');
    const diskEntry = JSON.parse(await readFile(path.join(rootDir, '.cache/douban/subjects/movie/200.json'), 'utf8'));
    assert.equal(diskEntry.payload.title, '健康电影');
    assert.equal(diskEntry.blocked_status, null);

    // 坏 200（ID 不匹配或无标题）不得写入缓存。
    await assert.rejects(
        () =>
            cache.fetchDetail({
                kind: 'movie',
                subjectId: '300',
                endpoint: 'movie',
                fetchJson: async () => ({ id: '999', title: '串线条目' })
            }),
        /Invalid Douban subject payload/
    );
    await assert.rejects(
        () =>
            cache.fetchDetail({
                kind: 'movie',
                subjectId: '301',
                endpoint: 'movie',
                fetchJson: async () => ({ id: '301' })
            }),
        /Invalid Douban subject payload/
    );
    const stats = cache.summarize();
    assert.equal(stats.invalidPayloads, 2);
    assert.ok(stats.staleFallbacks >= 1);
});
