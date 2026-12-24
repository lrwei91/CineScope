#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    createCategoryReport,
    createBuildReport,
    finalizeBuildReport,
    mergeCategoryReport
} from './lib/build-report.mjs';
import { createDoubanSubjectCache } from './lib/douban-subject-cache.mjs';
import { mergeBoxOfficeIntoMovies } from './lib/box-office.mjs';
import { buildMovieReleaseWindows } from './lib/release-windows.mjs';
import {
    dedupeCatalogByStableId,
    getRawDoubanMeta,
    hasConflictingCatalogIdentity,
    hasSeasonConflict,
    normalizeSeasonNumber,
    positiveId,
    resolveStableIdConflicts,
    sharesCatalogIdentity,
    selectCoherentDoubanFields
} from './lib/catalog-dedupe.mjs';
import {
    getItemDate,
    getItemId,
    getPosterPath,
    isValidIsoDate,
    normalizeMatchTitle
} from './lib/catalog-fields.mjs';
import { readJson, writeJson } from './lib/write-json.mjs';
import { createCategorySpecs } from './catalog/category-specs.mjs';
import {
    areAllItemsAcceptedByDatePolicy,
    filterItemsByDatePolicy,
    isAcceptedCatalogDate,
    isPlaceholderFutureYear
} from './catalog/date-policy.mjs';
import { createHttpClient } from './catalog/http-client.mjs';
import { applyCatalogTrailers } from './catalog/trailers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_ROOT = path.resolve(process.env.CINESCOPE_OUTPUT_ROOT || ROOT_DIR);

const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const CATEGORY_IDS = String(process.env.CATEGORY_IDS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
const TMDB_API_BASE = 'https://api.themoviedb.org/3';
const CURRENT_YEAR = new Date().getFullYear();
const END_OF_CURRENT_YEAR = `${CURRENT_YEAR}-12-31`;
const DOUBAN_DEFAULT_USER_ID = 'lrwei91';
const BUILD_REPORT_PATH = 'json/build_report.json';
const UPDATE_TASK = String(process.env.UPDATE_TASK || (CATEGORY_IDS.length > 0 ? 'partial' : 'full')).trim();
const TV_ARCHIVE_MIN_DATE = String(process.env.TV_ARCHIVE_MIN_DATE || '2020-01-01').trim();
const BOX_OFFICE_PATH = 'json/maoyan_box_office.json';
const MAX_TMDB_DISCOVER_PAGES = 50;
const MAX_POSTER_BYTES = 10 * 1024 * 1024;
const MIN_POSTER_BYTES = 12;
const MAX_POSTER_REDIRECTS = 3;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
// 年份估算日期用可枚举的 Symbol 键标记，对象展开会保留该键，JSON.stringify 会忽略它。
const ESTIMATED_DATE_SYMBOL = Symbol('cinescope.estimatedDate');
const DOUBAN_SUBJECT_CACHE_TTL_DAYS = getNumberEnv('DOUBAN_SUBJECT_CACHE_TTL_DAYS', 14);
const HTTP_REQUEST_TIMEOUT_MS = getNumberEnv('HTTP_REQUEST_TIMEOUT_MS', 15000);
const SKIP_POSTER_DOWNLOADS = getBooleanEnv('SKIP_POSTER_DOWNLOADS', false);
const BILIBILI_TRAILER_CONFIG = {
    forceBootstrap: getBooleanEnv('BILIBILI_TRAILER_FORCE_BOOTSTRAP', false),
    bootstrapPageLimit: getNumberEnv('BILIBILI_TRAILER_BOOTSTRAP_PAGE_LIMIT', 8),
    incrementalPageLimit: getNumberEnv('BILIBILI_TRAILER_INCREMENTAL_PAGE_LIMIT', 4),
    requestDelayMs: getNumberEnv('BILIBILI_TRAILER_REQUEST_DELAY_MS', 1200),
    requestJitterMs: getNumberEnv('BILIBILI_TRAILER_REQUEST_JITTER_MS', 400),
    maxRetries: getNumberEnv('BILIBILI_TRAILER_MAX_RETRIES', 3),
    retryBaseDelayMs: getNumberEnv('BILIBILI_TRAILER_RETRY_BASE_DELAY_MS', 3000),
    enableSearchFallback: getBooleanEnv('BILIBILI_TRAILER_ENABLE_SEARCH_FALLBACK', false),
    requestTimeoutMs: getNumberEnv('BILIBILI_TRAILER_REQUEST_TIMEOUT_MS', 15000)
};

const doubanSubjectCache = createDoubanSubjectCache({
    rootDir: ROOT_DIR,
    outputRoot: OUTPUT_ROOT,
    ttlDays: DOUBAN_SUBJECT_CACHE_TTL_DAYS
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REQUEST_HEADERS = {
    Referer: 'https://m.douban.com/',
    'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
    Accept: 'application/json'
};

const { fetchJson, fetchRaw, fetchHtml, fetchTmdbJson } = createHttpClient({
    requestHeaders: REQUEST_HEADERS,
    timeoutMs: HTTP_REQUEST_TIMEOUT_MS,
    tmdbApiBase: TMDB_API_BASE,
    tmdbApiKey: TMDB_API_KEY
});

const CATEGORY_SPECS = createCategorySpecs({
    endOfCurrentYear: END_OF_CURRENT_YEAR,
    tvArchiveMinDate: TV_ARCHIVE_MIN_DATE
});

// 单轮运行内对重复请求做 Promise 去重，坏响应/异常自动剔除防止毒化缓存。
const collectionPromiseCache = new Map();
const tmdbDetailPromiseCache = new Map();

function resetRunRequestCaches() {
    collectionPromiseCache.clear();
    tmdbDetailPromiseCache.clear();
}

function hasImageFilename(pathname) {
    return /(?:^|\/)[^/.\s][^/]*\.(?:jpe?g|png|webp)$/i.test(pathname);
}

export function isAllowedPosterUrl(remoteUrl) {
    if (typeof remoteUrl !== 'string' || /[\\\u0000-\u001f\u007f-\u009f]/.test(remoteUrl)) return false;
    const text = remoteUrl.trim();
    if (!/^https:\/\/[^/\s]/i.test(text) || /\s/.test(text)) return false;
    try {
        const parsed = new URL(text);
        if (parsed.protocol !== 'https:' || !hasImageFilename(parsed.pathname)) return false;
        if (parsed.username !== '' || parsed.password !== '') return false;
        if (parsed.port !== '') return false;
        const hostname = parsed.hostname.toLowerCase();
        return (
            hostname === 'doubanio.com' ||
            hostname.endsWith('.doubanio.com') ||
            hostname === 'image.tmdb.org'
        );
    } catch {
        return false;
    }
}

export function sanitizePosterUrl(remoteUrl) {
    if (typeof remoteUrl !== 'string' || /[\\\u0000-\u001f\u007f-\u009f]/.test(remoteUrl)) return null;
    const text = remoteUrl.trim();
    if (text.startsWith('posters/') || text.startsWith('/')) {
        if (text.startsWith('/posters/') || /[\s?#]/.test(text)) return null;
        const parts = text.split('/').slice(1);
        if (parts.some((part) => !part || part === '.' || part === '..')) return null;
        if (!hasImageFilename(text) || (text.startsWith('/') && parts.length !== 1)) return null;
        return text;
    }
    return isAllowedPosterUrl(text) ? text : null;
}

export function isValidPosterBuffer(buffer) {
    if (!buffer || buffer.length < MIN_POSTER_BYTES || buffer.length > MAX_POSTER_BYTES) {
        return false;
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
    if (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
    ) {
        return true;
    }
    if (
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return true;
    }
    return false;
}

export async function readResponseBufferWithLimit(response, maxBytes = MAX_POSTER_BYTES) {
    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            await response.body?.cancel?.().catch(() => {});
            throw new Error(`Poster exceeds size limit (${declared} > ${maxBytes})`);
        }
    }

    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = Buffer.from(value);
                total += chunk.length;
                if (total > maxBytes) {
                    await reader.cancel().catch(() => {});
                    throw new Error(`Poster exceeds size limit (> ${maxBytes})`);
                }
                chunks.push(chunk);
            }
        } finally {
            reader.releaseLock?.();
        }
        return Buffer.concat(chunks, total);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
        throw new Error(`Poster exceeds size limit (${buffer.length} > ${maxBytes})`);
    }
    return buffer;
}

export async function fetchPosterWithSafeRedirects(
    remoteUrl,
    { fetchRawImpl = fetchRaw, maxRedirects = MAX_POSTER_REDIRECTS } = {}
) {
    let currentUrl = remoteUrl;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
        if (!isAllowedPosterUrl(currentUrl)) {
            throw new Error('Disallowed poster URL host');
        }
        const response = await fetchRawImpl(currentUrl, {
            headers: {
                Referer: 'https://movie.douban.com/',
                'User-Agent': REQUEST_HEADERS['User-Agent']
            },
            redirect: 'manual'
        });

        if (REDIRECT_STATUS.has(response.status)) {
            const location = response.headers?.get?.('location');
            await response.body?.cancel?.().catch(() => {});
            if (!location) {
                throw new Error(`Poster redirect missing Location header (${response.status})`);
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }

        if (!response.ok) {
            await response.body?.cancel?.().catch(() => {});
            const error = new Error(`Poster request failed (${response.status})`);
            error.status = response.status;
            throw error;
        }

        return response;
    }

    throw new Error(`Poster exceeded redirect limit (${maxRedirects})`);
}

async function isValidExistingPoster(filePath) {
    let handle = null;
    try {
        const info = await lstat(filePath);
        if (!info.isFile() || info.isSymbolicLink()) return false;
        if (info.size < MIN_POSTER_BYTES || info.size > MAX_POSTER_BYTES) return false;
        handle = await open(filePath, 'r');
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header, 0, 12, 0);
        return bytesRead >= MIN_POSTER_BYTES && isValidPosterBuffer(header.subarray(0, bytesRead));
    } catch {
        return false;
    } finally {
        await handle?.close().catch(() => {});
    }
}

