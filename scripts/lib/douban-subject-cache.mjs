import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const CACHE_SCHEMA_VERSION = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const BLOCKED_STATUSES = new Set([403, 404]);

function isValidSubjectPayload(payload, expectedSubjectId) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return false;
    }
    const title = String(payload.title || payload.name || '').trim();
    if (!title) return false;
    if (payload.id !== undefined && payload.id !== null && String(payload.id).trim() !== '') {
        if (String(payload.id).trim() !== String(expectedSubjectId).trim()) {
            return false;
        }
    }
    return true;
}

export function createDoubanSubjectCache({
    rootDir,
    ttlDays = 7,
    noRatingTtlMs = DAY_MS,
    blocked403TtlMs = DAY_MS,
    blocked404TtlMs = DAY_MS,
    now = () => Date.now()
}) {
    const cacheDir = path.resolve(rootDir, '.cache/douban/subjects');
    const ttlMs = Math.max(0, ttlDays) * DAY_MS;
    const runtimeCooldowns = new Map();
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

    async function fetchDetail({ kind, subjectId, endpoint, fetchJson }) {
        const key = `${kind}:${subjectId}`;
        const cached = await readCache(kind, subjectId);
        const nowMs = now();
        const cooldown = runtimeCooldowns.get(key);

        if (cooldown && cooldown.until > nowMs) {
            stats.hits += 1;
            return cached.payload || null;
        }

        if (cached.state === 'fresh') {
            stats.hits += 1;
            return cached.blocked ? null : cached.payload;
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
                stats.errors += 1;
                stats.invalidPayloads += 1;
                if (cached.payload) {
                    stats.staleFallbacks += 1;
                    return cached.payload;
                }
                throw new Error(`Invalid Douban subject payload for ${kind}/${subjectId}`);
            }
            runtimeCooldowns.delete(key);
            await writeCache(kind, subjectId, payload, null);
            stats.writes += 1;
            return payload;
        } catch (error) {
            stats.errors += 1;
            const statusCode = Number.isInteger(Number(error?.status)) ? Number(error.status) : null;

            if (statusCode && BLOCKED_STATUSES.has(statusCode)) {
                if (cached.payload) {
                    // 已有健康旧缓存时，403/404 绝不覆写磁盘上的健康旧值，仅设运行期短冷却并回退旧值。
                    runtimeCooldowns.set(key, { status: statusCode, until: nowMs + getCooldownMs(statusCode) });
                    stats.staleFallbacks += 1;
                    console.warn(`Keep healthy Douban cache ${kind}/${subjectId} after HTTP ${statusCode}`);
                    return cached.payload;
                }
                await writeCache(kind, subjectId, null, statusCode);
                stats.writes += 1;
                return null;
            }

            if (cached.payload) {
                stats.staleFallbacks += 1;
                console.warn(`Use stale Douban subject cache ${kind}/${subjectId}: ${error.message}`);
                return cached.payload;
            }
            throw error;
        }
    }

    async function readCache(kind, subjectId) {
        const cachePath = getCachePath(kind, subjectId);

        try {
            const rawText = await readFile(cachePath, 'utf8');
            const cacheEntry = JSON.parse(rawText);
            const fetchedAt = Date.parse(cacheEntry.fetched_at);
            const schemaVersion = cacheEntry.schema_version || 1;
            const payload = cacheEntry.payload;
            const blockedStatus = Number(cacheEntry.blocked_status) || null;
            const isBlockedEntry = schemaVersion >= 2 && BLOCKED_STATUSES.has(blockedStatus);

            if (!Number.isFinite(fetchedAt)) {
                return { state: 'invalid', payload: null };
            }

            if (!payload && !isBlockedEntry) {
                return { state: 'invalid', payload: null };
            }

            if (payload && !isValidSubjectPayload(payload, subjectId)) {
                return { state: 'invalid', payload: null };
            }

            let maxFreshDurationMs = ttlMs;
            if (isBlockedEntry) {
                maxFreshDurationMs = getCooldownMs(blockedStatus);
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
                blocked: isBlockedEntry,
                blockedStatus: isBlockedEntry ? blockedStatus : null
            };
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return { state: 'missing', payload: null };
            }
            return { state: 'invalid', payload: null };
        }
    }

    async function writeCache(kind, subjectId, payload, blockedStatus = null) {
        const cachePath = getCachePath(kind, subjectId);
        await mkdir(path.dirname(cachePath), { recursive: true });
        await writeFile(
            cachePath,
            `${JSON.stringify(
                {
                    schema_version: CACHE_SCHEMA_VERSION,
                    fetched_at: new Date(now()).toISOString(),
                    kind,
                    subject_id: String(subjectId),
                    payload,
                    blocked_status: blockedStatus
                },
                null,
                2
            )}\n`,
            'utf8'
        );
    }

    function getCachePath(kind, subjectId) {
        const safeKind = kind === 'tv' ? 'tv' : 'movie';
        const safeSubjectId = String(subjectId || '').replace(/[^\dA-Za-z_-]/g, '');
        return path.join(cacheDir, safeKind, `${safeSubjectId}.json`);
    }

    function summarize() {
        const totalReads = stats.hits + stats.misses + stats.stale + stats.invalid;
        return {
            ...stats,
            total_reads: totalReads,
            hit_rate: totalReads > 0 ? Number((stats.hits / totalReads).toFixed(4)) : 0,
            cache_dir: path.relative(rootDir, cacheDir)
        };
    }

    return {
        fetchDetail,
        summarize,
        ttlDays
    };
}
