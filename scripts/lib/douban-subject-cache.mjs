import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeJson } from './write-json.mjs';

const CACHE_SCHEMA_VERSION = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

class InvalidSubjectPayloadError extends Error {
    constructor(message) {
        super(message);
        this.name = 'InvalidSubjectPayloadError';
    }
}

function isValidSubjectPayload(payload, expectedSubjectId) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return false;
    }
    // 拒绝含错误码或错误消息的异常 200 响应（如 {code:403, title:'请先登录'}）。
    if (payload.code !== undefined && payload.code !== null && Number(payload.code) !== 0) {
        return false;
    }
    if (typeof payload.msg === 'string' && payload.msg.trim() !== '') {
        return false;
    }
    if (typeof payload.message === 'string' && payload.message.trim() !== '') {
        return false;
    }
    if (payload.error !== undefined && payload.error !== null && String(payload.error).trim() !== '') {
        return false;
    }
    const title = String(payload.title || payload.name || '').trim();
    if (!title) return false;
    // 必须包含与目标 subjectId 一致的 id，防止串线或错误页覆盖健康缓存。
    if (payload.id === undefined || payload.id === null || String(payload.id).trim() === '') {
        return false;
    }
    if (String(payload.id).trim() !== String(expectedSubjectId).trim()) {
        return false;
    }
    return true;
}