async function writeBinaryAtomic(targetPath, buffer) {
    const dir = path.dirname(targetPath);
    await mkdir(dir, { recursive: true });
    const tempPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${randomUUID()}`);
    let handle = null;
    try {
        handle = await open(tempPath, 'wx', 0o644);
        await handle.writeFile(buffer);
        await handle.close();
        handle = null;
        await rename(tempPath, targetPath);
    } catch (error) {
        await handle?.close().catch(() => {});
        await rm(tempPath, { force: true }).catch(() => {});
        throw error;
    }
}

function isValidIsoTimestamp(value) {
    if (typeof value !== 'string') return false;
    const text = value.trim();
    if (!text) return false;
    const match = text.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/);
    if (!match) return false;
    if (!isValidIsoDate(match[1])) return false;
    if (match[2] !== undefined) {
        const hour = Number(match[2]);
        const minute = Number(match[3]);
        const second = match[4] !== undefined ? Number(match[4]) : 0;
        if (hour > 23 || minute > 59 || second > 59) return false;
    }
    return Number.isFinite(Date.parse(text));
}

function isCompliantPersistedPosterPath(value) {
    if (value === null || value === undefined || value === '') return true;
    if (typeof value !== 'string') return false;
    if (value !== value.trim()) return false;
    return sanitizePosterUrl(value) === value;
}

function areItemPostersCompliant(kind, item) {
    if (!item || typeof item !== 'object') return false;
    if (!isCompliantPersistedPosterPath(item.poster_path)) return false;
    if (kind === 'tv' && Array.isArray(item.seasons)) {
        for (const season of item.seasons) {
            if (!season || typeof season !== 'object') return false;
            if (!isCompliantPersistedPosterPath(season.poster_path)) return false;
        }
    }
    return true;
}

function validateSnapshotPair(spec, prevLatestPayload, prevCompletePayload, datePolicy = {}) {
    const payloadKey = spec.kind === 'tv' ? 'shows' : 'movies';
    const prevLatestItems = Array.isArray(prevLatestPayload?.[payloadKey]) ? prevLatestPayload[payloadKey] : [];
    const prevCompleteItems = Array.isArray(prevCompletePayload?.[payloadKey]) ? prevCompletePayload[payloadKey] : [];

    const hasValidTimestamps =
        isValidIsoTimestamp(prevLatestPayload?.metadata?.last_updated) &&
        isValidIsoTimestamp(prevCompletePayload?.metadata?.last_updated);

    const latestTotal = prevLatestPayload?.metadata?.total_items;
    const completeTotal = prevCompletePayload?.metadata?.total_items;
    const hasValidTotals =
        Number.isSafeInteger(latestTotal) && latestTotal === prevLatestItems.length &&
        Number.isSafeInteger(completeTotal) && completeTotal === prevCompleteItems.length;

    const latestIds = new Set();
    let latestIdsValid = prevLatestItems.length > 0;
    for (const item of prevLatestItems) {
        const id = getItemId(item);
        if (!id || latestIds.has(id)) {
            latestIdsValid = false;
            break;
        }
        latestIds.add(id);
    }

    const completeIds = new Set();
    let completeIdsValid = prevCompleteItems.length > 0;
    for (const item of prevCompleteItems) {
        const id = getItemId(item);
        if (!id || completeIds.has(id)) {
            completeIdsValid = false;
            break;
        }
        completeIds.add(id);
    }

    let latestSubsetOfComplete = true;
    for (const id of latestIds) {
        if (!completeIds.has(id)) {
            latestSubsetOfComplete = false;
            break;
        }
    }

    const datesValid =
        areAllItemsAcceptedByDatePolicy(spec.kind, prevLatestItems, datePolicy) &&
        areAllItemsAcceptedByDatePolicy(spec.kind, prevCompleteItems, datePolicy);

    const postersValid =
        prevLatestItems.every((item) => areItemPostersCompliant(spec.kind, item)) &&
        prevCompleteItems.every((item) => areItemPostersCompliant(spec.kind, item));

    const valid =
        hasValidTimestamps &&
        hasValidTotals &&
        latestIdsValid &&
        completeIdsValid &&
        latestSubsetOfComplete &&
        datesValid &&
        postersValid;

    return {
        valid,
        hasValidTimestamps,
        hasValidTotals,
        latestIdsValid,
        completeIdsValid,
        latestSubsetOfComplete,
        datesValid,
        postersValid,
        prevLatestItems,
        prevCompleteItems
    };
}

async function main() {
    resetRunRequestCaches();
    const runNow = new Date();
    const activeCategorySpecs =
        CATEGORY_IDS.length > 0
            ? CATEGORY_SPECS.filter((spec) => CATEGORY_IDS.includes(spec.id))
            : CATEGORY_SPECS;

    if (CATEGORY_IDS.length > 0 && activeCategorySpecs.length === 0) {
        throw new Error(`No category spec matched CATEGORY_IDS=${CATEGORY_IDS.join(',')}`);
    }

    const previousBuildReport = await readJson(BUILD_REPORT_PATH, null, { outputRoot: OUTPUT_ROOT, rootDir: ROOT_DIR });
    const buildReport = createBuildReport({
        activeCategorySpecs,
        isPartial: CATEGORY_IDS.length > 0,
        tmdbEnabled: Boolean(TMDB_API_KEY),
        doubanSubjectCacheTtlDays: doubanSubjectCache.ttlDays,
        doubanSearchCacheTtlDays: null,
        doubanSearchQueryLimit: null,
        previousReport: previousBuildReport,
        taskName: UPDATE_TASK,
        now: runNow
    });
    buildReport.warnings = [];

    const shouldLoadBoxOffice = activeCategorySpecs.some((spec) => spec.id === 'movie_cn');
    const boxOfficePayload = shouldLoadBoxOffice ? await loadBoxOfficePayloadFromCache() : null;

    for (const spec of activeCategorySpecs) {
        const datePolicy = { minDate: spec.minDate || null, now: runNow };
        const existingLatestPayload = await readJson(spec.latestPath, null, { outputRoot: OUTPUT_ROOT, rootDir: ROOT_DIR });
        const existingCompletePayload = await readJson(spec.completePath, null, { outputRoot: OUTPUT_ROOT, rootDir: ROOT_DIR });
        const result = await buildCategoryData(spec, boxOfficePayload, existingCompletePayload, runNow, { existingLatestPayload });
        const resolved = resolveCategoryPayloadsWithPairFallback(
            spec,
            result,
            existingLatestPayload,
            existingCompletePayload,
            datePolicy
        );

        if (resolved.warning) {
            buildReport.warnings.push(resolved.warning);
            console.warn(resolved.warning);
        }

        await writeJson(spec.latestPath, resolved.latestPayload, { outputRoot: OUTPUT_ROOT });
        await writeJson(spec.completePath, resolved.completePayload, { outputRoot: OUTPUT_ROOT });
        mergeCategoryReport(buildReport, resolved.report);
        console.log(
            `[${spec.id}] latest=${getPayloadItemCount(spec.kind, resolved.latestPayload)} complete=${getPayloadItemCount(spec.kind, resolved.completePayload)} -> ${spec.latestPath}, ${spec.completePath}`
        );
        logFallbackSummary(spec.id, resolved.report.fallback_summary);
    }

    if (boxOfficePayload) {
        buildReport.box_office = boxOfficePayload.metadata;
        console.log(`[box_office_cache] total=${boxOfficePayload.metadata.total_items} <- ${BOX_OFFICE_PATH}`);
    }

    if (CATEGORY_IDS.length === 0) {
        try {
            const doubanStatusesPayload = await buildDoubanStatusesPayload(DOUBAN_DEFAULT_USER_ID);
            if (doubanStatusesPayload.metadata.total_items > 0) {
                await writeJson('json/douban_statuses.json', doubanStatusesPayload, { outputRoot: OUTPUT_ROOT });
                buildReport.douban_statuses = {
                    user_id: DOUBAN_DEFAULT_USER_ID,
                    total_items: doubanStatusesPayload.metadata.total_items,
                    last_updated: doubanStatusesPayload.metadata.last_updated
                };
                console.log(
                    `[douban_statuses] user=${DOUBAN_DEFAULT_USER_ID} total=${doubanStatusesPayload.metadata.total_items} -> json/douban_statuses.json`
                );
            } else {
                const msg = '[douban_statuses] Fetched 0 items, keeping existing snapshot';
                console.warn(msg);
                buildReport.warnings.push(msg);
                buildReport.douban_statuses = { status: 'degraded', reason: 'fetch_returned_empty' };
            }
        } catch (error) {
            const msg = `[douban_statuses] Failed to fetch: ${error.message}, keeping existing snapshot`;
            console.warn(msg);
            buildReport.warnings.push(msg);
            buildReport.douban_statuses = { status: 'degraded', reason: error.message };
        }
    }

    if (CATEGORY_IDS.length === 0) {
        try {
            const { generateDoubanTop250 } = await import('./generate_douban_top250.mjs');
            const top250Result = await generateDoubanTop250({ silent: true, outputRoot: OUTPUT_ROOT, rootDir: ROOT_DIR });
            if (top250Result && top250Result.total_items > 0) {
                buildReport.douban_top250 = {
                    total_items: top250Result.total_items,
                    last_updated: top250Result.last_updated
                };
                console.log(`[douban_top250] total=${top250Result.total_items} -> json/douban_top250.json`);
            } else {
                console.warn('[douban_top250] Update returned no items, keeping existing data');
                buildReport.douban_top250 = { status: 'skipped', reason: 'no_items' };
            }
        } catch (error) {
            console.warn(`[douban_top250] Failed to update: ${error.message}, keeping existing data`);
            buildReport.douban_top250 = { status: 'failed', error: error.message };
        }
    }

    buildReport.douban_subject_cache = doubanSubjectCache.summarize();
    buildReport.douban_search_cache = null;
    finalizeBuildReport(buildReport);
    await writeJson(BUILD_REPORT_PATH, buildReport, { outputRoot: OUTPUT_ROOT });
    console.log(`[build_report] -> ${BUILD_REPORT_PATH}`);
}

async function loadBoxOfficePayloadFromCache() {
    try {
        const payload = await readJson(BOX_OFFICE_PATH, null, { outputRoot: OUTPUT_ROOT, rootDir: ROOT_DIR });
        if (!payload || typeof payload !== 'object' || !Array.isArray(payload.movies)) {
            throw new Error('cached payload is invalid');
        }
        return payload;
    } catch (error) {
        console.warn(`Maoyan box office cache skipped: ${error.message}`);
        return null;
    }
}

export function resolveCategoryPayloadsWithPairFallback(
    spec,
    result,
    existingLatestPayload,
    existingCompletePayload,
    datePolicy = {}
) {
    const nextLatestCount = getPayloadItemCount(spec.kind, result.latestPayload);
    const nextCompleteCount = getPayloadItemCount(spec.kind, result.completePayload);
    const freshSourceCount = result.freshSourceCount ?? nextCompleteCount;

    if (freshSourceCount > 0 && nextLatestCount > 0 && nextCompleteCount > 0) {
        return {
            latestPayload: result.latestPayload,
            completePayload: result.completePayload,
            report: result.report,
            warning: null
        };
    }

    const prevLatestCount = getPayloadItemCount(spec.kind, existingLatestPayload);
    const prevCompleteCount = getPayloadItemCount(spec.kind, existingCompletePayload);

    if (prevLatestCount > 0 && prevCompleteCount > 0) {
        const check = validateSnapshotPair(spec, existingLatestPayload, existingCompletePayload, datePolicy);
        if (!check.valid) {
            throw new Error(
                `[${spec.id}] upstream returned empty (fresh=${freshSourceCount}) and previous snapshot pair is invalid ` +
                `(timestamps=${check.hasValidTimestamps}, totals=${check.hasValidTotals}, latestIds=${check.latestIdsValid}, ` +
                `completeIds=${check.completeIdsValid}, subset=${check.latestSubsetOfComplete}, dates=${check.datesValid}, posters=${check.postersValid})`
            );
        }

        const fallbackSummary = {
            ...(result.fallbackSummary || { total: 0, byStatus: [], sampleIds: [], sampleIdsByStatus: {} }),
            preserved_previous_snapshot: true
        };
        const report = createCategoryReport(spec, {
            doubanSourceResults: [],
            doubanSourceItems: [],
            doubanItems: [],
            tmdbItems: [],
            mergedCandidateItems: [],
            mergedItems: [],
            finallyDedupedItems: [],
            tmdbEnrichedItems: check.prevCompleteItems,
            latestItems: check.prevLatestItems,
            fallbackSummary
        });
        return {
            latestPayload: existingLatestPayload,
            completePayload: existingCompletePayload,
            report,
            warning: `[${spec.id}] upstream resolved empty (fresh=${freshSourceCount}, latest=${nextLatestCount}, complete=${nextCompleteCount}); preserved paired previous snapshot (latest=${prevLatestCount}, complete=${prevCompleteCount})`
        };
    }

    throw new Error(
        `[${spec.id}] upstream resolved empty (fresh=${freshSourceCount}) and no valid paired previous snapshot is available`
    );
}

function getPayloadItemCount(kind, payload) {
    if (!payload || typeof payload !== 'object') return 0;
    return kind === 'tv'
        ? Array.isArray(payload.shows) ? payload.shows.length : 0
        : Array.isArray(payload.movies) ? payload.movies.length : 0;
}

export async function buildCategoryData(
    spec,
    boxOfficePayload = null,
    existingCompletePayload = null,
    now = new Date(),
    deps = {}
) {
    const datePolicy = { minDate: spec.minDate || null, now };
    const fallbackCollector = createFallbackCollector();
    const doubanSourceResults = [
        ...(await buildDoubanSourceResults(spec, fallbackCollector, datePolicy, deps)),
        ...buildDoubanOverrideResults(spec)
    ];
    const doubanSourceItems = filterItemsByDatePolicy(
        spec.kind,
        sortByDateDesc(doubanSourceResults.flatMap((sourceResult) => sourceResult.items)),
        datePolicy
    );
    const doubanItems = dedupeBySignature(spec.kind, doubanSourceItems);
    const doubanLookup = createDoubanLookup(spec.kind, doubanItems);

    const tmdbEnabled = deps.tmdbEnabled ?? Boolean(TMDB_API_KEY);
    const tmdbItems = tmdbEnabled && spec.tmdb
        ? await (deps.buildTmdbItemsImpl ? deps.buildTmdbItemsImpl(spec, doubanLookup) : buildTmdbItems(spec, doubanLookup))
        : [];
    const mergedCandidateItems = filterItemsByDatePolicy(
        spec.kind,
        sortByDateDesc([...tmdbItems, ...doubanItems]),
        datePolicy
    );
    const mergedItems = dedupeBySignature(spec.kind, mergedCandidateItems);

    // 二次去重兜底：按日期分桶合并未通过 ID 匹配的同名同日作品
    const finallyDedupedItems = dedupeByNameAndYear(spec.kind, mergedItems);
    const tmdbEnrichedItems =
        tmdbEnabled && spec.tmdb
            ? await (deps.enrichItemsWithTmdbFallbackImpl
                ? deps.enrichItemsWithTmdbFallbackImpl(spec, finallyDedupedItems)
                : enrichItemsWithTmdbFallback(spec, finallyDedupedItems))
            : finallyDedupedItems;
    const boxOfficeRows = boxOfficePayload?.metadata?.status === 'ok' ? boxOfficePayload.movies : [];
    const boxOfficeMergedItems =
        spec.id === 'movie_cn' && boxOfficeRows.length > 0
            ? mergeBoxOfficeIntoMovies(tmdbEnrichedItems, boxOfficeRows)
            : tmdbEnrichedItems;

    // 在历史回填前先执行分类业务过滤与日期策略过滤，再统计真实有效新源数量；
    // 若过滤后无有效新条目，绝不把 preservedItems 或被剔除条目冒充新源覆写旧快照。
    const freshFilteredItems = resolveStableIdConflicts(
        spec.kind,
        dedupeCatalogByStableId(
            spec.kind,
            filterItemsByDatePolicy(spec.kind, boxOfficeMergedItems, datePolicy).filter((item) =>
                spec.includeCatalogItem ? spec.includeCatalogItem(item) : true
            )
        )
    );
    const freshSourceCount = freshFilteredItems.length;
    if (freshSourceCount === 0) {
        const emptyLatestPayload = createPayload(spec, [], [], 'latest', now);
        const emptyCompletePayload = createPayload(spec, [], [], 'complete', now);
        const fallbackSummary = fallbackCollector.summary();
        return {
            freshSourceCount: 0,
            latestPayload: emptyLatestPayload,
            completePayload: emptyCompletePayload,
            latestCount: 0,
            completeCount: 0,
            fallbackSummary,
            report: createCategoryReport(spec, {
                doubanSourceResults,
                doubanSourceItems,
                doubanItems,
                tmdbItems,
                mergedCandidateItems,
                mergedItems,
                finallyDedupedItems,
                tmdbEnrichedItems: [],
                latestItems: [],
                fallbackSummary
            })
        };
    }

    const payloadKey = spec.kind === 'movie' ? 'movies' : 'shows';
    const rawExistingItems = Array.isArray(existingCompletePayload?.[payloadKey])
        ? existingCompletePayload[payloadKey]
        : [];
    // 预告回填前同样按日期策略过滤历史条目，阻断 2030-01-01 等脏旧数据进入。
    const eligibleExistingItems = filterItemsByDatePolicy(spec.kind, rawExistingItems, datePolicy);
    const existingLatestItems = filterItemsByDatePolicy(
        spec.kind,
        deps.existingLatestItems ?? deps.existingLatestPayload?.[payloadKey],
        datePolicy
    );

    const backfilledItems = sortByDateDesc(resolveStableIdConflicts(
        spec.kind,
        filterItemsByDatePolicy(
            spec.kind,
            dedupeCatalogByStableId(
                spec.kind,
                backfillFromExistingItems(spec.kind, freshFilteredItems, eligibleExistingItems, datePolicy)
            ).filter((item) => !spec.includeCatalogItem || spec.includeCatalogItem(item)),
            datePolicy
        )
    ));

    const preTrailerLatestItems = selectLatestItems(spec, backfilledItems, now);
    const applyTrailersImpl = deps.applyCatalogTrailersImpl || applyCatalogTrailers;
    const trailerResult = await applyTrailersImpl({
        spec,
        completeItems: backfilledItems,
        latestItems: preTrailerLatestItems,
        existingItems: eligibleExistingItems,
        existingLatestItems,
        rootDir: ROOT_DIR,
        config: BILIBILI_TRAILER_CONFIG
    });

    // 两层在预告同步前已经完成去重和筛选，保留各自的预告结果。
    const { completeItems: finalItems, latestItems } = trailerResult;
    const sourceResults = [
        ...doubanSourceResults.map((sourceResult) => ({
            slug: sourceResult.slug,
            source: 'douban',
            items: sourceResult.items,
            fetchError: sourceResult.fetchError || null
        })),
        ...(tmdbItems.length > 0
            ? [{ slug: spec.tmdb.discoverPath.replace('/', ''), source: 'tmdb', items: tmdbItems }]
            : []),
        ...(spec.id === 'movie_cn' && boxOfficeRows.length > 0
            ? [{ slug: 'maoyan_box_office', source: 'maoyan', items: boxOfficeRows }]
            : []),
        ...trailerResult.sourceResults
    ];

    const latestPayload = createPayload(spec, latestItems, sourceResults, 'latest', now);
    const completePayload = createPayload(spec, finalItems, sourceResults, 'complete', now);

    return {
        freshSourceCount,
        latestPayload,
        completePayload,
        latestCount: latestItems.length,
        completeCount: finalItems.length,
        fallbackSummary: fallbackCollector.summary(),
        report: createCategoryReport(spec, {
            doubanSourceResults,
            doubanSourceItems,
            doubanItems,
            tmdbItems,
            mergedCandidateItems,
            mergedItems,
            finallyDedupedItems,
            tmdbEnrichedItems: finalItems,
            latestItems,
            fallbackSummary: fallbackCollector.summary()
        })
    };
}

function buildDoubanOverrideResults(spec) {
    if (!Array.isArray(spec.doubanOverrideItems) || spec.doubanOverrideItems.length === 0) {
        return [];
    }

    return [
        {
            slug: 'douban_override',
            rawCount: spec.doubanOverrideItems.length,
            includedCount: spec.doubanOverrideItems.length,
            items: spec.doubanOverrideItems.map((item) => structuredClone(item))
        }
    ];
}

async function buildDoubanSourceResults(spec, fallbackCollector, datePolicy, deps = {}) {
    const sourceResults = [];
    const fetchCollectionImpl = deps.fetchAllCollectionItemsImpl || fetchAllCollectionItems;
    const fetchDetailImpl = deps.fetchDoubanSubjectDetailImpl || fetchDoubanSubjectDetail;
    const materializePosterImpl = deps.materializePosterImpl || materializePoster;

    for (const source of spec.doubanSources || []) {
        let rawCollectionItems = [];
        let fetchError = null;
        try {
            const fetchedRows = await fetchCollectionImpl(source.slug, source.totalLimit);
            if (!Array.isArray(fetchedRows)) {
                throw new Error(`Invalid Douban collection rows for ${source.slug}`);
            }
            for (const row of fetchedRows) {
                if (!isValidDoubanCollectionRow(row)) {
                    throw new Error(`Invalid Douban collection item in ${source.slug}`);
                }
            }
            rawCollectionItems = fetchedRows;
        } catch (error) {
            fetchError = error;
            console.warn(`Douban collection fallback for ${spec.id}/${source.slug}: ${error.message}`);
        }

        const collectionItems = rawCollectionItems.filter((item) =>
            source.includeItem ? source.includeItem(item) : true
        );

        const normalizedItems = await mapWithConcurrency(collectionItems, 6, async (item) => {
            const detail = await fetchDetailImpl(spec.kind, item.id, {
                onFallback: (event) => fallbackCollector.recordStatus(event?.subjectId ?? item.id, event?.status, event?.error)
            }).catch((error) => {
                fallbackCollector.record(item.id, error);
                return null;
            });

            // 归一化阶段即执行严格日期与占位远期过滤，避免给将被过滤的条目下载海报。
            const normalizedItem =
                spec.kind === 'tv'
                    ? normalizeDoubanTvEntry(item, detail, datePolicy)
                    : normalizeDoubanMovieEntry(item, detail, datePolicy);

            if (!normalizedItem) {
                return null;
            }

            const localPosterPath = await materializePosterImpl(spec.id, normalizedItem.id, normalizedItem.poster_path);
            // 若外域海报被拒绝（返回 null），必须同步清空顶层与首季 poster_path，不得保留外域原始 URL。
            normalizedItem.poster_path = localPosterPath ?? null;
            if (spec.kind === 'tv' && normalizedItem.seasons?.[0]) {
                normalizedItem.seasons[0].poster_path = localPosterPath ?? null;
            }

            return normalizedItem;
        });

        sourceResults.push({
            slug: source.slug,
            source: 'douban',
            rawCount: rawCollectionItems.length,
            includedCount: collectionItems.length,
            fetchError: fetchError ? fetchError.message : null,
            items: normalizedItems.filter(Boolean)
        });
    }

    return sourceResults;
}

function createFallbackCollector() {
    const stats = {
        total: 0,
        byStatus: new Map(),
        sampleIds: [],
        sampleIdsByStatus: new Map(),
        seenKeys: new Set(),
        seenSampleIds: new Set()
    };

    function recordStatus(itemId, rawStatus, error = null) {
        const idText = String(itemId ?? '').trim();
        const status =
            Number.isInteger(Number(rawStatus)) && Number(rawStatus) > 0
                ? String(Number(rawStatus))
                : typeof rawStatus === 'string' && rawStatus.trim()
                    ? rawStatus.trim()
                    : Number.isInteger(Number(error?.status))
                        ? String(Number(error.status))
                        : 'unknown';
        const dedupeKey = `${status}::${idText}`;
        if (stats.seenKeys.has(dedupeKey)) return;
        stats.seenKeys.add(dedupeKey);

        stats.total += 1;
        stats.byStatus.set(status, (stats.byStatus.get(status) || 0) + 1);

        if (idText && !stats.seenSampleIds.has(idText) && stats.sampleIds.length < 10) {
            stats.seenSampleIds.add(idText);
            stats.sampleIds.push(idText);
        }
        if (idText) {
            if (!stats.sampleIdsByStatus.has(status)) stats.sampleIdsByStatus.set(status, []);
            const statusSamples = stats.sampleIdsByStatus.get(status);
            if (!statusSamples.includes(idText) && statusSamples.length < 10) {
                statusSamples.push(idText);
            }
        }

        if (status !== '400' && status !== '403' && status !== '404' && error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`Fallback to collection item ${idText}: ${message}`);
        }
    }

    return {
        recordStatus,
        record(itemId, error) {
            const status = Number.isInteger(Number(error?.status)) ? String(Number(error.status)) : 'unknown';
            recordStatus(itemId, status, error);
        },
        summary() {
            const sampleIdsByStatus = {};
            for (const [status, ids] of [...stats.sampleIdsByStatus.entries()].sort(([left], [right]) =>
                left.localeCompare(right)
            )) {
                sampleIdsByStatus[status] = [...ids];
            }
            return {
                total: stats.total,
                byStatus: [...stats.byStatus.entries()].sort(([left], [right]) => left.localeCompare(right)),
                sampleIds: [...stats.sampleIds],
                sampleIdsByStatus
            };
        }
    };
}

function logFallbackSummary(categoryId, summary) {
    if (!summary || summary.total === 0) return;

    const statusText = summary.byStatus.map(([status, count]) => `${status}=${count}`).join(', ');
    const sampleText = summary.sampleIds.length > 0 ? ` sample=${summary.sampleIds.join(',')}` : '';
    console.warn(`[${categoryId}] douban detail fallback total=${summary.total} ${statusText}${sampleText}`);
}

function getNumberEnv(name, fallbackValue) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) ? value : fallbackValue;
}

function getBooleanEnv(name, fallbackValue) {
    const value = String(process.env[name] || '').trim().toLowerCase();
    if (!value) return fallbackValue;
    if (['1', 'true', 'yes', 'on'].includes(value)) return true;
    if (['0', 'false', 'no', 'off'].includes(value)) return false;
    return fallbackValue;
}

async function buildTmdbItems(spec, doubanLookup) {
    const discoverItems = await fetchTmdbDiscoverItems(spec.tmdb.discoverPath, spec.tmdb.params);

    const normalizedItems = await mapWithConcurrency(discoverItems, 6, async (item) => {
        const detail = await fetchTmdbDetail(spec.tmdb.detailPath, item.id).catch((error) => {
            console.warn(`Skip TMDB detail ${item.id}: ${error.message}`);
            return null;
        });

        if (!detail) return null;

        const doubanMatch = findDoubanMatch(spec.kind, doubanLookup, {
            title: detail.title || detail.name || item.title || item.name,
            originalTitle:
                detail.original_title || detail.original_name || item.original_title || item.original_name || '',
            aliases: Array.isArray(item.aka) ? item.aka : [],
            date:
                detail.release_date ||
                detail.first_air_date ||
                item.release_date ||
                item.first_air_date ||
                ''
        });

        return spec.kind === 'tv'
            ? normalizeTmdbTvEntry(detail, doubanMatch)
            : normalizeTmdbMovieEntry(detail, doubanMatch);
    });

    return normalizedItems.filter(Boolean);
}

async function enrichItemsWithTmdbFallback(spec, items) {
    if (!TMDB_API_KEY || !spec.tmdb) return items;

    const searchPath = spec.kind === 'tv' ? '/search/tv' : '/search/movie';
    const detailPath = spec.kind === 'tv' ? '/tv' : '/movie';

    return mapWithConcurrency(items, 4, async (item) => {
        const needsTmdbLink = !positiveId(item.tmdb_id);
        const needsOverview = !String(item.overview || '').trim();
        if (!needsTmdbLink && !needsOverview) return item;

        // 已有 tmdb_id 时直接按 ID 拉详情，跳过多余搜索请求。
        if (positiveId(item.tmdb_id)) {
            const detail = await fetchTmdbDetail(detailPath, item.tmdb_id).catch((error) => {
                console.warn(`Skip TMDB detail ${item.tmdb_id}: ${error.message}`);
                return null;
            });
            return detail ? mergeTmdbFallbackIntoItem(spec.kind, item, detail) : item;
        }

        const detail = await searchTmdbDetail(searchPath, {
            title: item.title || item.name || item.original_title || item.original_name || '',
            originalTitle: item.subtitle || item.original_title || item.original_name || '',
            date: getItemDate(spec.kind, item)
        });

        if (!detail) return item;
        return mergeTmdbFallbackIntoItem(spec.kind, item, detail);
    });
}

export function isValidTmdbDetailMatch(detail, { title, originalTitle, date, expectedId = null } = {}) {
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return false;
    if (expectedId !== null && (!positiveId(detail.id) || positiveId(detail.id) !== positiveId(expectedId))) return false;
    const year = String(date || '').slice(0, 4);
    const titleKey = normalizeMatchTitle(title);
    const originalTitleKey = normalizeMatchTitle(originalTitle);
    const score = scoreTmdbSearchResult(detail, titleKey, originalTitleKey, year);
    return score >= 6;
}

async function searchTmdbDetail(searchPath, { title, originalTitle, date }) {
    const searchQueries = [...new Set([title, originalTitle].map((value) => String(value || '').trim()).filter(Boolean))];
    const year = String(date || '').slice(0, 4);

    for (const query of searchQueries) {
        const params = {
            language: 'zh-CN',
            query,
            include_adult: 'false',
            page: 1
        };

        if (year) {
            if (searchPath === '/search/movie') {
                params.primary_release_year = year;
            } else {
                params.first_air_date_year = year;
            }
        }

        const searchResult = await fetchTmdbJson(searchPath, params).catch((error) => {
            console.warn(`TMDB search failed for ${query}: ${error.message}`);
            return null;
        });

        const results = Array.isArray(searchResult?.results) ? searchResult.results : [];
        if (results.length === 0) continue;

        const bestMatch = pickBestTmdbSearchResult(results, title, originalTitle, year);
        if (!bestMatch?.id) continue;

        const detailPath = searchPath === '/search/tv' ? '/tv' : '/movie';
        const detail = await fetchTmdbDetail(detailPath, bestMatch.id).catch((error) => {
            console.warn(`Skip TMDB fallback detail ${bestMatch.id}: ${error.message}`);
            return null;
        });

        if (detail && isValidTmdbDetailMatch(detail, { title, originalTitle, date, expectedId: bestMatch.id })) {
            return detail;
        }
    }

    return null;
}

export function pickBestTmdbSearchResult(results, title, originalTitle, year) {
    if (!Array.isArray(results) || results.length === 0) return null;
    const titleKey = normalizeMatchTitle(title);
    const originalTitleKey = normalizeMatchTitle(originalTitle);

    const best = results
        .map((result) => ({
            result,
            score: scoreTmdbSearchResult(result, titleKey, originalTitleKey, year)
        }))
        .filter((entry) => entry.score >= 6)
        .sort((left, right) => right.score - left.score)[0];

    return best?.result || null;
}

function scoreTmdbSearchResult(result, titleKey, originalTitleKey, year) {
    const candidateTitle = normalizeMatchTitle(result?.title || result?.name || '');
    const candidateOriginalTitle = normalizeMatchTitle(result?.original_title || result?.original_name || '');
    const candidateYear = String(result?.release_date || result?.first_air_date || '').slice(0, 4);

    if (year && candidateYear) {
        const diff = Math.abs(Number(candidateYear) - Number(year));
        if (Number.isFinite(diff) && diff > 1) return -1;
    }

    let score = 0;
    if (titleKey && candidateTitle && candidateTitle === titleKey) score += 8;
    if (titleKey && candidateOriginalTitle && candidateOriginalTitle === titleKey) score += 7;
    if (originalTitleKey && candidateTitle && candidateTitle === originalTitleKey) score += 6;
    if (originalTitleKey && candidateOriginalTitle && candidateOriginalTitle === originalTitleKey) score += 6;

    // 标题完全不匹配时直接拒绝，防止盲选热门首条。
    if (score === 0) return -1;

    if (year && candidateYear === year) score += 4;
    if (Number.isFinite(Number(result?.popularity))) {
        score += Math.min(Number(result.popularity) / 100, 2);
    }

    return score;
}

export function mergeTmdbFallbackIntoItem(kind, item, detail) {
    const tmdbId = positiveId(item.tmdb_id) ? item.tmdb_id : positiveId(detail.id) ? detail.id : null;
    const tmdbUrl = tmdbId ? `https://www.themoviedb.org/${kind === 'tv' ? 'tv' : 'movie'}/${tmdbId}` : item.tmdbUrl || null;
    const overview = item.overview || detail.overview || '';
    const posterPath = item.poster_path || detail.poster_path || null;
    const imdbId = item.imdb_id || detail.external_ids?.imdb_id || null;

    if (kind === 'tv') {
        return {
            ...item,
            // 严禁 fallback 结果覆盖已有条目的稳定 id 与非空剧名。
            id: item.id,
            name: item.name || detail.name,
            original_name: item.original_name || detail.original_name || detail.name || item.name,
            tmdb_id: tmdbId,
            tmdbUrl,
            overview,
            poster_path: posterPath,
            backdrop_path: item.backdrop_path || detail.backdrop_path || null,
            imdb_id: imdbId,
            genres: item.genres?.length ? item.genres : Array.isArray(detail.genres) ? detail.genres : [],
            networks: item.networks?.length ? item.networks : Array.isArray(detail.networks) ? detail.networks : [],
            vote_average: item.vote_average || detail.vote_average || 0,
            vote_count: item.vote_count || detail.vote_count || 0,
            countries: item.countries?.length ? item.countries : extractStringList(detail.origin_country),
            languages: item.languages?.length ? item.languages : [detail.original_language].filter(Boolean),
            number_of_episodes: item.number_of_episodes || detail.number_of_episodes || null,
            episodes_info: item.episodes_info || detail.status || null,
            status: item.status || detail.status || '',
            seasons: Array.isArray(item.seasons) && item.seasons.length > 0
                ? item.seasons.map((season) => ({
                      ...season,
                      poster_path: season.poster_path || detail.poster_path || null,
                      overview: season.overview || detail.overview || ''
                  }))
                : item.seasons
        };
    }

    return {
        ...item,
        id: item.id,
        title: item.title || detail.title,
        original_title: item.original_title || detail.original_title || detail.title || item.title,
        tmdb_id: tmdbId,
        tmdbUrl,
        overview,
        poster_path: posterPath,
        imdb_id: imdbId,
        countries: item.countries?.length ? item.countries : extractStringList(detail.production_countries),
        languages: item.languages?.length ? item.languages : [detail.original_language].filter(Boolean),
        durations: item.durations?.length ? item.durations : detail.runtime ? [`${detail.runtime}分钟`] : []
    };
}

