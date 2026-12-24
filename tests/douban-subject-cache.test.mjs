import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    assert.equal(stats.errors, 3); // 1 次 403 + 2 次坏 200（坏 200 不重复计数）
    assert.ok(stats.staleFallbacks >= 1);
});

test('douban subject cache never persists 403 negative cache, ignores legacy 403 files, rejects error 200, and deduplicates in-flight requests', async (t) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'cinescope-subject-round2-'));
    t.after(() => rm(rootDir, { recursive: true, force: true }));
    let currentTime = Date.parse('2026-12-01T00:00:00Z');
    const makeCache = () =>
        createDoubanSubjectCache({
            rootDir,
            ttlDays: 1,
            blocked403TtlMs: 60_000,
            blocked404TtlMs: 60_000,
            now: () => currentTime
        });

    // 1. 冷启动 403 仅做内存短冷却，绝不落盘负缓存；新实例仍会重新请求。
    const cacheA = makeCache();
    let calls403 = 0;
    const err403 = Object.assign(new Error('forbidden'), { status: 403 });
    assert.equal(
        await cacheA.fetchDetail({
            kind: 'movie',
            subjectId: '40301',
            endpoint: 'movie',
            fetchJson: async () => {
                calls403 += 1;
                throw err403;
            }
        }),
        null
    );
    await assert.rejects(() => readFile(path.join(rootDir, '.cache/douban/subjects/movie/40301.json'), 'utf8'));

    const cacheB = makeCache();
    const recovered = await cacheB.fetchDetail({
        kind: 'movie',
        subjectId: '40301',
        endpoint: 'movie',
        fetchJson: async () => {
            calls403 += 1;
            return { id: '40301', title: '恢复电影', rating: { value: 7.5 } };
        }
    });
    assert.equal(calls403, 2);
    assert.equal(recovered.title, '恢复电影');

    // 2. 历史遗留 blocked_status: 403 文件不得再当作 fresh 负缓存命中。
    const legacyPath = path.join(rootDir, '.cache/douban/subjects/movie/40302.json');
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(
        legacyPath,
        JSON.stringify({
            schema_version: 2,
            fetched_at: new Date(currentTime).toISOString(),
            kind: 'movie',
            subject_id: '40302',
            payload: null,
            blocked_status: 403
        })
    );
    let legacyCalls = 0;
    const legacyRecovered = await cacheB.fetchDetail({
        kind: 'movie',
        subjectId: '40302',
        endpoint: 'movie',
        fetchJson: async () => {
            legacyCalls += 1;
            return { id: '40302', title: '忽略旧403后成功', rating: { value: 8.1 } };
        }
    });
    assert.equal(legacyCalls, 1);
    assert.equal(legacyRecovered.title, '忽略旧403后成功');

    // 3. 健康旧缓存过期后遇各类异常 200（code/msg/缺id）均拒绝且磁盘旧值不变。
    await cacheB.fetchDetail({
        kind: 'movie',
        subjectId: '20001',
        endpoint: 'movie',
        fetchJson: async () => ({ id: '20001', title: '原始健康电影', rating: { value: 8.0 } })
    });
    currentTime += 2 * 24 * 60 * 60 * 1000;
    const badPayloads = [
        { code: 403, title: '请先登录', id: '20001' },
        { id: '20001', title: 'err', msg: 'need_login' },
        { title: '缺ID条目' }
    ];
    for (const badPayload of badPayloads) {
        const res = await cacheB.fetchDetail({
            kind: 'movie',
            subjectId: '20001',
            endpoint: 'movie',
            fetchJson: async () => badPayload
        });
        assert.equal(res.title, '原始健康电影');
    }
    const persisted = JSON.parse(await readFile(path.join(rootDir, '.cache/douban/subjects/movie/20001.json'), 'utf8'));
    assert.equal(persisted.payload.title, '原始健康电影');

    // 4. 无旧值时一次坏 200 只计一次 errors 与一次 invalidPayloads（Nit #10）。
    const cacheC = makeCache();
    await assert.rejects(
        () =>
            cacheC.fetchDetail({
                kind: 'movie',
                subjectId: '50001',
                endpoint: 'movie',
                fetchJson: async () => ({ id: '50001', title: '异常', msg: 'blocked' })
            }),
        /Invalid Douban subject payload/
    );
    const singleBadStats = cacheC.summarize();
    assert.equal(singleBadStats.errors, 1);
    assert.equal(singleBadStats.invalidPayloads, 1);

    // 5. 并发同 subject fetchDetail 合并为 1 次在途请求并原子写入。
    let inflightCalls = 0;
    const [r1, r2] = await Promise.all([
        cacheC.fetchDetail({
            kind: 'tv',
            subjectId: '60001',
            endpoint: 'tv',
            fetchJson: async () => {
                inflightCalls += 1;
                await new Promise((resolve) => setTimeout(resolve, 20));
                return { id: '60001', title: '并发合并剧', rating: { value: 7.9 } };
            }
        }),
        cacheC.fetchDetail({
            kind: 'tv',
            subjectId: '60001',
            endpoint: 'tv',
            fetchJson: async () => {
                inflightCalls += 1;
                return { id: '60001', title: '不应重复请求', rating: { value: 7.9 } };
            }
        })
    ]);
    assert.equal(inflightCalls, 1);
    assert.equal(r1.title, '并发合并剧');
    assert.equal(r2.title, '并发合并剧');

    // 6. 首次 403 无缓存不落盘，但通过 onFallback 上报事件供 build_report.fallback_summary 记录。
    const fallbackEvents = [];
    const cacheD = createDoubanSubjectCache({
        rootDir,
        ttlDays: 1,
        blocked403TtlMs: 60_000,
        now: () => currentTime,
        onFallback: (event) => fallbackEvents.push(event)
    });
    const coldErr403 = Object.assign(new Error('forbidden'), { status: 403 });
    assert.equal(
        await cacheD.fetchDetail({
            kind: 'tv',
            subjectId: '40399',
            endpoint: 'tv',
            fetchJson: async () => {
                throw coldErr403;
            }
        }),
        null
    );
    await assert.rejects(() => readFile(path.join(rootDir, '.cache/douban/subjects/tv/40399.json'), 'utf8'));
    assert.equal(fallbackEvents.length, 1);
    assert.equal(fallbackEvents[0].subjectId, '40399');
    assert.equal(fallbackEvents[0].status, 403);
    assert.equal(fallbackEvents[0].hasStale, false);

    // 冷却期内再次请求同样触发 fromCache 的 403 fallback 事件。
    await cacheD.fetchDetail({
        kind: 'tv',
        subjectId: '40399',
        endpoint: 'tv',
        fetchJson: async () => {
            throw new Error('should not hit network');
        }
    });
    assert.equal(fallbackEvents.length, 2);
    assert.equal(fallbackEvents[1].fromCache, true);
    assert.equal(fallbackEvents[1].status, 403);
});

