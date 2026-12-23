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
import { dedupeCatalogByStableId } from './lib/catalog-dedupe.mjs';
import {
    getDoubanLink,
    getDoubanRating,
    getItemDate,
    getPosterPath,
    isValidIsoDate,
    normalizeMatchTitle
} from './lib/catalog-fields.mjs';
import { readJson, writeJson } from './lib/write-json.mjs';
import { createCategorySpecs } from './catalog/category-specs.mjs';
import {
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
    ttlDays: DOUBAN_SUBJECT_CACHE_TTL_DAYS
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REQUEST_HEADERS = {
    Referer: 'https://m.douban.com/',
    'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
    Accept: 'application/json'
};

const { fetchJson, fetchBinary, fetchHtml, fetchTmdbJson } = createHttpClient({
    requestHeaders: REQUEST_HEADERS,
    timeoutMs: HTTP_REQUEST_TIMEOUT_MS,
    tmdbApiBase: TMDB_API_BASE,
    tmdbApiKey: TMDB_API_KEY
});

const CATEGORY_SPECS = createCategorySpecs({
    endOfCurrentYear: END_OF_CURRENT_YEAR,
    tvArchiveMinDate: TV_ARCHIVE_MIN_DATE
});

// 单轮运行内对重复请求做 Promise 去重，失败自动剔除防止毒化缓存。
const collectionPromiseCache = new Map();
const tmdbDetailPromiseCache = new Map();

function resetRunRequestCaches() {
    collectionPromiseCache.clear();
    tmdbDetailPromiseCache.clear();
}

export function isAllowedPosterUrl(remoteUrl) {
    try {
        const parsed = new URL(remoteUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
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
        const existingLatestPayload = await readJson(spec.latestPath, null, { outputRoot: OUTPUT_ROOT, rootDir: ROOT_DIR });
        const existingCompletePayload = await readJson(spec.completePath, null, { outputRoot: OUTPUT_ROOT, rootDir: ROOT_DIR });
        const result = await buildCategoryData(spec, boxOfficePayload, existingCompletePayload, runNow);
        const resolved = resolveCategoryPayloadsWithPairFallback(
            spec,
            result,
            existingLatestPayload,
            existingCompletePayload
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

    // Update Douban Top250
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
    existingCompletePayload
) {
    const nextLatestCount = getPayloadItemCount(spec.kind, result.latestPayload);
    const nextCompleteCount = getPayloadItemCount(spec.kind, result.completePayload);
    if (nextLatestCount > 0 && nextCompleteCount > 0) {
        return {
            latestPayload: result.latestPayload,
            completePayload: result.completePayload,
            report: result.report,
            warning: null
        };
    }

    const prevLatestCount = getPayloadItemCount(spec.kind, existingLatestPayload);
    const prevCompleteCount = getPayloadItemCount(spec.kind, existingCompletePayload);
    const payloadKey = spec.kind === 'tv' ? 'shows' : 'movies';

    if (prevLatestCount > 0 && prevCompleteCount > 0) {
        const prevLatestItems = existingLatestPayload[payloadKey];
        const prevCompleteItems = existingCompletePayload[payloadKey];
        const fallbackSummary = {
            ...(result.fallbackSummary || { total: 0, byStatus: [], sampleIds: [] }),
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
            tmdbEnrichedItems: prevCompleteItems,
            latestItems: prevLatestItems,
            fallbackSummary
        });
        return {
            latestPayload: existingLatestPayload,
            completePayload: existingCompletePayload,
            report,
            warning: `[${spec.id}] upstream resolved empty (latest=${nextLatestCount}, complete=${nextCompleteCount}); preserved paired previous snapshot (latest=${prevLatestCount}, complete=${prevCompleteCount})`
        };
    }

    return {
        latestPayload: result.latestPayload,
        completePayload: result.completePayload,
        report: result.report,
        warning: `[${spec.id}] resolved empty and no paired previous snapshot available`
    };
}

function getPayloadItemCount(kind, payload) {
    if (!payload || typeof payload !== 'object') return 0;
    return kind === 'tv'
        ? Array.isArray(payload.shows) ? payload.shows.length : 0
        : Array.isArray(payload.movies) ? payload.movies.length : 0;
}

async function buildCategoryData(spec, boxOfficePayload = null, existingCompletePayload = null, now = new Date()) {
    const datePolicy = { minDate: spec.minDate || null, now };
    const fallbackCollector = createFallbackCollector();
    const doubanSourceResults = [
        ...(await buildDoubanSourceResults(spec, fallbackCollector, datePolicy)),
        ...buildDoubanOverrideResults(spec)
    ];
    const doubanSourceItems = filterItemsByDatePolicy(
        spec.kind,
        sortByDateDesc(doubanSourceResults.flatMap((sourceResult) => sourceResult.items)),
        datePolicy
    );
    const doubanItems = dedupeBySignature(spec.kind, doubanSourceItems);
    const doubanLookup = createDoubanLookup(spec.kind, doubanItems);

    const tmdbItems = TMDB_API_KEY && spec.tmdb ? await buildTmdbItems(spec, doubanLookup) : [];
    const mergedCandidateItems = filterItemsByDatePolicy(
        spec.kind,
        sortByDateDesc([...tmdbItems, ...doubanItems]),
        datePolicy
    );
    const mergedItems = dedupeBySignature(spec.kind, mergedCandidateItems);

    // 二次去重兜底：按日期分桶合并未通过 ID 匹配的同名同日作品
    const finallyDedupedItems = dedupeByNameAndYear(spec.kind, mergedItems);
    const tmdbEnrichedItems =
        TMDB_API_KEY && spec.tmdb
            ? await enrichItemsWithTmdbFallback(spec, finallyDedupedItems)
            : finallyDedupedItems;
    const boxOfficeRows = boxOfficePayload?.metadata?.status === 'ok' ? boxOfficePayload.movies : [];
    const boxOfficeMergedItems =
        spec.id === 'movie_cn' && boxOfficeRows.length > 0
            ? mergeBoxOfficeIntoMovies(tmdbEnrichedItems, boxOfficeRows)
            : tmdbEnrichedItems;
    const payloadKey = spec.kind === 'movie' ? 'movies' : 'shows';
    const existingItems = Array.isArray(existingCompletePayload?.[payloadKey])
        ? existingCompletePayload[payloadKey]
        : [];

    const backfilledItems = filterItemsByDatePolicy(
        spec.kind,
        dedupeCatalogByStableId(
            spec.kind,
            backfillFromExistingItems(spec.kind, boxOfficeMergedItems, existingItems, datePolicy)
        ),
        datePolicy
    );

    const preTrailerLatestItems = selectLatestItems(spec, backfilledItems, now);
    const trailerResult = await applyCatalogTrailers({
        spec,
        completeItems: backfilledItems,
        latestItems: preTrailerLatestItems,
        existingItems,
        rootDir: ROOT_DIR,
        config: BILIBILI_TRAILER_CONFIG
    });

    const finalItems = filterItemsByDatePolicy(
        spec.kind,
        dedupeCatalogByStableId(spec.kind, trailerResult.completeItems).filter((item) =>
            spec.includeCatalogItem ? spec.includeCatalogItem(item) : true
        ),
        datePolicy
    );
    const latestItems = selectLatestItems(spec, finalItems, now);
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

async function buildDoubanSourceResults(spec, fallbackCollector, datePolicy) {
    const sourceResults = [];

    for (const source of spec.doubanSources || []) {
        let rawCollectionItems = [];
        let fetchError = null;
        try {
            rawCollectionItems = await fetchAllCollectionItems(source.slug, source.totalLimit);
        } catch (error) {
            fetchError = error;
            console.warn(`Douban collection fallback for ${spec.id}/${source.slug}: ${error.message}`);
        }

        const collectionItems = rawCollectionItems.filter((item) =>
            source.includeItem ? source.includeItem(item) : true
        );

        const normalizedItems = await mapWithConcurrency(collectionItems, 6, async (item) => {
            const detail = await fetchDoubanSubjectDetail(spec.kind, item.id).catch((error) => {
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

            const localPosterPath = await materializePoster(spec.id, normalizedItem.id, normalizedItem.poster_path);
            if (localPosterPath) {
                normalizedItem.poster_path = localPosterPath;
                if (spec.kind === 'tv' && normalizedItem.seasons?.[0]) {
                    normalizedItem.seasons[0].poster_path = localPosterPath;
                }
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
        sampleIds: []
    };

    return {
        record(itemId, error) {
            const message = error instanceof Error ? error.message : String(error);
            const status = Number.isInteger(Number(error?.status)) ? String(error.status) : 'unknown';

            stats.total += 1;
            stats.byStatus.set(status, (stats.byStatus.get(status) || 0) + 1);

            if (stats.sampleIds.length < 10) {
                stats.sampleIds.push(String(itemId));
            }

            if (status !== '400' && status !== '403' && status !== '404') {
                console.warn(`Fallback to collection item ${itemId}: ${message}`);
            }
        },
        summary() {
            return {
                total: stats.total,
                byStatus: [...stats.byStatus.entries()].sort(([left], [right]) => left.localeCompare(right)),
                sampleIds: [...stats.sampleIds]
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
        const needsTmdbLink = !item.tmdb_id;
        const needsOverview = !String(item.overview || '').trim();
        if (!needsTmdbLink && !needsOverview) return item;

        // 已有 tmdb_id 时直接按 ID 拉详情，跳过多余搜索请求。
        if (item.tmdb_id) {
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

        if (detail) return detail;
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
    const tmdbId = item.tmdb_id || detail.id || null;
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

async function fetchAllCollectionItems(slug, totalLimit = null) {
    const key = `${slug}::${totalLimit ?? 'all'}`;
    if (collectionPromiseCache.has(key)) {
        return collectionPromiseCache.get(key);
    }

    const promise = (async () => {
        const items = [];
        let start = 0;
        let total = Infinity;

        while (start < total) {
            const data = await fetchJson(
                `https://m.douban.com/rexxar/api/v2/subject_collection/${slug}/items?start=${start}&count=50`
            );
            const pageItems = data.subject_collection_items || [];
            total = data.total || pageItems.length;

            if (pageItems.length === 0) break;
            items.push(...pageItems);
            start += pageItems.length;
            if (totalLimit && start >= totalLimit) break;
        }

        return totalLimit ? items.slice(0, totalLimit) : items;
    })().catch((error) => {
        collectionPromiseCache.delete(key);
        throw error;
    });

    collectionPromiseCache.set(key, promise);
    return promise;
}

async function fetchDoubanSubjectDetail(kind, subjectId) {
    const endpoint = kind === 'tv' ? 'tv' : 'movie';
    return doubanSubjectCache.fetchDetail({ kind, subjectId, endpoint, fetchJson });
}

async function materializePoster(categoryId, subjectId, remoteUrl) {
    if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) {
        return remoteUrl;
    }

    if (!isAllowedPosterUrl(remoteUrl)) {
        console.warn(`Poster download skipped (disallowed host) for ${subjectId}`);
        return null;
    }

    const relativePath = `posters/douban/${categoryId}/${subjectId}.jpg`;
    const existingPath = path.resolve(ROOT_DIR, relativePath);
    const targetPath = path.resolve(OUTPUT_ROOT, relativePath);

    for (const candidatePath of [targetPath, existingPath]) {
        if (await isValidExistingPoster(candidatePath)) {
            return relativePath;
        }
    }

    if (SKIP_POSTER_DOWNLOADS) {
        return remoteUrl;
    }

    const posterBuffer = await fetchBinary(remoteUrl).catch((error) => {
        console.warn(`Poster download skipped for ${subjectId}: ${error.message}`);
        return null;
    });

    if (!posterBuffer || !isValidPosterBuffer(posterBuffer)) {
        if (posterBuffer) {
            console.warn(`Poster download skipped (invalid image bytes) for ${subjectId} (${posterBuffer.length} bytes)`);
        }
        return remoteUrl;
    }

    await writeBinaryAtomic(targetPath, posterBuffer);
    return relativePath;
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

        while (true) {
            // 统一交由 http-client 的单层重试，避免 3×3 双层重试放大风控。
            const html = await fetchHtmlImpl(buildDoubanPeopleUrl(userId, slug, start), {
                maxAttempts: 3
            });

            if (isSuspiciousDoubanPeopleHtml(html)) {
                throw new Error(`Suspicious or blocked Douban people page for ${slug} (start=${start})`);
            }

            const page = parseDoubanPeoplePage(html, normalizedStatus);
            const hasExplicitEmptyMarker = /0部|没有标记|暂无/.test(html);
            if (page.items.length === 0 && !hasExplicitEmptyMarker && start === 0) {
                throw new Error(`Unrecognized empty Douban people page for ${slug}`);
            }

            page.items.forEach((item) => {
                statuses[item.subjectId] = {
                    status: item.status,
                    updatedAt: item.updatedAt
                };
            });

            if (!page.hasNextPage) break;
            if (page.items.length === 0) {
                throw new Error(`Pagination stalled on Douban people page for ${slug} (start=${start})`);
            }

            start += page.items.length;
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

export function parseDoubanPeoplePage(html, normalizedStatus) {
    const itemPattern = /<div class="item comment-item"[\s\S]*?<\/div>\s*<\/div>/g;
    const hrefPattern = /href="https?:\/\/movie\.douban\.com\/subject\/(\d+)\/"/;
    const datePattern = /<span class="date">([^<]+)<\/span>/;
    const items = [];

    const matches = String(html || '').match(itemPattern) || [];
    matches.forEach((block) => {
        const hrefMatch = block.match(hrefPattern);
        if (!hrefMatch) return;

        const dateMatch = block.match(datePattern);
        items.push({
            subjectId: hrefMatch[1],
            status: normalizedStatus,
            updatedAt: dateMatch ? dateMatch[1].trim() : new Date().toISOString()
        });
    });

    return {
        items,
        hasNextPage: /<span class="next">[\s\S]*?<a href=/.test(html) || /<a[^>]+>后页/.test(html)
    };
}

async function fetchTmdbDetail(detailPath, itemId) {
    const key = `${detailPath}::${itemId}`;
    if (tmdbDetailPromiseCache.has(key)) {
        return tmdbDetailPromiseCache.get(key);
    }

    const promise = fetchTmdbJson(`${detailPath}/${itemId}`, {
        language: 'zh-CN',
        append_to_response: 'external_ids'
    }).catch((error) => {
        tmdbDetailPromiseCache.delete(key);
        throw error;
    });

    tmdbDetailPromiseCache.set(key, promise);
    return promise;
}

function inferTvProductionState(episodesInfo) {
    const text = String(episodesInfo || '');
    if (/集全|完结/.test(text)) return false;
    if (/更新/.test(text)) return true;
    // 连载状态未知时不再强行合成 false，避免后续 tv_status_sync 误判完结永久跳过。
    return null;
}

export function normalizeDoubanTvEntry(item, detail, datePolicy = {}) {
    const airDate = extractSubjectDate(detail?.pubdate, item.year, null, datePolicy);
    if (!airDate || !isAcceptedCatalogDate(airDate, datePolicy)) {
        return null;
    }

    const posterUrl =
        detail?.cover?.image?.large?.url ||
        detail?.cover?.image?.normal?.url ||
        detail?.pic?.large ||
        item?.pic?.large ||
        item?.pic?.normal ||
        null;
    const ratingValue = getRatingValue(detail?.rating?.value ?? item?.rating?.value);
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

    return {
        id: normalizeNumericId(item.id),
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
        rating_count: getRatingCount(detail?.rating?.count ?? item?.rating?.count),
        rating_star_count: getRatingCount(detail?.rating?.star_count ?? item?.rating?.star_count),
        seasons: [
            {
                name: '',
                season_number: 1,
                id: normalizeNumericId(item.id),
                air_date: airDate,
                episode_count: totalEpisodes,
                vote_average: ratingValue ? Number(ratingValue) : 0,
                poster_path: posterUrl,
                douban_rating: ratingValue,
                douban_link_google: buildDoubanSubjectUrl(item.id),
                overview: detail?.intro || item.comment || '',
                douban_link_verified: true
            }
        ]
    };
}

export function normalizeDoubanMovieEntry(item, detail, datePolicy = {}) {
    const releaseDate = extractSubjectDate(detail?.pubdate, item.year, item.release_date, datePolicy);
    if (!releaseDate || !isAcceptedCatalogDate(releaseDate, datePolicy)) {
        return null;
    }

    const posterUrl =
        detail?.cover?.image?.large?.url ||
        detail?.cover?.image?.normal?.url ||
        detail?.pic?.large ||
        item?.cover?.url ||
        null;
    const ratingValue = getRatingValue(detail?.rating?.value ?? item?.rating?.value);
    const directors = extractPersonObjects(detail?.directors?.length ? detail.directors : item?.directors);
    const actors = extractPersonObjects(detail?.actors?.length ? detail.actors : item?.actors);
    const countries = extractStringList(detail?.countries);
    const languages = extractStringList(detail?.languages);
    const aka = extractStringList(detail?.aka);
    const overview = detail?.intro || item?.description || '';

    return {
        id: normalizeNumericId(item.id),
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
        douban_link_google: buildDoubanSubjectUrl(item.id),
        douban_link_verified: true,
        overview,
        durations: extractStringList(detail?.durations),
        release_windows: buildMovieReleaseWindows(releaseDate),
        rating_count: getRatingCount(detail?.rating?.count ?? item?.rating?.count),
        rating_star_count: getRatingCount(detail?.rating?.star_count ?? item?.rating?.star_count),
        type: 'movie'
    };
}

function normalizeTmdbTvEntry(detail, doubanMatch) {
    if (!detail.first_air_date) return null;

    const doubanRating = getDoubanField(doubanMatch, 'rating');
    const doubanLink = getDoubanField(doubanMatch, 'link');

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
        directors: getDoubanField(doubanMatch, 'directors') || [],
        actors: getDoubanField(doubanMatch, 'actors') || [],
        countries: getDoubanField(doubanMatch, 'countries') || [],
        languages: getDoubanField(doubanMatch, 'languages') || [],
        aka: getDoubanField(doubanMatch, 'aka') || [],
        homepage: detail.homepage || null,
        popularity: detail.popularity || null,
        number_of_seasons: detail.number_of_seasons || 1,
        number_of_episodes: detail.number_of_episodes || null,
        first_air_date: detail.first_air_date,
        last_air_date: detail.last_air_date || detail.first_air_date,
        in_production: Boolean(detail.in_production),
        status: detail.status || '',
        episodes_info: getDoubanField(doubanMatch, 'episodes_info') || detail.status || null,
        adult: Boolean(detail.adult),
        poster_path: detail.poster_path || getDoubanField(doubanMatch, 'poster') || null,
        backdrop_path: detail.backdrop_path || null,
        overview: detail.overview || getDoubanField(doubanMatch, 'overview') || '',
        rating_count: getDoubanField(doubanMatch, 'rating_count'),
        rating_star_count: getDoubanField(doubanMatch, 'rating_star_count'),
        seasons: [
            {
                name: '',
                season_number: 1,
                id: detail.id,
                air_date: detail.first_air_date,
                episode_count: detail.number_of_episodes || null,
                vote_average: detail.vote_average || 0,
                poster_path: detail.poster_path || getDoubanField(doubanMatch, 'poster') || null,
                douban_rating: doubanRating,
                douban_link_google: doubanLink,
                overview: detail.overview || getDoubanField(doubanMatch, 'overview') || '',
                douban_link_verified: Boolean(doubanLink)
            }
        ]
    };
}

function normalizeTmdbMovieEntry(detail, doubanMatch) {
    if (!detail.release_date) return null;

    const doubanRating = getDoubanField(doubanMatch, 'rating');
    const doubanLink = getDoubanField(doubanMatch, 'link');

    return {
        id: detail.id,
        tmdb_id: detail.id,
        title: detail.title,
        original_title: detail.original_title || detail.title,
        release_date: detail.release_date,
        genres: Array.isArray(detail.genres) ? detail.genres : [],
        directors: getDoubanField(doubanMatch, 'directors') || [],
        actors: getDoubanField(doubanMatch, 'actors') || [],
        countries: getDoubanField(doubanMatch, 'countries') || [],
        languages: getDoubanField(doubanMatch, 'languages') || [],
        aka: getDoubanField(doubanMatch, 'aka') || [],
        imdb_id: detail.external_ids?.imdb_id || null,
        poster_path: detail.poster_path || getDoubanField(doubanMatch, 'poster') || null,
        douban_rating: doubanRating,
        douban_link_google: doubanLink,
        douban_link_verified: Boolean(doubanLink),
        overview: detail.overview || getDoubanField(doubanMatch, 'overview') || '',
        durations: getDoubanField(doubanMatch, 'durations') || [],
        release_windows: buildMovieReleaseWindows(detail.release_date),
        rating_count: getDoubanField(doubanMatch, 'rating_count'),
        rating_star_count: getDoubanField(doubanMatch, 'rating_star_count'),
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

function getDoubanField(match, field) {
    if (!match) return null;

    if (field === 'rating') return getDoubanRating('tv', match) || null;
    if (field === 'link') return getDoubanLink('tv', match) || null;
    if (field === 'poster') return getPosterPath('tv', match) || null;
    if (field === 'overview') return match.seasons?.[0]?.overview || match.overview || '';
    if (field === 'title') return match.name || match.title || null;
    if (field === 'original_name') return match.original_name || match.original_title || match.name || match.title || null;
    if (field === 'genres') return match.genres || [];
    if (field === 'networks') return match.networks || [];
    if (field === 'directors') return match.directors || [];
    if (field === 'actors') return match.actors || [];
    if (field === 'countries') return match.countries || [];
    if (field === 'languages') return match.languages || [];
    if (field === 'aka') return match.aka || [];
    if (field === 'durations') return match.durations || [];
    if (field === 'episodes_info') return match.episodes_info || match.status || null;
    if (field === 'rating_count') return getRatingCount(match.rating_count);
    if (field === 'rating_star_count') return getRatingCount(match.rating_star_count);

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

export function extractSubjectDate(pubdateList, year, fallbackMonthDay, datePolicy = {}) {
    if (Array.isArray(pubdateList)) {
        for (const pubdate of pubdateList) {
            const match = String(pubdate).match(/\d{4}-\d{2}-\d{2}/);
            if (match && isValidIsoDate(match[0])) {
                return match[0];
            }
        }
    }

    if (fallbackMonthDay && /^\d{2}\.\d{2}$/.test(fallbackMonthDay) && /^\d{4}$/.test(String(year || ''))) {
        const candidate = `${year}-${fallbackMonthDay.replace('.', '-')}`;
        if (isValidIsoDate(candidate)) {
            return candidate;
        }
    }

    if (/^\d{4}$/.test(String(year || ''))) {
        // 豆瓣仅给远期纯年份时（如 2029/2030）不再补出占位 YYYY-01-01 日期。
        if (isPlaceholderFutureYear(year, datePolicy)) {
            return null;
        }
        return `${year}-01-01`;
    }

    return null;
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

function normalizeNumericId(value) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : value;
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

    const seenIds = new Set(nearTermItems.map((item) => createItemSignature(spec.kind, item)));
    const remainder = items.filter((item) => !seenIds.has(createItemSignature(spec.kind, item)));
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
    const seen = new Set();
    return items.filter((item) => {
        const signature = createItemSignature(kind, item);
        if (seen.has(signature)) return false;
        seen.add(signature);
        return true;
    });
}

function createItemSignature(kind, item) {
    const title = kind === 'tv' ? item.name : item.title;
    const originalTitle = kind === 'tv' ? item.original_name : item.original_title;
    const date = getItemDate(kind, item);
    const doubanLink = getDoubanLink(kind, item);
    const imdbId = item.imdb_id || '';

    if (doubanLink) {
        const subjectId = extractDoubanSubjectId(doubanLink);
        if (subjectId) return `douban::${subjectId}`;
        return `douban::${normalizeMatchTitle(doubanLink)}::${String(date).slice(0, 10)}`;
    }

    if (item.tmdb_id) return `tmdb::${item.tmdb_id}`;
    if (imdbId) return `imdb::${imdbId}`;

    if (kind === 'movie') {
        return `${normalizeMatchTitle(originalTitle || title)}::${String(date).slice(0, 7)}`;
    }

    return `${normalizeMatchTitle(originalTitle || title)}`;
}

function extractDoubanSubjectId(link) {
    if (!link) return null;
    const match = String(link).match(/subject\/(\d+)/);
    return match ? match[1] : null;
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
        const duplicateEntry = bucket.find((entry) => isLikelySameEntry(kind, entry.item, item));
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
    const doubanLink = getDoubanLink(kind, item);
    const hasPoster = Boolean(getPosterPath(kind, item));
    const hasOverview = Boolean(String(item.overview || item.seasons?.[0]?.overview || '').trim());
    const aliasCount = Array.isArray(item.aka) ? item.aka.length : 0;

    return (doubanLink ? 100 : 0) + (hasPoster ? 20 : 0) + (hasOverview ? 10 : 0) + aliasCount;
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

export function backfillFromExistingItems(kind, items, existingItems, datePolicy = {}) {
    // 先按日期策略过滤旧记录，防止历史占位远期日期回填或滞留 preservedItems。
    const eligibleExistingItems = filterItemsByDatePolicy(kind, existingItems, datePolicy);
    if (eligibleExistingItems.length === 0) {
        return items;
    }

    const existingMap = new Map();
    const signatureMap = new Map();

    eligibleExistingItems.forEach((oldItem) => {
        const signature = createItemSignature(kind, oldItem);
        if (signature) signatureMap.set(signature, oldItem);

        const oldDoubanLink = getDoubanLink(kind, oldItem);
        const doubanId = oldDoubanLink ? extractDoubanSubjectId(oldDoubanLink) : (kind === 'movie' ? oldItem.id : null);
        if (doubanId) existingMap.set(`douban::${doubanId}`, oldItem);
        if (oldItem.tmdb_id) existingMap.set(`tmdb::${oldItem.tmdb_id}`, oldItem);
        if (oldItem.imdb_id) existingMap.set(`imdb::${oldItem.imdb_id}`, oldItem);
    });

    const backfilled = items.map((newItem) => {
        let oldItem = null;
        const signature = createItemSignature(kind, newItem);
        if (signature && signatureMap.has(signature)) oldItem = signatureMap.get(signature);
        if (!oldItem && newItem.tmdb_id && existingMap.has(`tmdb::${newItem.tmdb_id}`)) {
            oldItem = existingMap.get(`tmdb::${newItem.tmdb_id}`);
        }
        const newDoubanLink = getDoubanLink(kind, newItem);
        const newDoubanId = newDoubanLink ? extractDoubanSubjectId(newDoubanLink) : (kind === 'movie' ? newItem.id : null);
        if (!oldItem && newDoubanId && existingMap.has(`douban::${newDoubanId}`)) {
            oldItem = existingMap.get(`douban::${newDoubanId}`);
        }
        if (!oldItem && newItem.imdb_id && existingMap.has(`imdb::${newItem.imdb_id}`)) {
            oldItem = existingMap.get(`imdb::${newItem.imdb_id}`);
        }
        if (!oldItem) return newItem;

        const merged = { ...newItem };
        if (oldItem.id != null) merged.id = oldItem.id;

        if (kind === 'movie') {
            if (!merged.douban_link_google && oldItem.douban_link_google) merged.douban_link_google = oldItem.douban_link_google;
            if (!merged.douban_link_verified && oldItem.douban_link_verified) merged.douban_link_verified = oldItem.douban_link_verified;
            if ((merged.douban_rating === null || merged.douban_rating === undefined || merged.douban_rating === 0) && oldItem.douban_rating) {
                merged.douban_rating = oldItem.douban_rating;
            }
            if ((merged.rating_count === null || merged.rating_count === undefined || merged.rating_count === 0) && oldItem.rating_count) {
                merged.rating_count = oldItem.rating_count;
            }
            if ((merged.rating_star_count === null || merged.rating_star_count === undefined || merged.rating_star_count === 0) && oldItem.rating_star_count) {
                merged.rating_star_count = oldItem.rating_star_count;
            }
        }

        if (oldItem.poster_path && oldItem.poster_path.startsWith('posters/') && (!merged.poster_path || !merged.poster_path.startsWith('posters/'))) {
            merged.poster_path = oldItem.poster_path;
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
            } else {
                merged.seasons = merged.seasons.map((newSeason) => {
                    const oldSeason = oldItem.seasons.find((s) => s.season_number === newSeason.season_number);
                    if (!oldSeason) return newSeason;
                    const mergedSeason = { ...newSeason };
                    if (!mergedSeason.douban_rating && oldSeason.douban_rating) mergedSeason.douban_rating = oldSeason.douban_rating;
                    if (!mergedSeason.douban_link_google && oldSeason.douban_link_google) mergedSeason.douban_link_google = oldSeason.douban_link_google;
                    if (!mergedSeason.douban_link_verified && oldSeason.douban_link_verified) mergedSeason.douban_link_verified = oldSeason.douban_link_verified;
                    if (oldSeason.poster_path && oldSeason.poster_path.startsWith('posters/') && (!mergedSeason.poster_path || !mergedSeason.poster_path.startsWith('posters/'))) {
                        mergedSeason.poster_path = oldSeason.poster_path;
                    }
                    if ((!mergedSeason.overview || mergedSeason.overview.trim().length === 0) && oldSeason.overview && oldSeason.overview.trim().length > 0) {
                        mergedSeason.overview = oldSeason.overview;
                    }
                    return mergedSeason;
                });
            }
        }

        return merged;
    });

    const backfilledSignatures = new Set(backfilled.map((item) => createItemSignature(kind, item)));
    const preservedItems = [];

    eligibleExistingItems.forEach((oldItem) => {
        const signature = createItemSignature(kind, oldItem);
        if (signature && !backfilledSignatures.has(signature)) {
            preservedItems.push(oldItem);
            backfilledSignatures.add(signature);
        }
    });

    if (preservedItems.length > 0) {
        console.log(`[${kind}] Preserved ${preservedItems.length} valid historical items from existing payload.`);
        return sortByDateDesc([...backfilled, ...preservedItems]);
    }

    return backfilled;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}