function isValidDoubanCollectionRow(entry) {
    return Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) && positiveId(entry.id) &&
        typeof entry.title === 'string' && entry.title.trim());
}

export async function fetchAllCollectionItems(
    slug,
    totalLimit = null,
    { fetchJsonImpl = fetchJson, useCache = fetchJsonImpl === fetchJson } = {}
) {
    const key = `${slug}::${totalLimit ?? 'all'}`;
    if (useCache && collectionPromiseCache.has(key)) {
        return collectionPromiseCache.get(key);
    }

    const promise = (async () => {
        const items = [];
        const seenIds = new Set();
        let start = 0;
        let declaredTotal = null;
        let expectedTotal = null;
        let pageIndex = 0;

        while (expectedTotal === null || start < expectedTotal) {
            const data = await fetchJsonImpl(
                `https://m.douban.com/rexxar/api/v2/subject_collection/${slug}/items?start=${start}&count=50`
            );
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                throw new Error(`Invalid Douban collection payload for ${slug} (start=${start})`);
            }
            if (data.code !== undefined && data.code !== null && Number(data.code) !== 0) {
                throw new Error(`Douban collection returned business error code=${data.code} for ${slug} (start=${start})`);
            }
            if (
                (typeof data.msg === 'string' && data.msg.trim() !== '') ||
                (typeof data.message === 'string' && data.message.trim() !== '') ||
                (data.error !== undefined && data.error !== null && String(data.error).trim() !== '')
            ) {
                throw new Error(`Douban collection returned error payload for ${slug} (start=${start})`);
            }
            if (!Array.isArray(data.subject_collection_items)) {
                throw new Error(`Invalid Douban collection payload for ${slug} (start=${start})`);
            }
            const pageItems = data.subject_collection_items;
            const reportedTotal = Number(data.total);
            if (data.total !== undefined && data.total !== null) {
                if (!Number.isSafeInteger(reportedTotal) || reportedTotal < 0 ||
                    (typeof data.total !== 'number' && (typeof data.total !== 'string' || !/^[0-9]+$/.test(data.total)))) {
                    throw new Error('Invalid Douban collection total for ' + slug);
                }
                const effectiveTotal = totalLimit ? Math.min(reportedTotal, totalLimit) : reportedTotal;
                // 第 2 页及以后若 total 突降到当前已抓数以下或归零，视为异常半量响应。
                if (pageIndex > 0 && expectedTotal !== null && effectiveTotal < expectedTotal) {
                    throw new Error(
                        `Douban collection total dropped unexpectedly for ${slug} (${expectedTotal} -> ${effectiveTotal} at start=${start})`
                    );
                }
                declaredTotal = reportedTotal;
                expectedTotal = effectiveTotal;
            } else if (expectedTotal === null) {
                expectedTotal = start + pageItems.length;
            }
            if (declaredTotal !== null && start + pageItems.length > declaredTotal) {
                throw new Error('Douban collection rows exceed reported total for ' + slug);
            }

            if (pageItems.length === 0) {
                if (seenIds.size < expectedTotal) {
                    throw new Error(`Incomplete Douban collection pagination for ${slug} (${seenIds.size}/${expectedTotal})`);
                }
                break;
            }

            // 逐行严格校验为非空对象、纯 ASCII 数字 ID 与非空标题；并按跨页唯一 ID 集合校验真实新增进度。
            for (const entry of pageItems) {
                if (!isValidDoubanCollectionRow(entry)) {
                    throw new Error(`Invalid Douban collection item in ${slug} (start=${start})`);
                }
                const entryId = positiveId(entry.id);
                if (seenIds.has(entryId)) {
                    throw new Error(`Duplicate Douban collection item id=${entryId} for ${slug} (start=${start})`);
                }
                seenIds.add(entryId);
                items.push({ ...entry, id: Number(entryId), title: entry.title.trim() });
            }

            start += pageItems.length;
            pageIndex += 1;
            if (totalLimit && seenIds.size >= totalLimit) break;
        }

        if (expectedTotal !== null && seenIds.size < expectedTotal) {
            throw new Error(`Incomplete Douban collection pagination for ${slug} (${seenIds.size}/${expectedTotal})`);
        }

        return totalLimit ? items.slice(0, totalLimit) : items;
    })().catch((error) => {
        if (useCache) collectionPromiseCache.delete(key);
        throw error;
    });

    if (useCache) collectionPromiseCache.set(key, promise);
    return promise;
}