test('douban subject cache isolates reads/writes when outputRoot differs from rootDir', async (t) => {
    const tempBase = await mkdtemp(path.join(os.tmpdir(), 'cinescope-subject-staging-'));
    t.after(() => rm(tempBase, { recursive: true, force: true }));
    const rootDir = path.join(tempBase, 'project');
    const outputRoot = path.join(tempBase, 'staging');
    const currentTime = Date.parse('2026-12-20T00:00:00Z');

    const writeEntry = async (baseDir, kind, subjectId, entry) => {
        const filePath = path.join(baseDir, '.cache/douban/subjects', kind, `${subjectId}.json`);
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
        return filePath;
    };

    // 1. 两侧同时存在时，优先命中 outputRoot（staging）的新鲜缓存
    await writeEntry(rootDir, 'movie', '1001', {
        schema_version: 2,
        fetched_at: new Date(currentTime - 3600_000).toISOString(),
        kind: 'movie',
        subject_id: '1001',
        payload: { id: '1001', title: '旧正式缓存版', rating: { value: 7.0 } },
        blocked_status: null
    });
    await writeEntry(outputRoot, 'movie', '1001', {
        schema_version: 2,
        fetched_at: new Date(currentTime - 60_000).toISOString(),
        kind: 'movie',
        subject_id: '1001',
        payload: { id: '1001', title: 'staging新鲜版', rating: { value: 8.6 } },
        blocked_status: null
    });

    // 2. outputRoot 缺失（ENOENT）时，回退命中只读 rootDir 缓存
    const readonlyPath = await writeEntry(rootDir, 'tv', '2002', {
        schema_version: 2,
        fetched_at: new Date(currentTime - 3600_000).toISOString(),
        kind: 'tv',
        subject_id: '2002',
        payload: { id: '2002', title: '正式只读回退剧', rating: { value: 8.1 } },
        blocked_status: null
    });
    const readonlyBefore = await readFile(readonlyPath, 'utf8');

    // 3. outputRoot 文件已存在但损坏（invalid）时，以 staging 状态为准，不静默回退 rootDir 旧缓存
    await writeEntry(rootDir, 'movie', '3003', {
        schema_version: 2,
        fetched_at: new Date(currentTime - 3600_000).toISOString(),
        kind: 'movie',
        subject_id: '3003',
        payload: { id: '3003', title: '不应被静默回退的正式旧缓存', rating: { value: 7.5 } },
        blocked_status: null
    });
    const brokenStagingPath = path.join(outputRoot, '.cache/douban/subjects/movie/3003.json');
    await mkdir(path.dirname(brokenStagingPath), { recursive: true });
    await writeFile(brokenStagingPath, '{broken json', 'utf8');

    // 4. outputRoot 存在过期 404 负缓存（stale 且无有效 payload）时，不静默回退 rootDir 旧缓存
    await writeEntry(rootDir, 'movie', '3004', {
        schema_version: 2,
        fetched_at: new Date(currentTime - 3600_000).toISOString(),
        kind: 'movie',
        subject_id: '3004',
        payload: { id: '3004', title: '正式旧健康缓存不应覆盖staging404', rating: { value: 8.0 } },
        blocked_status: null
    });
    await writeEntry(outputRoot, 'movie', '3004', {
        schema_version: 2,
        fetched_at: new Date(currentTime - 3 * 24 * 60 * 60 * 1000).toISOString(),
        kind: 'movie',
        subject_id: '3004',
        payload: null,
        blocked_status: 404
    });

    const cache = createDoubanSubjectCache({
        rootDir,
        outputRoot,
        ttlDays: 14,
        blocked404TtlMs: 24 * 60 * 60 * 1000,
        now: () => currentTime
    });

    const fromStaging = await cache.fetchDetail({
        kind: 'movie',
        subjectId: '1001',
        endpoint: 'movie',
        fetchJson: async () => {
            throw new Error('should hit staging cache');
        }
    });
    assert.equal(fromStaging.title, 'staging新鲜版');

    const fromRootFallback = await cache.fetchDetail({
        kind: 'tv',
        subjectId: '2002',
        endpoint: 'tv',
        fetchJson: async () => {
            throw new Error('should fallback to rootDir cache');
        }
    });
    assert.equal(fromRootFallback.title, '正式只读回退剧');
    assert.equal(await readFile(readonlyPath, 'utf8'), readonlyBefore);

    // staging invalid 触发重抓而非静默回退 rootDir
    let refetched3003 = 0;
    const recovered3003 = await cache.fetchDetail({
        kind: 'movie',
        subjectId: '3003',
        endpoint: 'movie',
        fetchJson: async () => {
            refetched3003 += 1;
            return { id: '3003', title: '重抓后新结果', rating: { value: 8.3 } };
        }
    });
    assert.equal(refetched3003, 1);
    assert.equal(recovered3003.title, '重抓后新结果');

    // staging stale 404（无 payload）遇网络失败时抛错，绝不静默用 rootDir 旧健康缓存覆盖
    await assert.rejects(
        () =>
            cache.fetchDetail({
                kind: 'movie',
                subjectId: '3004',
                endpoint: 'movie',
                fetchJson: async () => {
                    throw new Error('network down');
                }
            }),
        /network down/
    );

    // 5. 新抓成功与 404 负缓存仅写入 outputRoot，绝不污染 rootDir/.cache/
    const fetchedNew = await cache.fetchDetail({
        kind: 'movie',
        subjectId: '4001',
        endpoint: 'movie',
        fetchJson: async () => ({ id: '4001', title: '全新影片', rating: { value: 7.9 } })
    });
    assert.equal(fetchedNew.title, '全新影片');
    const stagedNew = JSON.parse(await readFile(path.join(outputRoot, '.cache/douban/subjects/movie/4001.json'), 'utf8'));
    assert.equal(stagedNew.payload.title, '全新影片');
    await assert.rejects(() => readFile(path.join(rootDir, '.cache/douban/subjects/movie/4001.json'), 'utf8'));

    const err404 = Object.assign(new Error('not found'), { status: 404 });
    const missingRes = await cache.fetchDetail({
        kind: 'tv',
        subjectId: '4004',
        endpoint: 'tv',
        fetchJson: async () => {
            throw err404;
        }
    });
    assert.equal(missingRes, null);
    const staged404 = JSON.parse(await readFile(path.join(outputRoot, '.cache/douban/subjects/tv/4004.json'), 'utf8'));
    assert.equal(staged404.blocked_status, 404);
    await assert.rejects(() => readFile(path.join(rootDir, '.cache/douban/subjects/tv/4004.json'), 'utf8'));

    // summarize().cache_dir 保持相对路径 .cache/douban/subjects
    assert.equal(cache.summarize().cache_dir, '.cache/douban/subjects');
});