export function createDoubanSubjectCache({
    rootDir,
    outputRoot = rootDir,
    ttlDays = 7,
    noRatingTtlMs = DAY_MS,
    blocked403TtlMs = DAY_MS,
    blocked404TtlMs = DAY_MS,
    now = () => Date.now(),
    onFallback = null
}) {
    const resolvedRootDir = path.resolve(rootDir);
    const resolvedOutputRoot = path.resolve(outputRoot || resolvedRootDir);
    const hasSeparateOutputRoot = resolvedOutputRoot !== resolvedRootDir;
    const outputCacheDir = path.resolve(resolvedOutputRoot, '.cache/douban/subjects');
    const rootCacheDir = path.resolve(resolvedRootDir, '.cache/douban/subjects');
    const ttlMs = Math.max(0, ttlDays) * DAY_MS;
    const runtimeCooldowns = new Map();
    const inFlightRequests = new Map();
    const stats = {
        hits: 0,
        misses: 0,
        stale: 0,
        invalid: 0,
        writes: 0,
        errors: 0,
        staleFallbacks: 0,
        invalidPayloads: 0
    };

    function getCooldownMs(statusCode) {
        return statusCode === 404 ? blocked404TtlMs : blocked403TtlMs;
    }

    function getRelativeCachePath(kind, subjectId) {
        const safeKind = kind === 'tv' ? 'tv' : 'movie';
        const safeSubjectId = String(subjectId || '').replace(/[^\dA-Za-z_-]/g, '');
        return path.posix.join('.cache/douban/subjects', safeKind, `${safeSubjectId}.json`);
    }

    function getCachePath(baseCacheDir, kind, subjectId) {
        const safeKind = kind === 'tv' ? 'tv' : 'movie';
        const safeSubjectId = String(subjectId || '').replace(/[^\dA-Za-z_-]/g, '');
        return path.join(baseCacheDir, safeKind, `${safeSubjectId}.json`);
    }

    function emitFallback(callOnFallback, event) {
        if (typeof callOnFallback === 'function') {
            callOnFallback(event);
        } else if (typeof onFallback === 'function') {
            onFallback(event);
        }
    }

    async function executeFetchDetail({ kind, subjectId, endpoint, fetchJson, onFallback: callOnFallback }) {
        const key = `${kind}:${subjectId}`;
        const cached = await readCache(kind, subjectId);
        const nowMs = now();
        const cooldown = runtimeCooldowns.get(key);

        if (cooldown && cooldown.until > nowMs) {
            stats.hits += 1;
            emitFallback(callOnFallback, {
                kind,
                subjectId: String(subjectId),
                status: cooldown.status,
                hasStale: Boolean(cached.payload),
                fromCache: true
            });
            return cached.payload || null;
        }

        if (cached.state === 'fresh') {
            stats.hits += 1;
            if (cached.blocked) {
                emitFallback(callOnFallback, {
                    kind,
                    subjectId: String(subjectId),
                    status: cached.blockedStatus || 404,
                    hasStale: false,
                    fromCache: true
                });
                return null;
            }
            return cached.payload;
        }

        if (cached.state === 'stale') {
            stats.stale += 1;
        } else if (cached.state === 'invalid') {
            stats.invalid += 1;
        } else {
            stats.misses += 1;
        }

        try {
            const payload = await fetchJson(`https://m.douban.com/rexxar/api/v2/${endpoint}/${subjectId}?for_mobile=1`);
            if (!isValidSubjectPayload(payload, subjectId)) {
                throw new InvalidSubjectPayloadError(`Invalid Douban subject payload for ${kind}/${subjectId}`);
            }
            runtimeCooldowns.delete(key);
            await writeCache(kind, subjectId, payload, null);
            stats.writes += 1;
            return payload;
        } catch (error) {
            // 统一在单处计数 errors，避免坏 200 重复计两次。
            stats.errors += 1;
            if (error instanceof InvalidSubjectPayloadError) {
                stats.invalidPayloads += 1;
                if (cached.payload) {
                    stats.staleFallbacks += 1;
                    emitFallback(callOnFallback, {
                        kind,
                        subjectId: String(subjectId),
                        status: 'invalid_payload',
                        hasStale: true,
                        fromCache: false,
                        error
                    });
                    return cached.payload;
                }
                throw error;
            }

            const statusCode = Number.isInteger(Number(error?.status)) ? Number(error.status) : null;

            // 403 仅做运行期短冷却，绝不落盘负缓存（避免冷启动 403 永久饿死新实例）；
            // 同时通过 onFallback 上报事件，保证 build_report.fallback_summary 不丢失受阻记录。
            if (statusCode === 403) {
                runtimeCooldowns.set(key, { status: 403, until: nowMs + getCooldownMs(403) });
                if (cached.payload) {
                    stats.staleFallbacks += 1;
                    console.warn(`Keep healthy Douban cache ${kind}/${subjectId} after HTTP 403`);
                }
                emitFallback(callOnFallback, {
                    kind,
                    subjectId: String(subjectId),
                    status: 403,
                    hasStale: Boolean(cached.payload),
                    fromCache: false,
                    error
                });
                return cached.payload || null;
            }

            if (statusCode === 404) {
                if (cached.payload) {
                    runtimeCooldowns.set(key, { status: 404, until: nowMs + getCooldownMs(404) });
                    stats.staleFallbacks += 1;
                    console.warn(`Keep healthy Douban cache ${kind}/${subjectId} after HTTP 404`);
                    emitFallback(callOnFallback, {
                        kind,
                        subjectId: String(subjectId),
                        status: 404,
                        hasStale: true,
                        fromCache: false,
                        error
                    });
                    return cached.payload;
                }
                await writeCache(kind, subjectId, null, 404);
                stats.writes += 1;
                emitFallback(callOnFallback, {
                    kind,
                    subjectId: String(subjectId),
                    status: 404,
                    hasStale: false,
                    fromCache: false,
                    error
                });
                return null;
            }

            if (cached.payload) {
                stats.staleFallbacks += 1;
                console.warn(`Use stale Douban subject cache ${kind}/${subjectId}: ${error.message}`);
                emitFallback(callOnFallback, {
                    kind,
                    subjectId: String(subjectId),
                    status: statusCode ?? 'unknown',
                    hasStale: true,
                    fromCache: false,
                    error
                });
                return cached.payload;
            }
            throw error;
        }
    }

    function fetchDetail(params) {
        const key = `${params.kind}:${params.subjectId}`;
        if (inFlightRequests.has(key)) {
            return inFlightRequests.get(key);
        }
        const promise = executeFetchDetail(params).finally(() => {
            inFlightRequests.delete(key);
        });
        inFlightRequests.set(key, promise);
        return promise;
    }

    async function readCacheFile(cachePath, subjectId) {
        try {
            const rawText = await readFile(cachePath, 'utf8');
            const cacheEntry = JSON.parse(rawText);
            const fetchedAt = Date.parse(cacheEntry.fetched_at);
            const schemaVersion = cacheEntry.schema_version || 1;
            const payload = cacheEntry.payload;
            const blockedStatus = Number(cacheEntry.blocked_status) || null;
            // 历史遗留的 403 负缓存不再作为有效 fresh 负缓存读取。
            const isBlocked404Entry = schemaVersion >= 2 && blockedStatus === 404;

            if (!Number.isFinite(fetchedAt)) {
                return { state: 'invalid', payload: null };
            }

            if (!payload && !isBlocked404Entry) {
                return { state: 'invalid', payload: null };
            }

            if (payload && !isValidSubjectPayload(payload, subjectId)) {
                return { state: 'invalid', payload: null };
            }

            let maxFreshDurationMs = ttlMs;
            if (isBlocked404Entry) {
                maxFreshDurationMs = blocked404TtlMs;
            } else {
                const ratingVal = payload?.rating?.value;
                const hasNoRating = ratingVal === null || ratingVal === undefined || ratingVal === 0;
                if (hasNoRating) {
                    maxFreshDurationMs = noRatingTtlMs;
                }
            }

            const elapsedMs = now() - fetchedAt;
            const isFresh = elapsedMs <= maxFreshDurationMs;

            return {
                state: isFresh ? 'fresh' : 'stale',
                payload,
                blocked: isBlocked404Entry,
                blockedStatus: isBlocked404Entry ? 404 : null
            };
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return { state: 'missing', payload: null };
            }
            return { state: 'invalid', payload: null };
        }
    }

    async function readCache(kind, subjectId) {
        const outputEntry = await readCacheFile(getCachePath(outputCacheDir, kind, subjectId), subjectId);
        if (!hasSeparateOutputRoot || outputEntry.state !== 'missing') {
            return outputEntry;
        }
        return readCacheFile(getCachePath(rootCacheDir, kind, subjectId), subjectId);
    }

    async function writeCache(kind, subjectId, payload, blockedStatus = null) {
        await writeJson(
            getRelativeCachePath(kind, subjectId),
            {
                schema_version: CACHE_SCHEMA_VERSION,
                fetched_at: new Date(now()).toISOString(),
                kind,
                subject_id: String(subjectId),
                payload,
                blocked_status: blockedStatus
            },
            { outputRoot: resolvedOutputRoot }
        );
    }

    function summarize() {
        const totalReads = stats.hits + stats.misses + stats.stale + stats.invalid;
        return {
            ...stats,
            total_reads: totalReads,
            hit_rate: totalReads > 0 ? Number((stats.hits / totalReads).toFixed(4)) : 0,
            cache_dir: path.relative(resolvedOutputRoot, outputCacheDir)
        };
    }

    return {
        fetchDetail,
        summarize,
        ttlDays
    };
}