async function fetchDoubanSubjectDetail(kind, subjectId, options = {}) {
    const endpoint = kind === 'tv' ? 'tv' : 'movie';
    return doubanSubjectCache.fetchDetail({
        kind,
        subjectId,
        endpoint,
        fetchJson,
        onFallback: options.onFallback
    });
}

export async function materializePoster(
    categoryId,
    subjectId,
    remoteUrl,
    {
        fetchRawImpl = fetchRaw,
        rootDir = ROOT_DIR,
        outputRoot = OUTPUT_ROOT,
        skipDownloads = SKIP_POSTER_DOWNLOADS
    } = {}
) {
    const sanitized = sanitizePosterUrl(remoteUrl);
    if (!sanitized) {
        if (remoteUrl !== undefined && remoteUrl !== null && String(remoteUrl).trim() !== '') {
            console.warn(`Poster download skipped (disallowed host) for ${subjectId}`);
        }
        return null;
    }
    if (!/^https:\/\//i.test(sanitized)) {
        return sanitized;
    }

    const relativePath = `posters/douban/${categoryId}/${subjectId}.jpg`;
    const existingPath = path.resolve(rootDir, relativePath);
    const targetPath = path.resolve(outputRoot, relativePath);

    for (const candidatePath of [targetPath, existingPath]) {
        if (await isValidExistingPoster(candidatePath)) {
            return relativePath;
        }
    }

    if (skipDownloads) {
        return sanitized;
    }

    try {
        const response = await fetchPosterWithSafeRedirects(sanitized, { fetchRawImpl });
        const posterBuffer = await readResponseBufferWithLimit(response, MAX_POSTER_BYTES);
        if (!isValidPosterBuffer(posterBuffer)) {
            console.warn(`Poster download skipped (invalid image bytes) for ${subjectId} (${posterBuffer.length} bytes)`);
            return null;
        }
        await writeBinaryAtomic(targetPath, posterBuffer);
        return relativePath;
    } catch (error) {
        console.warn(`Poster download skipped for ${subjectId}: ${error.message}`);
        return null;
    }
}

async function fetchTmdbDiscoverItems(discoverPath, extraParams) {
    const items = [];
    let page = 1;
    let totalPages = 1;

    while (page <= totalPages && page <= MAX_TMDB_DISCOVER_PAGES) {
        const data = await fetchTmdbJson(discoverPath, { ...extraParams, page });
        items.push(...(data.results || []));
        totalPages = Math.min(data.total_pages || 1, MAX_TMDB_DISCOVER_PAGES);
        page += 1;
    }

    return items;
}

async function buildDoubanStatusesPayload(userId, options = {}) {
    const timestamp = new Date().toISOString();
    const statuses = await fetchDoubanUserStatuses(userId, options);
    return {
        metadata: {
            last_updated: timestamp,
            source: 'douban-public-page',
            user_id: userId,
            total_items: Object.keys(statuses).length
        },
        statuses
    };
}

export function isSuspiciousDoubanPeopleHtml(html) {
    const text = String(html || '').trim();
    if (!text) return true;
    return /检测到有异常请求|登录豆瓣|sec\.douban\.com|name="form_email"|captcha_image|请先登录/i.test(text);
}

const STATUS_LABEL_MAP = {
    wishlist: '想看',
    wish: '想看',
    watching: '在看',
    do: '在看',
    watched: '看过',
    collect: '看过'
};

const VOID_HTML_TAGS = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));

function peopleHref(tag) {
    const match = tag.match(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    return match?.[1] || match?.[2] || match?.[3] || '';
}

// 同时跟踪卡片、评论和分页的标签深度，只有当前作用域中的作品链接和后页链接有效。
function scanPeopleHtml(html) {
    const text = String(html || '').replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    const stack = [];
    const hidden = [];
    const cards = [];
    const nextLinks = [];
    let cardCount = 0;
    let incomplete = /<[^>]*\bcomment-item\b[^>]*$/i.test(text);
    const tags = /<(\/?)([a-z][a-z0-9:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
    for (const match of text.matchAll(tags)) {
        const [tag, closing, rawName] = match;
        const name = rawName.toLowerCase();
        const end = match.index + tag.length;
        if (closing) {
            let index = stack.length - 1;
            while (index >= 0 && stack[index].name !== name) index -= 1;
            if (index < 0) continue;
            // 不完整的分页或卡片不能由外层容器的结束标签补齐。
            for (let i = index + 1; i < stack.length; i += 1) {
                if (stack[i].pager || stack[i].next) throw new Error('Truncated Douban people paginator');
                if (stack[i].card || stack[i].grid || stack[i].hidden) incomplete = true;
            }
            const node = stack[index];
            stack.length = index;
            if (node.hidden && !stack.at(-1)?.hidden) hidden.push([node.start, end]);
            if (node.date) node.inCard.date = text.slice(node.contentStart, match.index).trim();
            if (node.card) cards.push(node.card);
            continue;
        }
        const attr = tag.match(/\sclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const classes = (attr?.[1] || attr?.[2] || attr?.[3] || '').split(/\s+/);
        const parent = stack.at(-1);
        const ignored = parent?.hidden || name === 'aside' || name === 'footer' ||
            classes.some((value) => ['aside', 'comment', 'comments', 'footer'].includes(value));
        const node = { name, start: match.index, hidden: ignored };
        if (!ignored) {
            node.grid = classes.includes('grid-view');
            node.pager = classes.includes('paginator');
            node.inPager = node.pager || parent?.inPager;
            node.next = node.inPager && classes.includes('next');
            node.inNext = (node.next || parent?.inNext) && !classes.includes('disabled');
            if (name === 'a' && node.inNext) nextLinks.push(peopleHref(tag));
            if (classes.includes('item') && classes.includes('comment-item')) {
                cardCount += 1;
                if (parent?.inCard) incomplete = true;
                node.card = { links: [], workLinks: [], hasWorkRegion: false };
            }
            node.inCard = node.card || parent?.inCard;
            if (node.inCard) {
                if (name === 'span' && classes.includes('date')) {
                    node.date = true;
                    node.contentStart = end;
                }
                node.work = parent?.work || classes.includes('pic') || classes.includes('title');
                if (node.work) node.inCard.hasWorkRegion = true;
                // 无 .pic/.title 的简版卡片仅兼容无类名包裹的直接作品链接。
                node.plain = Boolean(node.card) || (parent?.plain && !attr && (name === 'div' || name === 'a'));
                if (name === 'a' && node.work) node.inCard.workLinks.push(peopleHref(tag));
                else if (name === 'a' && node.plain) node.inCard.links.push(peopleHref(tag));
            }
        }
        if (!VOID_HTML_TAGS.has(name) && !tag.endsWith('/>')) stack.push(node);
    }
    if (stack.some((node) => node.pager) || /<[^>]*\bpaginator\b[^>]*$/i.test(text)) {
        throw new Error('Truncated Douban people paginator');
    }
    if (stack.some((node) => node.grid || node.hidden || node.card)) incomplete = true;
    const chunks = [];
    let cursor = 0;
    for (const [start, end] of hidden) {
        chunks.push(text.slice(cursor, start));
        cursor = end;
    }
    chunks.push(text.slice(cursor));
    return { cleaned: chunks.join(' '), cards, cardCount, incomplete, nextLinks };
}

function extractDoubanPeopleReportedTotal(cleaned, statusOrSlug) {
    const label = STATUS_LABEL_MAP[statusOrSlug];
    const headings = cleaned.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) || [];
    const totals = [];
    for (const heading of headings) {
        const text = heading.replace(/<[^>]*>/g, '');
        const match = text.match(/(想看|在看|看过)(?:的(?:电影|影视))?\s*[（(]\s*(\d+)\s*部?\s*[)）]/);
        if (match && (!label || match[1] === label)) totals.push(Number(match[2]));
    }
    const subjectNum = cleaned.match(/class=["'][^"']*\bsubject-num\b[^"']*["'][^>]*>[^<]*\/\s*(\d+)/i);
    if (subjectNum) totals.push(Number(subjectNum[1]));
    if (new Set(totals).size > 1 || totals.some((total) => !Number.isSafeInteger(total))) {
        throw new Error('Inconsistent Douban people totals');
    }
    return totals[0] ?? null;
}

export function isExplicitEmptyDoubanPeopleHtml(html, statusOrSlug = null) {
    const { cleaned, cardCount, incomplete } = scanPeopleHtml(html);
    if (cardCount || incomplete) return false;
    const reportedTotal = extractDoubanPeopleReportedTotal(cleaned, statusOrSlug);
    if (reportedTotal !== null) return reportedTotal === 0;
    const text = cleaned.replace(/<[^>]+>/g, ' ').trim();
    return /^(?:共\s*)?0\s*部$|没有标记|还没有看过|还没有想看|还没有在看/.test(text);
}

export async function fetchDoubanUserStatuses(
    userId,
    { fetchHtmlImpl = fetchHtml, sleepImpl = sleep } = {}
) {
    const statusMap = {
        wish: 'wishlist',
        do: 'watching',
        collect: 'watched'
    };
    const statuses = {};

    for (const [slug, normalizedStatus] of Object.entries(statusMap)) {
        let start = 0;
        let expectedNextPage = false;
        let statusReportedTotal = null;
        const collectedIds = new Set();
        const seenPageFingerprints = new Set();

        while (true) {
            // 统一交由 http-client 的单层重试，避免 3×3 双层重试放大风控。
            const html = await fetchHtmlImpl(buildDoubanPeopleUrl(userId, slug, start), {
                maxAttempts: 3
            });

            if (isSuspiciousDoubanPeopleHtml(html)) {
                throw new Error(`Suspicious or blocked Douban people page for ${slug} (start=${start})`);
            }

            const page = parseDoubanPeoplePage(html, normalizedStatus, slug);
            if (page.invalidCardCount > 0) {
                throw new Error(
                    `Invalid Douban people card link for ${slug}: invalid=${page.invalidCardCount} (start=${start})`
                );
            }
            const hasExplicitEmptyMarker = !page.items.length && isExplicitEmptyDoubanPeopleHtml(html, slug);

            if (page.reportedTotal !== null) {
                if (statusReportedTotal !== null && page.reportedTotal !== statusReportedTotal) {
                    throw new Error(
                        `Douban people reported total changed for ${slug} (${statusReportedTotal} -> ${page.reportedTotal})`
                    );
                }
                statusReportedTotal = page.reportedTotal;
            }

            if (statusReportedTotal !== null && statusReportedTotal > 0 && page.items.length === 0) {
                throw new Error(
                    `Incomplete Douban people page for ${slug}: reported=${statusReportedTotal}, parsed=0 (start=${start})`
                );
            }
            if (expectedNextPage && page.items.length === 0) {
                throw new Error(`Truncated Douban people pagination for ${slug} (start=${start})`);
            }
            if (page.items.length === 0 && !hasExplicitEmptyMarker) {
                throw new Error(`Unrecognized empty Douban people page for ${slug} (start=${start})`);
            }

            if (page.items.length > 0) {
                const fingerprint = page.items.map((item) => item.subjectId).sort().join(',');
                if (seenPageFingerprints.has(fingerprint)) {
                    throw new Error(`Duplicate Douban people page detected for ${slug} (start=${start})`);
                }
                seenPageFingerprints.add(fingerprint);
            }

            // 按跨页唯一 ID 集合校验重叠/重复卡片，防止少项写出。
            for (const item of page.items) {
                if (collectedIds.has(item.subjectId)) {
                    throw new Error(
                        `Overlapping Douban people subject id=${item.subjectId} for ${slug} (start=${start})`
                    );
                }
                collectedIds.add(item.subjectId);
                statuses[item.subjectId] = {
                    status: item.status,
                    updatedAt: item.updatedAt
                };
            }

            if (!page.hasNextPage) {
                if (statusReportedTotal !== null && collectedIds.size !== statusReportedTotal) {
                    throw new Error(
                        `Incomplete Douban people snapshot for ${slug}: reported=${statusReportedTotal}, collected=${collectedIds.size}`
                    );
                }
                break;
            }
            if (page.items.length === 0) {
                throw new Error(`Pagination stalled on Douban people page for ${slug} (start=${start})`);
            }
            if (page.nextStart === null || page.nextStart <= start) {
                throw new Error(`Invalid Douban people nextStart for ${slug} (start=${start}, nextStart=${page.nextStart})`);
            }
            // 若 next 偏移跨度与本页解析出的卡片数或唯一集合总数不一致，拒绝半量覆写。
            if (page.nextStart - start !== page.items.length || collectedIds.size !== page.nextStart) {
                throw new Error(
                    `Partial Douban people page parsed for ${slug} (start=${start}, nextStart=${page.nextStart}, parsed=${page.items.length}, unique=${collectedIds.size})`
                );
            }

            expectedNextPage = true;
            start = page.nextStart;
            await sleepImpl(1000);
        }
    }

    return statuses;
}

function buildDoubanPeopleUrl(userId, slug, start) {
    const url = new URL(`https://movie.douban.com/people/${encodeURIComponent(userId)}/${slug}`);
    url.searchParams.set('start', String(start));
    url.searchParams.set('sort', 'time');
    url.searchParams.set('rating', 'all');
    url.searchParams.set('filter', 'all');
    url.searchParams.set('mode', 'grid');
    return url.toString();
}

export function parseDoubanPeoplePage(html, normalizedStatus, statusOrSlug = normalizedStatus) {
    const { cleaned: rawHtml, cards, cardCount, incomplete, nextLinks } = scanPeopleHtml(html);
    const items = [];
    for (const card of cards) {
        const links = card.hasWorkRegion ? card.workLinks : card.links;
        const ids = new Set(links.map((href) => {
            const match = href.match(/^https?:\/\/movie\.douban\.com\/subject\/([0-9]+)\/?$/i);
            return positiveId(match?.[1]);
        }));
        if (ids.size !== 1 || ids.has(null)) continue;
        items.push({
            subjectId: [...ids][0],
            status: normalizedStatus,
            updatedAt: card.date || new Date().toISOString()
        });
    }
    const invalidCardCount = Math.max(cardCount - items.length, incomplete ? 1 : 0);
    const hasNextPage = nextLinks.length > 0;
    let nextStart = null;
    for (const href of nextLinks) {
        const nextUrl = new URL(href.replace(/&amp;/g, '&'), 'https://movie.douban.com');
        const start = positiveId(nextUrl.searchParams.get('start'));
        if (!start || (nextStart !== null && nextStart !== Number(start))) {
            throw new Error('Invalid Douban people nextStart');
        }
        nextStart = Number(start);
    }
    const reportedTotal = extractDoubanPeopleReportedTotal(rawHtml, statusOrSlug);
    return { items, hasNextPage, nextStart, reportedTotal, invalidCardCount };
}

export async function fetchTmdbDetail(
    detailPath,
    itemId,
    { fetchTmdbJsonImpl = fetchTmdbJson, useCache = fetchTmdbJsonImpl === fetchTmdbJson } = {}
) {
    if (!positiveId(itemId)) throw new Error('Invalid TMDB detail id');
    const key = `${detailPath}::${itemId}`;
    if (useCache && tmdbDetailPromiseCache.has(key)) {
        return tmdbDetailPromiseCache.get(key);
    }

    const promise = fetchTmdbJsonImpl(`${detailPath}/${itemId}`, {
        language: 'zh-CN',
        append_to_response: 'external_ids'
    })
        .then((detail) => {
            if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
                throw new Error(`Invalid TMDB detail payload for ${detailPath}/${itemId}`);
            }
            if (
                detail.success === false ||
                (detail.status_code !== undefined && detail.status_code !== null && Number(detail.status_code) !== 0) ||
                (typeof detail.status_message === 'string' && detail.status_message.trim() !== '') ||
                (detail.error !== undefined && detail.error !== null && String(detail.error).trim() !== '')
            ) {
                throw new Error(`TMDB detail error payload for ${detailPath}/${itemId} (status_code=${detail.status_code ?? 'unknown'})`);
            }
            if (!positiveId(detail.id) || positiveId(detail.id) !== positiveId(itemId)) {
                throw new Error(`TMDB detail id mismatch for ${detailPath}/${itemId}`);
            }
            const coreTitle = detailPath.includes('/tv') ? detail.name : detail.title;
            if (typeof coreTitle !== 'string' || !coreTitle.trim()) {
                throw new Error(`Incomplete TMDB detail payload missing title/name for ${detailPath}/${itemId}`);
            }
            return detail;
        })
        .catch((error) => {
            if (useCache) tmdbDetailPromiseCache.delete(key);
            throw error;
        });

    if (useCache) tmdbDetailPromiseCache.set(key, promise);
    return promise;
}

function inferTvProductionState(episodesInfo) {
    const text = String(episodesInfo || '');
    if (/(?:暂未|尚未|仍未|还未|未|没有|还没)\s*完结/.test(text)) return true;
    if (/集全|完结/.test(text)) return false;
    if (/更新/.test(text)) return true;
    // 连载状态未知时不再强行合成 false，避免后续 tv_status_sync 误判完结永久跳过。
    return null;
}

export function normalizeDoubanTvEntry(item, detail, datePolicy = {}) {
    if (!isValidDoubanCollectionRow(item)) return null;
    const subjectId = positiveId(item.id);
    const { date: airDate, isEstimatedYearDate } = extractSubjectDateWithMeta(
        detail?.pubdate,
        item.year,
        null,
        datePolicy
    );
    if (!airDate || !isAcceptedCatalogDate(airDate, datePolicy)) {
        return null;
    }

    const posterUrl = sanitizePosterUrl(
        detail?.cover?.image?.large?.url ||
        detail?.cover?.image?.normal?.url ||
        detail?.pic?.large ||
        item?.pic?.large ||
        item?.pic?.normal ||
        null
    );
    const rating = getRatingValue(detail?.rating?.value) ? detail.rating : item.rating;
    const ratingValue = getRatingValue(rating?.value);
    const directors = extractPersonObjects(detail?.directors);
    const actors = extractPersonObjects(detail?.actors);
    const countries = extractStringList(detail?.countries);
    const languages = extractStringList(detail?.languages);
    const aka = extractStringList(detail?.aka);
    const episodesInfo = detail?.episodes_info || item?.episodes_info || '';
    const totalEpisodes = toPositiveInt(detail?.episodes_count) ?? extractTotalEpisodes(episodesInfo);
    const vendorList = Array.isArray(detail?.vendors)
        ? detail.vendors
              .filter((vendor) => vendor && vendor.title)
              .map((vendor, index) => ({
                  id: index + 1,
                  name: vendor.title,
                  logo_path: vendor.icon || null
              }))
        : [];

    const firstSeason = {
        name: '',
        season_number: 1,
        id: Number(subjectId),
        air_date: airDate,
        episode_count: totalEpisodes,
        vote_average: ratingValue ? Number(ratingValue) : 0,
        poster_path: posterUrl,
        douban_rating: ratingValue,
        douban_link_google: buildDoubanSubjectUrl(subjectId),
        overview: detail?.intro || item.comment || '',
        douban_link_verified: true
    };
    if (isEstimatedYearDate) {
        firstSeason[ESTIMATED_DATE_SYMBOL] = true;
    }

    const entry = {
        id: Number(subjectId),
        name: detail?.title || item.title,
        original_name: detail?.original_title || detail?.title || item.title,
        imdb_id: null,
        genres: extractGenreObjects(detail?.card_subtitle || item.card_subtitle),
        networks: vendorList,
        directors,
        actors,
        countries,
        languages,
        aka,
        homepage: null,
        popularity: null,
        number_of_seasons: 1,
        number_of_episodes: totalEpisodes,
        first_air_date: airDate,
        last_air_date: airDate,
        in_production: inferTvProductionState(episodesInfo),
        status: episodesInfo,
        episodes_info: episodesInfo || null,
        adult: false,
        poster_path: posterUrl,
        backdrop_path: null,
        overview: detail?.intro || item.comment || '',
        rating_count: getRatingCount(rating?.count),
        rating_star_count: getRatingCount(rating?.star_count),
        seasons: [firstSeason]
    };
    if (isEstimatedYearDate) {
        entry[ESTIMATED_DATE_SYMBOL] = true;
    }
    return entry;
}

export function normalizeDoubanMovieEntry(item, detail, datePolicy = {}) {
    if (!isValidDoubanCollectionRow(item)) return null;
    const subjectId = positiveId(item.id);
    const { date: releaseDate, isEstimatedYearDate } = extractSubjectDateWithMeta(
        detail?.pubdate,
        item.year,
        item.release_date,
        datePolicy
    );
    if (!releaseDate || !isAcceptedCatalogDate(releaseDate, datePolicy)) {
        return null;
    }

    const posterUrl = sanitizePosterUrl(
        detail?.cover?.image?.large?.url ||
        detail?.cover?.image?.normal?.url ||
        detail?.pic?.large ||
        item?.cover?.url ||
        null
    );
    const rating = getRatingValue(detail?.rating?.value) ? detail.rating : item.rating;
    const ratingValue = getRatingValue(rating?.value);
    const directors = extractPersonObjects(detail?.directors?.length ? detail.directors : item?.directors);
    const actors = extractPersonObjects(detail?.actors?.length ? detail.actors : item?.actors);
    const countries = extractStringList(detail?.countries);
    const languages = extractStringList(detail?.languages);
    const aka = extractStringList(detail?.aka);
    const overview = detail?.intro || item?.description || '';

    const entry = {
        id: Number(subjectId),
        title: detail?.title || item.title,
        original_title: detail?.original_title || detail?.title || item.title,
        release_date: releaseDate,
        genres: extractGenreObjects(detail?.card_subtitle || item.card_subtitle || item.info),
        directors,
        actors,
        countries,
        languages,
        aka,
        imdb_id: null,
        poster_path: posterUrl,
        douban_rating: ratingValue,
        douban_link_google: buildDoubanSubjectUrl(subjectId),
        douban_link_verified: true,
        overview,
        durations: extractStringList(detail?.durations),
        release_windows: buildMovieReleaseWindows(releaseDate),
        rating_count: getRatingCount(rating?.count),
        rating_star_count: getRatingCount(rating?.star_count),
        type: 'movie'
    };
    if (isEstimatedYearDate) {
        entry[ESTIMATED_DATE_SYMBOL] = true;
    }
    return entry;
}

function normalizeTmdbTvEntry(detail, doubanMatch) {
    if (!detail.first_air_date) return null;

    const doubanMeta = getRawDoubanMeta('tv', doubanMatch);
    const verifiedDoubanId = doubanMeta.verifiedSubjectId;
    const posterPath = sanitizePosterUrl(detail.poster_path || getDoubanField('tv', doubanMatch, 'poster') || null);

    return {
        id: detail.id,
        tmdb_id: detail.id,
        name: detail.name,
        original_name: detail.original_name || detail.name,
        imdb_id: detail.external_ids?.imdb_id || null,
        genres: Array.isArray(detail.genres) ? detail.genres : [],
        type: detail.type || '',
        vote_average: detail.vote_average || 0,
        vote_count: detail.vote_count || 0,
        origin_country: detail.origin_country || [],
        original_language: detail.original_language || '',
        networks: Array.isArray(detail.networks) ? detail.networks : [],
        directors: getDoubanField('tv', doubanMatch, 'directors') || [],
        actors: getDoubanField('tv', doubanMatch, 'actors') || [],
        countries: getDoubanField('tv', doubanMatch, 'countries') || [],
        languages: getDoubanField('tv', doubanMatch, 'languages') || [],
        aka: getDoubanField('tv', doubanMatch, 'aka') || [],
        homepage: detail.homepage || null,
        popularity: detail.popularity || null,
        number_of_seasons: detail.number_of_seasons || 1,
        number_of_episodes: detail.number_of_episodes || null,
        first_air_date: detail.first_air_date,
        last_air_date: detail.last_air_date || detail.first_air_date,
        in_production: typeof detail.in_production === 'boolean' ? detail.in_production : null,
        status: detail.status || '',
        episodes_info: getDoubanField('tv', doubanMatch, 'episodes_info') || detail.status || null,
        adult: Boolean(detail.adult),
        poster_path: posterPath,
        backdrop_path: detail.backdrop_path || null,
        overview: detail.overview || getDoubanField('tv', doubanMatch, 'overview') || '',
        rating_count: verifiedDoubanId ? getRatingCount(doubanMeta.ratingCount) : null,
        rating_star_count: verifiedDoubanId ? getRatingCount(doubanMeta.ratingStarCount) : null,
        seasons: [
            {
                name: '',
                season_number: 1,
                id: detail.id,
                air_date: detail.first_air_date,
                episode_count: detail.number_of_episodes || null,
                vote_average: detail.vote_average || 0,
                poster_path: posterPath,
                douban_rating: verifiedDoubanId ? doubanMeta.rating : null,
                douban_link_google: verifiedDoubanId ? doubanMeta.link : null,
                overview: detail.overview || getDoubanField('tv', doubanMatch, 'overview') || '',
                douban_link_verified: Boolean(verifiedDoubanId)
            }
        ]
    };
}

function normalizeTmdbMovieEntry(detail, doubanMatch) {
    if (!detail.release_date) return null;

    const doubanMeta = getRawDoubanMeta('movie', doubanMatch);
    const verifiedDoubanId = doubanMeta.verifiedSubjectId;
    const posterPath = sanitizePosterUrl(detail.poster_path || getDoubanField('movie', doubanMatch, 'poster') || null);

    return {
        id: detail.id,
        tmdb_id: detail.id,
        title: detail.title,
        original_title: detail.original_title || detail.title,
        release_date: detail.release_date,
        genres: Array.isArray(detail.genres) ? detail.genres : [],
        directors: getDoubanField('movie', doubanMatch, 'directors') || [],
        actors: getDoubanField('movie', doubanMatch, 'actors') || [],
        countries: getDoubanField('movie', doubanMatch, 'countries') || [],
        languages: getDoubanField('movie', doubanMatch, 'languages') || [],
        aka: getDoubanField('movie', doubanMatch, 'aka') || [],
        imdb_id: detail.external_ids?.imdb_id || null,
        poster_path: posterPath,
        douban_rating: verifiedDoubanId ? doubanMeta.rating : null,
        douban_link_google: verifiedDoubanId ? doubanMeta.link : null,
        douban_link_verified: Boolean(verifiedDoubanId),
        overview: detail.overview || getDoubanField('movie', doubanMatch, 'overview') || '',
        durations: getDoubanField('movie', doubanMatch, 'durations') || [],
        release_windows: buildMovieReleaseWindows(detail.release_date),
        rating_count: verifiedDoubanId ? getRatingCount(doubanMeta.ratingCount) : null,
        rating_star_count: verifiedDoubanId ? getRatingCount(doubanMeta.ratingStarCount) : null,
        type: 'movie'
    };
}

function createPayload(spec, items, sourceResults, level, now = new Date()) {
    const timestamp = now.toISOString();
    const sourceSummary = sourceResults.map((sourceResult) => ({
        slug: sourceResult.slug,
        source: sourceResult.source,
        count: sourceResult.items.length,
        fetch_error: sourceResult.fetchError || null
    }));
    const sourceKinds = [...new Set(sourceSummary.map((sourceResult) => sourceResult.source))];
    const categoryName = spec.label || spec.id;

    const metadata = {
        last_updated: timestamp,
        version: '2.0.0',
        update_log: [
            {
                time: timestamp,
                summary: `已同步${categoryName}数据（${level}）：${items.length} 条`
            }
        ],
        source: sourceKinds.join('+') || 'unknown',
        source_collections: sourceSummary,
        total_items: items.length
    };

    return spec.kind === 'tv' ? { metadata, shows: items } : { metadata, movies: items };
}

export function createDoubanLookup(kind, items) {
    const lookup = new Map();

    items.forEach((item) => {
        const title = kind === 'tv' ? item.name : item.title;
        const originalTitle = kind === 'tv' ? item.original_name : item.original_title;
        const date = getItemDate(kind, item);
        const aliases = Array.isArray(item.aka) ? item.aka : [];

        buildLookupKeys(title, originalTitle, ...aliases).forEach((key) => {
            if (!lookup.has(key)) lookup.set(key, []);
            lookup.get(key).push({ item, date });
        });
    });

    return lookup;
}

export function findDoubanMatch(kind, lookup, { title, originalTitle, aliases = [], date }) {
    const year = String(date || '').slice(0, 4);
    const candidates = [];

    buildLookupKeys(title, originalTitle, ...(Array.isArray(aliases) ? aliases : [])).forEach((key) => {
        (lookup.get(key) || []).forEach((entry) => {
            if (kind === 'tv' && hasSeasonConflict(entry.item, { name: title, original_name: originalTitle })) return;
            const candidateYear = String(entry.date || '').slice(0, 4);
            // 年份容差限定 ±1，拒绝相差多年仍同名误匹配。
            if (year && candidateYear) {
                const diff = Math.abs(Number(candidateYear) - Number(year));
                if (Number.isFinite(diff) && diff > 1) return;
            }
            candidates.push(entry);
        });
    });

    if (candidates.length === 0) return null;

    candidates.sort((left, right) => scoreDoubanCandidate(left.date, year) - scoreDoubanCandidate(right.date, year));
    return candidates[0].item;
}

function scoreDoubanCandidate(candidateDate, targetYear) {
    const candidateYear = String(candidateDate || '').slice(0, 4);
    if (!targetYear || !candidateYear) return 10;
    if (candidateYear === targetYear) return 0;
    return Math.abs(Number(candidateYear) - Number(targetYear));
}

function buildLookupKeys(...titles) {
    return [...new Set(titles.map(normalizeMatchTitle).filter(Boolean))];
}

function getDoubanField(kind, match, field) {
    if (!match) return null;

    if (field === 'poster') return getPosterPath(kind, match) || null;
    if (field === 'overview') return (kind === 'tv' ? match.seasons?.[0]?.overview : null) || match.overview || '';
    if (field === 'directors') return match.directors || [];
    if (field === 'actors') return match.actors || [];
    if (field === 'countries') return match.countries || [];
    if (field === 'languages') return match.languages || [];
    if (field === 'aka') return match.aka || [];
    if (field === 'durations') return match.durations || [];
    if (field === 'episodes_info') return match.episodes_info || match.status || null;

    return null;
}

function extractPersonObjects(list) {
    if (!Array.isArray(list)) return [];

    return list
        .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item.name === 'string') return item.name.trim();
            return '';
        })
        .filter(Boolean)
        .map((name, index) => ({ id: index + 1, name }));
}

function extractStringList(list) {
    if (!Array.isArray(list)) return [];

    return list
        .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item.name === 'string') return item.name.trim();
            return '';
        })
        .filter(Boolean);
}

function extractGenreObjects(subtitle) {
    const segments = String(subtitle || '')
        .split('/')
        .map((segment) => segment.trim())
        .filter(Boolean);
    const genreSegment = segments[2] || '';
    const names = genreSegment.split(/\s+/).map((name) => name.trim()).filter(Boolean);

    return names.map((name, index) => ({ id: index + 1, name }));
}

export function extractSubjectDateWithMeta(pubdateList, year, fallbackMonthDay, datePolicy = {}) {
    if (Array.isArray(pubdateList)) {
        for (const pubdate of pubdateList) {
            const match = String(pubdate).match(/\d{4}-\d{2}-\d{2}/);
            if (match && isValidIsoDate(match[0])) {
                return { date: match[0], isEstimatedYearDate: false };
            }
        }
    }

    if (fallbackMonthDay && /^\d{2}\.\d{2}$/.test(fallbackMonthDay) && /^\d{4}$/.test(String(year || ''))) {
        const candidate = `${year}-${fallbackMonthDay.replace('.', '-')}`;
        if (isValidIsoDate(candidate)) {
            return { date: candidate, isEstimatedYearDate: false };
        }
    }

    if (/^\d{4}$/.test(String(year || ''))) {
        if (isPlaceholderFutureYear(year, datePolicy)) {
            return { date: null, isEstimatedYearDate: false };
        }
        return { date: `${year}-01-01`, isEstimatedYearDate: true };
    }

    return { date: null, isEstimatedYearDate: false };
}

export function extractSubjectDate(pubdateList, year, fallbackMonthDay, datePolicy = {}) {
    return extractSubjectDateWithMeta(pubdateList, year, fallbackMonthDay, datePolicy).date;
}

function extractTotalEpisodes(episodesInfo) {
    const text = String(episodesInfo || '');
    const finished = text.match(/(\d+)\s*集全/);
    return finished ? Number(finished[1]) : null;
}

function toPositiveInt(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : null;
}

function buildDoubanSubjectUrl(subjectId) {
    return `https://movie.douban.com/subject/${subjectId}/`;
}

function getRatingValue(value) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue) || numericValue <= 0) return null;
    return numericValue.toFixed(1).replace(/\.0$/, '.0');
}

function getRatingCount(value) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) && numericValue > 0 ? numericValue : null;
}

function sortByDateDesc(items) {
    return [...items].sort((left, right) => {
        const leftDate = getAnyDate(left);
        const rightDate = getAnyDate(right);
        return rightDate.localeCompare(leftDate);
    });
}

export function selectLatestItems(spec, items, referenceDate = new Date()) {
    if (spec.latestSelectionMode === 'current_quarter_all') {
        const quarterItems = selectCurrentQuarterItems(items, referenceDate);
        if (quarterItems.length > 0) return quarterItems;
    }

    return selectLatestItemsByCountOrWindow(spec, items, referenceDate);
}

function selectLatestItemsByCountOrWindow(spec, items, referenceDate = new Date()) {
    if (!Number.isFinite(Number(spec.latestWindowDays)) || Number(spec.latestWindowDays) <= 0) {
        return items.slice(0, spec.latestCount);
    }

    const maxDate = new Date(referenceDate.getTime());
    maxDate.setUTCDate(maxDate.getUTCDate() + Number(spec.latestWindowDays));
    const maxDateText = maxDate.toISOString().slice(0, 10);
    const nearTermItems = items.filter((item) => {
        const itemDate = getAnyDate(item);
        return itemDate && itemDate <= maxDateText;
    });

    if (nearTermItems.length >= spec.latestCount) {
        return nearTermItems.slice(0, spec.latestCount);
    }

    const selected = new Set(nearTermItems);
    const remainder = items.filter((item) => !selected.has(item));
    return [...nearTermItems, ...remainder].slice(0, spec.latestCount);
}

function selectCurrentQuarterItems(items, referenceDate = new Date()) {
    const { quarterStartText, quarterEndText } = getCurrentQuarterDateRange(referenceDate);
    return items.filter((item) => {
        const itemDate = getAnyDate(item);
        return itemDate && itemDate >= quarterStartText && itemDate <= quarterEndText;
    });
}

function getCurrentQuarterDateRange(referenceDate = new Date()) {
    const currentYear = referenceDate.getFullYear();
    const currentMonth = referenceDate.getMonth();
    const quarterStartMonth = Math.floor(currentMonth / 3) * 3;
    const quarterStart = new Date(currentYear, quarterStartMonth, 1);
    const quarterEnd = new Date(currentYear, quarterStartMonth + 3, 0);

    return {
        quarterStartText: formatDateAsLocalIso(quarterStart),
        quarterEndText: formatDateAsLocalIso(quarterEnd)
    };
}

function formatDateAsLocalIso(value) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function getAnyDate(item) {
    return item.release_date || item.first_air_date || item.seasons?.[0]?.air_date || '';
}

function dedupeBySignature(kind, items) {
    const seen = new Map();
    return items.filter((item) => {
        const signature = createItemSignature(kind, item);
        const candidates = seen.get(signature) || [];
        if (candidates.some((other) => sharesCatalogIdentity(kind, other, item))) return false;
        candidates.push(item);
        seen.set(signature, candidates);
        return true;
    });
}

function createItemSignature(kind, item) {
    const title = kind === 'tv' ? item.name : item.title;
    const originalTitle = kind === 'tv' ? item.original_name : item.original_title;
    const date = getItemDate(kind, item);
    const verifiedDoubanId = getRawDoubanMeta(kind, item).verifiedSubjectId;
    const imdbId = item.imdb_id || '';

    // 仅允许经严格校验且原始字段 verified===true 的 HTTPS 豆瓣链接作为 douban:: 签名。
    if (verifiedDoubanId) return `douban::${verifiedDoubanId}`;
    if (positiveId(item.tmdb_id)) return `tmdb::${item.tmdb_id}`;
    if (imdbId) return `imdb::${imdbId}`;

    if (kind === 'movie') {
        return `${normalizeMatchTitle(originalTitle || title)}::${String(date).slice(0, 7)}`;
    }

    return normalizeMatchTitle(originalTitle || title) + '::' + String(date).slice(0, 4);
}

/**
 * 基于日期分桶 + 标题规范化的兜底去重逻辑
 */
export function dedupeByNameAndYear(kind, items) {
    const survivors = [];
    const bucketsByDate = new Map();

    items.forEach((item) => {
        const date = getItemDate(kind, item);
        if (!date) {
            survivors.push(item);
            return;
        }
        const bucket = bucketsByDate.get(date) || [];
        const duplicateEntry = bucket.find(
            (entry) =>
                !hasConflictingCatalogIdentity(kind, entry.item, item) &&
                isLikelySameEntry(kind, entry.item, item)
        );
        if (!duplicateEntry) {
            const nextEntry = { index: survivors.length, item };
            survivors.push(item);
            bucket.push(nextEntry);
            bucketsByDate.set(date, bucket);
            return;
        }

        if (shouldReplaceDuplicate(kind, duplicateEntry.item, item)) {
            survivors[duplicateEntry.index] = item;
            duplicateEntry.item = item;
        }
    });

    return survivors;
}

function isLikelySameEntry(kind, leftItem, rightItem) {
    const leftDate = getItemDate(kind, leftItem);
    const rightDate = getItemDate(kind, rightItem);
    if (!leftDate || !rightDate || leftDate !== rightDate) return false;

    const leftKeys = buildComparableTitleKeys(kind, leftItem);
    const rightKeys = buildComparableTitleKeys(kind, rightItem);
    if (leftKeys.size === 0 || rightKeys.size === 0) return false;

    for (const key of leftKeys) {
        if (rightKeys.has(key)) return true;
    }

    return false;
}

function buildComparableTitleKeys(kind, item) {
    const values = kind === 'tv'
        ? [item.name, item.original_name, ...(Array.isArray(item.aka) ? item.aka : [])]
        : [item.title, item.original_title, ...(Array.isArray(item.aka) ? item.aka : [])];

    return new Set(values.map((value) => normalizeComparableTitle(value)).filter(Boolean));
}

function normalizeComparableTitle(value) {
    return normalizeMatchTitle(value)
        .replace(/jojosbizarreadventure/g, 'jojo')
        .replace(/jojo的奇妙冒险/g, 'jojo')
        .replace(/ジョジョの奇妙な冒険/g, 'jojo')
        .replace(/第[一二三四五六七八九十\d]+(?:季|期)/g, '')
        .replace(/\d+(?:st|nd|rd|th)?season/g, '')
        .replace(/season\d+/g, '')
        .replace(/\d+(?:st|nd|rd|th)?stage/g, '')
        .replace(/stage\d+/g, '')
        .replace(/stage/g, '')
        .replace(/part\d+/g, '')
        .trim();
}

function shouldReplaceDuplicate(kind, currentItem, nextItem) {
    return scoreDuplicateCandidate(kind, nextItem) > scoreDuplicateCandidate(kind, currentItem);
}

function scoreDuplicateCandidate(kind, item) {
    const verifiedDoubanId = getRawDoubanMeta(kind, item).verifiedSubjectId;
    const hasPoster = Boolean(getPosterPath(kind, item));
    const hasOverview = Boolean(String(item.overview || item.seasons?.[0]?.overview || '').trim());
    const aliasCount = Array.isArray(item.aka) ? item.aka.length : 0;

    return (verifiedDoubanId ? 100 : 0) + (hasPoster ? 20 : 0) + (hasOverview ? 10 : 0) + aliasCount;
}

async function mapWithConcurrency(items, concurrency, mapper) {
    const results = new Array(items.length);
    let currentIndex = 0;

    async function worker() {
        while (currentIndex < items.length) {
            const index = currentIndex;
            currentIndex += 1;

            try {
                results[index] = await mapper(items[index], index);
            } catch (error) {
                console.warn(`Skip item ${items[index]?.id}: ${error.message}`);
                results[index] = null;
            }
        }
    }

    const workers = Array.from({ length: Math.min(concurrency, items.length || 1) }, () => worker());
    await Promise.all(workers);
    return results;
}

function catalogLookupKeys(kind, item) {
    const subject = getRawDoubanMeta(kind, item).verifiedSubjectId;
    const tmdb = positiveId(item.tmdb_id);
    const id = getItemId(item);
    return new Set([
        subject && 'douban::' + subject,
        tmdb && 'tmdb::' + tmdb,
        item.imdb_id && 'imdb::' + item.imdb_id,
        id && 'id::' + id,
        createItemSignature(kind, item)
    ].filter(Boolean));
}

function findMatchingOldItem(kind, newItem, existingMap) {
    for (const key of catalogLookupKeys(kind, newItem)) {
        const candidates = (existingMap.get(key) || []).filter((item) => sharesCatalogIdentity(kind, newItem, item));
        if (candidates.length === 1) return candidates[0];
    }
    return null;
}

function isEligiblePosterFallback(posterPath) {
    return sanitizePosterUrl(posterPath) !== null;
}

function isExactCalendarDate(dateText) {
    const value = String(dateText || '').trim();
    return isValidIsoDate(value) && !/^\d{4}-01-01$/.test(value);
}

function pickPreferredSeasonAirDate(newAirDate, oldAirDate, topFirstAirDate, datePolicy = {}, isNewSeasonEstimated = false) {
    const next = String(newAirDate || '').trim();
    const prev = String(oldAirDate || '').trim();
    const top = String(topFirstAirDate || '').trim();

    const nextAccepted = next && isAcceptedCatalogDate(next, datePolicy);
    const prevAccepted = prev && isAcceptedCatalogDate(prev, datePolicy);
    const topAccepted = top && isAcceptedCatalogDate(top, datePolicy);

    // 若新季日期来自年份估算，且同年份旧季已有精确日期，优先保留旧精确首播日。
    if (isNewSeasonEstimated && prevAccepted && isExactCalendarDate(prev) && (!next || prev.slice(0, 4) === next.slice(0, 4))) {
        return prev;
    }
    // 优先采用更精确且已通过日期策略校验的新有效日期（如 2027-02-06 纠正旧 2027-01-01）。
    if (nextAccepted && isExactCalendarDate(next)) return next;
    if (topAccepted && isExactCalendarDate(top) && (!prevAccepted || !isExactCalendarDate(prev))) return top;
    if (prevAccepted && isExactCalendarDate(prev)) return prev;
    if (nextAccepted) return next;
    if (prevAccepted) return prev;
    if (topAccepted) return top;
    return prev || next || null;
}

function sanitizeCatalogItem(kind, item) {
    if (!item || typeof item !== 'object') return item;
    const sanitizedTop = sanitizePosterUrl(item.poster_path);
    const next = { ...item, poster_path: sanitizedTop };
    if (item.tmdb_id != null && !positiveId(item.tmdb_id)) next.tmdb_id = null;
    if ('douban_link_verified' in item) {
        next.douban_link_verified = item.douban_link_verified === true;
    }
    if (kind === 'tv' && Array.isArray(item.seasons)) {
        if (item.douban_link_google && item.seasons[0]?.douban_link_google) {
            const meta = getRawDoubanMeta(kind, item);
            next.rating_count = meta.ratingCount;
            next.rating_star_count = meta.ratingStarCount;
        }
        next.seasons = item.seasons.map((season) => {
            if (!season || typeof season !== 'object') return season;
            const nextSeason = {
                ...season,
                poster_path: sanitizePosterUrl(season.poster_path)
            };
            const number = normalizeSeasonNumber(season.season_number);
            if (number !== null) nextSeason.season_number = number;
            if ('douban_link_verified' in season) {
                nextSeason.douban_link_verified = season.douban_link_verified === true;
            }
            return nextSeason;
        });
    }
    return next;
}

export function backfillFromExistingItems(kind, items, existingItems, datePolicy = {}) {
    // 先按严格全日期策略过滤旧记录，防止主日期合法但 last_air_date/seasons[] 为 2030-01-01 的脏记录进入。
    const eligibleExistingItems = filterItemsByDatePolicy(kind, existingItems, datePolicy).map((item) =>
        sanitizeCatalogItem(kind, item)
    );
    const sanitizedIncomingItems = items.map((item) => sanitizeCatalogItem(kind, item));
    if (eligibleExistingItems.length === 0) {
        return sortByDateDesc(sanitizedIncomingItems);
    }

    const existingMap = new Map();
    // 同一 TMDB 剧可能对应不同季的多条历史记录，不能让最后一条覆盖前面的季。
    for (const oldItem of eligibleExistingItems) {
        for (const key of catalogLookupKeys(kind, oldItem)) {
            if (!existingMap.has(key)) existingMap.set(key, []);
            existingMap.get(key).push(oldItem);
        }
    }

    const matchedOldItems = new Set();
    const backfilled = sanitizedIncomingItems.map((newItem) => {
        const oldItem = findMatchingOldItem(kind, newItem, existingMap);
        if (!oldItem) return newItem;

        matchedOldItems.add(oldItem);
        const merged = { ...newItem };
        if (!positiveId(merged.tmdb_id) && positiveId(oldItem.tmdb_id)) {
            merged.tmdb_id = oldItem.tmdb_id;
            if (oldItem.tmdbUrl) merged.tmdbUrl = oldItem.tmdbUrl;
        }
        if (!merged.imdb_id && oldItem.imdb_id) merged.imdb_id = oldItem.imdb_id;
        if (kind === 'tv') {
            merged.number_of_episodes ??= oldItem.number_of_episodes ?? oldItem.seasons?.[0]?.episode_count ?? null;
            merged.in_production ??= oldItem.in_production ?? null;
            if (!merged.status && oldItem.status) merged.status = oldItem.status;
            if (!merged.episodes_info && oldItem.episodes_info) merged.episodes_info = oldItem.episodes_info;
        }
        if (oldItem.id != null) merged.id = oldItem.id;
        // 锁定可信既有剧名，不被 TMDB discover 译名覆写。
        if (kind === 'tv' && oldItem.name && String(oldItem.name).trim()) {
            merged.name = oldItem.name;
        }
        if (kind === 'movie' && oldItem.title && String(oldItem.title).trim()) {
            merged.title = oldItem.title;
        }

        // 详情 403/降级仅拿到年份估算占位日（YYYY-01-01）时，若同作品旧记录有同年份精确首播日，
        // 保留旧精确首播日并同步顶层与首季口径，避免剧集从 current_quarter_all 掉出。
        const isNewDateEstimated = Boolean(newItem[ESTIMATED_DATE_SYMBOL]);
        if (kind === 'tv' && isNewDateEstimated) {
            const estimatedYear = String(newItem.first_air_date || '').slice(0, 4);
            const oldFirstAir = [oldItem.first_air_date, oldItem.seasons?.[0]?.air_date].find((date) =>
                isExactCalendarDate(date) && date.slice(0, 4) === estimatedYear && isAcceptedCatalogDate(date, datePolicy)
            );
            if (oldFirstAir) {
                merged.first_air_date = oldFirstAir;
                const oldLastAir = String(oldItem.last_air_date || '').trim();
                if (
                    oldLastAir >= oldFirstAir &&
                    isAcceptedCatalogDate(oldLastAir, datePolicy) &&
                    (!merged.last_air_date || merged.last_air_date === newItem.first_air_date)
                ) {
                    merged.last_air_date = oldLastAir;
                } else if (merged.last_air_date === newItem.first_air_date) {
                    merged.last_air_date = oldFirstAir;
                }
                delete merged[ESTIMATED_DATE_SYMBOL];
            }
        } else if (kind === 'movie' && isNewDateEstimated) {
            const estimatedYear = String(newItem.release_date || '').slice(0, 4);
            const oldReleaseDate = String(oldItem.release_date || '').trim();
            if (
                oldReleaseDate &&
                oldReleaseDate.slice(0, 4) === estimatedYear &&
                isExactCalendarDate(oldReleaseDate) &&
                isAcceptedCatalogDate(oldReleaseDate, datePolicy)
            ) {
                merged.release_date = oldReleaseDate;
                merged.release_windows = buildMovieReleaseWindows(oldReleaseDate);
                delete merged[ESTIMATED_DATE_SYMBOL];
            }
        }

        if (kind === 'movie') {
            // 链接、核验状态、评分与评分数整组同源选择，绝不串源或将字符串 "false" 转真。
            const coherent = selectCoherentDoubanFields(merged, oldItem);
            merged.douban_link_google = coherent.douban_link_google;
            merged.douban_link_verified = coherent.douban_link_verified;
            merged.douban_rating = coherent.douban_rating;
            merged.rating_count = coherent.rating_count;
            merged.rating_star_count = coherent.rating_star_count;
        }

        const currentPosterIsLocal = Boolean(merged.poster_path && merged.poster_path.startsWith('posters/'));
        if (!currentPosterIsLocal) {
            if (oldItem.poster_path && oldItem.poster_path.startsWith('posters/')) {
                merged.poster_path = oldItem.poster_path;
            } else if (!merged.poster_path && isEligiblePosterFallback(oldItem.poster_path)) {
                merged.poster_path = sanitizePosterUrl(oldItem.poster_path);
            }
        }

        if ((!Array.isArray(merged.directors) || merged.directors.length === 0) && Array.isArray(oldItem.directors) && oldItem.directors.length > 0) {
            merged.directors = oldItem.directors;
        }
        if ((!Array.isArray(merged.actors) || merged.actors.length === 0) && Array.isArray(oldItem.actors) && oldItem.actors.length > 0) {
            merged.actors = oldItem.actors;
        }
        if ((!Array.isArray(merged.countries) || merged.countries.length === 0) && Array.isArray(oldItem.countries) && oldItem.countries.length > 0) {
            merged.countries = oldItem.countries;
        }
        if ((!Array.isArray(merged.languages) || merged.languages.length === 0) && Array.isArray(oldItem.languages) && oldItem.languages.length > 0) {
            merged.languages = oldItem.languages;
        }
        if ((!Array.isArray(merged.aka) || merged.aka.length === 0) && Array.isArray(oldItem.aka) && oldItem.aka.length > 0) {
            merged.aka = oldItem.aka;
        }
        if ((!merged.overview || merged.overview.trim().length === 0) && oldItem.overview && oldItem.overview.trim().length > 0) {
            merged.overview = oldItem.overview;
        }

        if (kind === 'movie') {
            if ((!Array.isArray(merged.durations) || merged.durations.length === 0) && Array.isArray(oldItem.durations) && oldItem.durations.length > 0) {
                merged.durations = oldItem.durations;
            }
            if ((!Array.isArray(merged.release_windows) || merged.release_windows.length === 0) && Array.isArray(oldItem.release_windows) && oldItem.release_windows.length > 0) {
                merged.release_windows = oldItem.release_windows;
            }
        }

        if (kind === 'tv' && Array.isArray(oldItem.seasons) && oldItem.seasons.length > 0) {
            if (!Array.isArray(merged.seasons) || merged.seasons.length === 0) {
                merged.seasons = oldItem.seasons;
                const meta = getRawDoubanMeta(kind, oldItem);
                merged.rating_count = meta.ratingCount;
                merged.rating_star_count = meta.ratingStarCount;
            } else {
                let firstSeasonCoherent = null;
                merged.seasons = merged.seasons.map((newSeason, index) => {
                    // 作品级已通过可信身份校验，按 season_number 匹配旧季，不因 TMDB 剧 ID != 豆瓣季 ID 而丢失旧季身份。
                    const oldSeason = oldItem.seasons.find((s, oldIndex) => {
                        if (!s || typeof s !== 'object') return false;
                        return (normalizeSeasonNumber(s.season_number) ?? oldIndex + 1) ===
                            (normalizeSeasonNumber(newSeason.season_number) ?? index + 1);
                    });
                    if (!oldSeason) return newSeason;

                    const isFirstSeason = index === 0;
                    // TV 首季链接/核验/评分与同一条记录顶层的 rating_count/rating_star_count 绑定为同一整体同源选择。
                    const coherentSeason = selectCoherentDoubanFields(
                        newSeason,
                        oldSeason,
                        isFirstSeason ? newItem : newSeason,
                        isFirstSeason ? oldItem : oldSeason
                    );
                    if (isFirstSeason) {
                        firstSeasonCoherent = coherentSeason;
                    }
                    const nextAirDate = isFirstSeason && isNewDateEstimated && isExactCalendarDate(merged.first_air_date)
                        ? merged.first_air_date
                        : pickPreferredSeasonAirDate(
                            newSeason.air_date,
                            oldSeason.air_date,
                            isFirstSeason ? merged.first_air_date : null,
                            datePolicy,
                            Boolean(newSeason[ESTIMATED_DATE_SYMBOL] || (isFirstSeason && isNewDateEstimated))
                        );
                    const keepCountKeys =
                        newSeason.rating_count !== undefined || oldSeason.rating_count !== undefined;
                    const keepStarKeys =
                        newSeason.rating_star_count !== undefined || oldSeason.rating_star_count !== undefined;
                    const mergedSeason = {
                        ...newSeason,
                        // 锁定既有稳定季 ID，允许可靠的精确新有效日期纠正首季 air_date。
                        season_number: oldSeason.season_number ?? newSeason.season_number,
                        id: oldSeason.id ?? newSeason.id,
                        air_date: nextAirDate,
                        episode_count: newSeason.episode_count ?? oldSeason.episode_count ??
                            (isFirstSeason ? merged.number_of_episodes : null),
                        douban_link_google: coherentSeason.douban_link_google,
                        douban_link_verified: coherentSeason.douban_link_verified,
                        douban_rating: coherentSeason.douban_rating,
                        ...(keepCountKeys ? { rating_count: coherentSeason.rating_count } : {}),
                        ...(keepStarKeys ? { rating_star_count: coherentSeason.rating_star_count } : {})
                    };
                    if (mergedSeason[ESTIMATED_DATE_SYMBOL] && isExactCalendarDate(nextAirDate)) {
                        delete mergedSeason[ESTIMATED_DATE_SYMBOL];
                    }
                    if (
                        oldSeason.poster_path &&
                        oldSeason.poster_path.startsWith('posters/') &&
                        (!mergedSeason.poster_path || !mergedSeason.poster_path.startsWith('posters/'))
                    ) {
                        mergedSeason.poster_path = oldSeason.poster_path;
                    } else if (!mergedSeason.poster_path && isEligiblePosterFallback(oldSeason.poster_path)) {
                        mergedSeason.poster_path = sanitizePosterUrl(oldSeason.poster_path);
                    }
                    if (
                        (!mergedSeason.overview || mergedSeason.overview.trim().length === 0) &&
                        oldSeason.overview &&
                        oldSeason.overview.trim().length > 0
                    ) {
                        mergedSeason.overview = oldSeason.overview;
                    }
                    return mergedSeason;
                });
                if (firstSeasonCoherent) {
                    merged.rating_count = firstSeasonCoherent.rating_count;
                    merged.rating_star_count = firstSeasonCoherent.rating_star_count;
                }
            }
        }

        return sanitizeCatalogItem(kind, merged);
    });

    // 将所有可保留的新旧身份一同保留送入 resolveStableIdConflicts 统一解冲，
    // 不再预先丢弃冲突历史记录（保住旧已验证豆瓣条目与首季 ID）。
    const preservedItems = eligibleExistingItems.filter((oldItem) => !matchedOldItems.has(oldItem));

    if (preservedItems.length > 0) {
        console.log(`[${kind}] Preserved ${preservedItems.length} valid historical items from existing payload.`);
    }
    return sortByDateDesc([...backfilled, ...preservedItems]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}
