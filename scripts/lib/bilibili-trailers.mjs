import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { extractVerifiedDoubanSubjectId, hasSeasonConflict } from './catalog-dedupe.mjs';

export const DEFAULT_BILIBILI_TRAILER_UP_MID = '8465957';
export const DEFAULT_BILIBILI_TRAILER_CACHE_PATH = '.cache/bilibili/up-8465957-videos.json';
export const DEFAULT_BILIBILI_TRAILER_OVERRIDES_PATH = 'scripts/data/movie_cn_trailer_overrides.json';
export const DEFAULT_BILIBILI_TRAILER_BOOTSTRAP_PAGE_LIMIT = 8;
export const DEFAULT_BILIBILI_TRAILER_INCREMENTAL_PAGE_LIMIT = 4;
export const DEFAULT_BILIBILI_TRAILER_REQUEST_DELAY_MS = 1200;
export const DEFAULT_BILIBILI_TRAILER_REQUEST_JITTER_MS = 400;
export const DEFAULT_BILIBILI_TRAILER_MAX_RETRIES = 3;
export const DEFAULT_BILIBILI_TRAILER_RETRY_BASE_DELAY_MS = 3000;
export const DEFAULT_BILIBILI_TRAILER_SEARCH_SUFFIX = '乌鸦预告片';
export const DEFAULT_BILIBILI_TRAILER_REQUEST_TIMEOUT_MS = 15000;
export const DEFAULT_BILIBILI_TV_TRAILER_UP_MID = '229864363';
export const DEFAULT_BILIBILI_TV_TRAILER_CACHE_PATH = '.cache/bilibili/up-229864363-videos.json';
export const DEFAULT_BILIBILI_TV_TRAILER_OVERRIDES_PATH = 'scripts/data/tv_cn_trailer_overrides.json';
export const DEFAULT_BILIBILI_TV_TRAILER_SEARCH_SUFFIX = '罐头预告片';

const BILIBILI_API_HEADERS = {
    Accept: 'application/json, text/plain, */*',
    Origin: 'https://www.bilibili.com',
    'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
};

const BILIBILI_SEARCH_PAGE_HEADERS = {
    Accept: 'application/json, text/plain, */*',
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
};

const TRAILER_DESCRIPTOR_PATTERNS = [
    /官方/g,
    /电影/g,
    /院线/g,
    /全新/g,
    /独家/g,
    /震撼/g,
    /热映/g,
    /同步/g,
    /口碑/g,
    /特别视频/g,
    /特别预告/g,
    /特别呈现/g,
    /特别篇/g,
    /发布/g,
    /曝光/g,
    /揭晓/g,
    /抢先/g,
    /独播/g,
    /独家首发/g,
    /首曝/g,
    /首支/g,
    /定档/g,
    /先导/g,
    /终极/g,
    /正式/g,
    /全阵容/g,
    /片段/g,
    /花絮/g,
    /特辑/g,
    /幕后/g,
    /制作特辑/g,
    /口碑特辑/g,
    /预售/g,
    /献映/g,
    /上映/g,
    /见面会/g,
    /路演/g,
    /主题曲/g,
    /mv/gi,
    /ost/gi,
    /预告片/g,
    /预告/g,
    /中字/g,
    /中文/g,
    /国配/g,
    /国语/g,
    /粤语/g,
    /4k/gi,
    /imax/gi,
    /hdr/gi
];

export async function loadBilibiliTrailerDataset({
    rootDir,
    cacheRootDir = null,
    writeCache = true,
    mid = DEFAULT_BILIBILI_TRAILER_UP_MID,
    fetchImpl = fetch,
    cacheRelativePath = DEFAULT_BILIBILI_TRAILER_CACHE_PATH,
    overridesRelativePath = DEFAULT_BILIBILI_TRAILER_OVERRIDES_PATH,
    bootstrapPageLimit = DEFAULT_BILIBILI_TRAILER_BOOTSTRAP_PAGE_LIMIT,
    incrementalPageLimit = DEFAULT_BILIBILI_TRAILER_INCREMENTAL_PAGE_LIMIT,
    forceBootstrap = false,
    requestDelayMs = DEFAULT_BILIBILI_TRAILER_REQUEST_DELAY_MS,
    requestJitterMs = DEFAULT_BILIBILI_TRAILER_REQUEST_JITTER_MS,
    maxRetries = DEFAULT_BILIBILI_TRAILER_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_BILIBILI_TRAILER_RETRY_BASE_DELAY_MS,
    requestTimeoutMs = DEFAULT_BILIBILI_TRAILER_REQUEST_TIMEOUT_MS
} = {}) {
    if (!rootDir) {
        throw new Error('loadBilibiliTrailerDataset requires a rootDir.');
    }

    const resolvedRootDir = path.resolve(rootDir);
    const resolvedCacheRoot = path.resolve(cacheRootDir || resolvedRootDir);
    const cacheWritePath = path.resolve(resolvedCacheRoot, cacheRelativePath);
    const fallbackCachePath = path.resolve(resolvedRootDir, cacheRelativePath);
    const overridesPath = path.resolve(resolvedRootDir, overridesRelativePath);
    const overridesPayload = await readJsonFile(overridesPath, { mid, overrides: [] });
    let cachedPayload = await readJsonFile(cacheWritePath, null);
    if (!cachedPayload && cacheWritePath !== fallbackCachePath) {
        cachedPayload = await readJsonFile(fallbackCachePath, null);
    }
    const cachedRows = Array.isArray(cachedPayload?.rows)
        ? normalizeBilibiliTrailerRows(cachedPayload.rows, cachedPayload.metadata?.mid || mid)
        : [];

    try {
        const fetchResult = await fetchBilibiliTrailerRows({
            mid,
            fetchImpl,
            existingRows: cachedRows,
            bootstrapPageLimit,
            incrementalPageLimit,
            forceBootstrap,
            requestDelayMs,
            requestJitterMs,
            maxRetries,
            retryBaseDelayMs,
            requestTimeoutMs
        });
        const rows = fetchResult.rows;
        const payload = {
            metadata: {
                last_updated: new Date().toISOString(),
                mid: String(mid),
                source: 'bilibili',
                total_items: rows.length,
                status: 'remote',
                fetched_pages: fetchResult.fetchedPages,
                mode: fetchResult.mode
            },
            rows
        };

        if (writeCache) {
            await writeJsonAtomic(cacheWritePath, payload);
        }

        return {
            rows,
            overrides: normalizeTrailerOverrides(overridesPayload?.overrides),
            metadata: payload.metadata
        };
    } catch (error) {
        if (cachedRows.length > 0) {
            return {
                rows: cachedRows,
                overrides: normalizeTrailerOverrides(overridesPayload?.overrides),
                metadata: {
                    last_updated: cachedPayload.metadata?.last_updated || new Date().toISOString(),
                    mid: String(cachedPayload.metadata?.mid || mid),
                    source: 'bilibili',
                    total_items: cachedRows.length,
                    status: 'cache',
                    message: error instanceof Error ? error.message : String(error),
                    fetched_pages: cachedPayload.metadata?.fetched_pages || 0,
                    mode: cachedPayload.metadata?.mode || 'cache'
                }
            };
        }

        return {
            rows: [],
            overrides: normalizeTrailerOverrides(overridesPayload?.overrides),
            metadata: {
                last_updated: new Date().toISOString(),
                mid: String(mid),
                source: 'bilibili',
                total_items: 0,
                status: 'failed',
                message: error instanceof Error ? error.message : String(error)
            }
        };
    }
}

export async function fetchBilibiliTrailerRows({
    mid = DEFAULT_BILIBILI_TRAILER_UP_MID,
    fetchImpl = fetch,
    existingRows = [],
    bootstrapPageLimit = DEFAULT_BILIBILI_TRAILER_BOOTSTRAP_PAGE_LIMIT,
    incrementalPageLimit = DEFAULT_BILIBILI_TRAILER_INCREMENTAL_PAGE_LIMIT,
    forceBootstrap = false,
    requestDelayMs = DEFAULT_BILIBILI_TRAILER_REQUEST_DELAY_MS,
    requestJitterMs = DEFAULT_BILIBILI_TRAILER_REQUEST_JITTER_MS,
    maxRetries = DEFAULT_BILIBILI_TRAILER_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_BILIBILI_TRAILER_RETRY_BASE_DELAY_MS,
    requestTimeoutMs = DEFAULT_BILIBILI_TRAILER_REQUEST_TIMEOUT_MS
} = {}) {
    const rows = [];
    let page = 1;
    let totalCount = null;
    let fetchedPages = 0;
    const normalizedExistingRows = normalizeBilibiliTrailerRows(existingRows, mid);
    const cachedKeys = new Set(normalizedExistingRows.map((row) => row.bvid || row.url).filter(Boolean));
    const hasExistingCache = normalizedExistingRows.length > 0 && !forceBootstrap;
    const pageLimit = hasExistingCache ? incrementalPageLimit : bootstrapPageLimit;
    let reachedKnownRow = false;

    while (page <= pageLimit) {
        if (fetchedPages > 0) {
            await sleep(resolveWaitDuration(requestDelayMs, requestJitterMs));
        }

        const payload = await fetchBilibiliVideoPage({
            mid,
            page,
            fetchImpl,
            maxRetries,
            retryBaseDelayMs,
            requestTimeoutMs
        });
        const list = payload.data.list.vlist;
        const rawPageCount = payload?.data?.page?.count;
        const pageCount = rawPageCount !== undefined && rawPageCount !== null ? Number(rawPageCount) : Number.NaN;
        fetchedPages += 1;
        if (Number.isFinite(pageCount)) {
            totalCount = pageCount;
        }

        if (page === 1 && list.length === 0 && normalizedExistingRows.length > 0 && totalCount !== 0) {
            throw createBilibiliFetchError('Bilibili trailer response returned an unexpected empty list.');
        }

        rows.push(...list);
        if (hasExistingCache && list.some((row) => cachedKeys.has(String(row?.bvid || row?.bv_id || '').trim()))) {
            reachedKnownRow = true;
        }

        if (list.length === 0) {
            break;
        }

        if (totalCount !== null && rows.length >= totalCount) {
            break;
        }

        if (hasExistingCache && reachedKnownRow) {
            break;
        }

        page += 1;
    }

    return {
        rows: dedupeTrailerCollections([
            normalizeBilibiliTrailerRows(rows, mid),
            normalizedExistingRows
        ]),
        fetchedPages,
        mode: hasExistingCache ? 'incremental' : 'bootstrap'
    };
}

export async function searchBilibiliTrailerRowsForMovies({
    movies = [],
    mid = DEFAULT_BILIBILI_TRAILER_UP_MID,
    fetchImpl = fetch,
    requestDelayMs = DEFAULT_BILIBILI_TRAILER_REQUEST_DELAY_MS,
    requestJitterMs = DEFAULT_BILIBILI_TRAILER_REQUEST_JITTER_MS,
    maxRetries = DEFAULT_BILIBILI_TRAILER_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_BILIBILI_TRAILER_RETRY_BASE_DELAY_MS,
    searchSuffix = DEFAULT_BILIBILI_TRAILER_SEARCH_SUFFIX,
    requestTimeoutMs = DEFAULT_BILIBILI_TRAILER_REQUEST_TIMEOUT_MS
} = {}) {
    return searchBilibiliTrailerRowsForCatalogItems({
        items: movies,
        mid,
        fetchImpl,
        requestDelayMs,
        requestJitterMs,
        maxRetries,
        retryBaseDelayMs,
        searchSuffix,
        requestTimeoutMs
    });
}

async function searchCatalogItemsWithStatus({
    items = [],
    mid = DEFAULT_BILIBILI_TRAILER_UP_MID,
    fetchImpl = fetch,
    requestDelayMs = DEFAULT_BILIBILI_TRAILER_REQUEST_DELAY_MS,
    requestJitterMs = DEFAULT_BILIBILI_TRAILER_REQUEST_JITTER_MS,
    maxRetries = DEFAULT_BILIBILI_TRAILER_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_BILIBILI_TRAILER_RETRY_BASE_DELAY_MS,
    searchSuffix = DEFAULT_BILIBILI_TRAILER_SEARCH_SUFFIX,
    requestTimeoutMs = DEFAULT_BILIBILI_TRAILER_REQUEST_TIMEOUT_MS
} = {}) {
    const normalizedMovies = Array.isArray(items) ? items : [];
    const rows = [];
    const completedCleanIds = new Set();

    for (let index = 0; index < normalizedMovies.length; index += 1) {
        const movie = normalizedMovies[index];
        const itemId = String(movie?.id ?? '');
        const searchQueries = buildTrailerSearchQueries(movie, searchSuffix);
        let matchedRows = [];
        let hadError = false;

        for (let queryIndex = 0; queryIndex < searchQueries.length; queryIndex += 1) {
            const query = searchQueries[queryIndex];
            if (index > 0 || queryIndex > 0) {
                await sleep(resolveWaitDuration(requestDelayMs, requestJitterMs));
            }

            let searchResults = [];
            try {
                searchResults = await fetchBilibiliSearchPageResults({
                    keyword: query,
                    fetchImpl,
                    maxRetries,
                    retryBaseDelayMs,
                    requestTimeoutMs
                });
            } catch {
                hadError = true;
                continue;
            }
            matchedRows = searchResults
                .filter((result) => String(result?.mid || '') === String(mid) || String(result?.author || '').trim() === searchSuffix)
                .map((result) => normalizeSingleTrailerRow(result, mid))
                .filter(Boolean)
                .filter((row) => scoreTrailerMovieMatch(row, movie) > 0)
                .map((row) => ({ ...row, _matchedItemId: itemId }));

            if (matchedRows.length > 0) {
                break;
            }
        }

        if (itemId && (!hadError || matchedRows.length > 0)) {
            completedCleanIds.add(itemId);
        }
        rows.push(...matchedRows);
    }

    return {
        rows: dedupeTrailerCollections([rows]),
        completedCleanIds
    };
}

export async function searchBilibiliTrailerRowsForCatalogItems(options = {}) {
    const { rows } = await searchCatalogItemsWithStatus(options);
    return rows;
}

// 2026-06-06: 按 catalog items 搜预告片, 加缓存 (TTL 7 天)
// 仅搜 "新进入 latest 列表" 或 "上次搜过但 7 天前的" item, 避免每次全量重搜
const SEARCH_FROM_CATALOG_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function searchTrailerRowsForCatalogWithCache({
    items = [],
    mid = DEFAULT_BILIBILI_TV_TRAILER_UP_MID,
    searchSuffix = DEFAULT_BILIBILI_TV_TRAILER_SEARCH_SUFFIX,
    cacheRelativePath = null,
    rootDir = null,
    cacheRootDir = null,
    writeCache = true,
    fetchImpl = fetch,
    requestDelayMs = DEFAULT_BILIBILI_TRAILER_REQUEST_DELAY_MS,
    requestJitterMs = DEFAULT_BILIBILI_TRAILER_REQUEST_JITTER_MS,
    maxRetries = DEFAULT_BILIBILI_TRAILER_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_BILIBILI_TRAILER_RETRY_BASE_DELAY_MS,
    requestTimeoutMs = DEFAULT_BILIBILI_TRAILER_REQUEST_TIMEOUT_MS
} = {}) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }
    if (!cacheRelativePath || !rootDir) {
        // 缓存路径缺失, 退化到无缓存全量搜
        return searchBilibiliTrailerRowsForCatalogItems({
            items,
            mid,
            fetchImpl,
            searchSuffix,
            requestDelayMs,
            requestJitterMs,
            maxRetries,
            retryBaseDelayMs,
            requestTimeoutMs
        });
    }

    const resolvedRootDir = path.resolve(rootDir);
    const resolvedCacheRoot = path.resolve(cacheRootDir || resolvedRootDir);
    const cachePath = path.resolve(resolvedCacheRoot, cacheRelativePath);
    const fallbackCachePath = path.resolve(resolvedRootDir, cacheRelativePath);
    let cache = await readSearchFromCatalogCache(cachePath);
    if (Object.keys(cache).length === 0 && cachePath !== fallbackCachePath) {
        cache = await readSearchFromCatalogCache(fallbackCachePath);
    }
    const now = Date.now();

    // 按 id 分桶: fresh (用缓存) / stale (需重搜)
    const freshRows = [];
    const staleItems = [];
    for (const item of items) {
        const itemId = String(item?.id ?? '');
        if (!itemId) continue;
        const cached = cache[itemId];
        if (cached && cached.searched_at && (now - Date.parse(cached.searched_at)) < SEARCH_FROM_CATALOG_TTL_MS) {
            freshRows.push(...(Array.isArray(cached.rows) ? cached.rows : []));
        } else {
            staleItems.push(item);
        }
    }

    let newRows = [];
    let completedCleanIds = new Set();
    if (staleItems.length > 0) {
        const searchOutcome = await searchCatalogItemsWithStatus({
            items: staleItems,
            mid,
            fetchImpl,
            searchSuffix,
            requestDelayMs,
            requestJitterMs,
            maxRetries,
            retryBaseDelayMs,
            requestTimeoutMs
        });
        newRows = searchOutcome.rows;
        completedCleanIds = searchOutcome.completedCleanIds;
    }

    // 仅对无异常完成的查询写回 7 天缓存（正常无结果写 rows=[]；网络/风控异常跳过不锁 7 天）。
    if (writeCache && completedCleanIds.size > 0) {
        const newEntries = {};
        for (const item of staleItems) {
            const itemId = String(item?.id ?? '');
            if (!itemId || !completedCleanIds.has(itemId)) continue;
            const itemTitle = String(item?.name || item?.title || item?.original_name || itemId);
            newEntries[itemId] = {
                title: itemTitle,
                searched_at: new Date(now).toISOString(),
                rows: []
            };
        }
        // 按 _matchedItemId 分桶
        for (const row of newRows) {
            const matchedItemId = row?._matchedItemId;
            if (matchedItemId && newEntries[matchedItemId]) {
                // 缓存里不存 _matchedItemId (避免污染 row 结构)
                const { _matchedItemId, ...cleanRow } = row;
                newEntries[matchedItemId].rows.push(cleanRow);
            }
        }
        if (Object.keys(newEntries).length > 0) {
            await writeSearchFromCatalogCache(cachePath, { ...cache, ...newEntries });
        }
    }

    return dedupeTrailerCollections([freshRows, newRows]);
}

async function readSearchFromCatalogCache(cachePath) {
    try {
        const text = await readFile(cachePath, 'utf8');
        const data = JSON.parse(text);
        return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch {
        return {};
    }
}

async function writeSearchFromCatalogCache(cachePath, data) {
    try {
        await writeJsonAtomic(cachePath, data);
    } catch {
        // 缓存写入失败不致命, 下次再写
    }
}

async function writeJsonAtomic(targetPath, payload) {
    const dir = path.dirname(targetPath);
    await mkdir(dir, { recursive: true });
    const tempPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${randomUUID()}`);
    let handle = null;
    try {
        handle = await open(tempPath, 'wx', 0o644);
        await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        await handle.close();
        handle = null;
        await rename(tempPath, targetPath);
    } catch (error) {
        await handle?.close().catch(() => {});
        await rm(tempPath, { force: true }).catch(() => {});
        throw error;
    }
}

function isBilibiliSuccessCode(code) {
    return code === 0 || code === '0';
}

function isRiskControlHtml(responseText) {
    return /<!doctype html|<html\b/i.test(responseText) || /验证码|出错啦|访问被拒绝|风控拦截/i.test(responseText);
}

async function fetchBilibiliVideoPage({
    mid,
    page,
    fetchImpl,
    maxRetries = DEFAULT_BILIBILI_TRAILER_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_BILIBILI_TRAILER_RETRY_BASE_DELAY_MS,
    requestTimeoutMs = DEFAULT_BILIBILI_TRAILER_REQUEST_TIMEOUT_MS
}) {
    let attempt = 0;

    while (true) {
        const { signal, cleanup } = createTimeoutController(requestTimeoutMs);
        try {
            const url = new URL('https://api.bilibili.com/x/space/arc/search');
            url.searchParams.set('mid', String(mid));
            url.searchParams.set('pn', String(page));
            url.searchParams.set('ps', '30');
            url.searchParams.set('order', 'pubdate');
            url.searchParams.set('jsonp', 'jsonp');

            const response = await fetchImpl(url, {
                headers: getBilibiliApiHeaders(mid),
                ...(signal ? { signal } : {})
            });
            const responseText = await response.text();

            if (!response.ok) {
                throw createBilibiliFetchError(`Bilibili trailer request failed (${response.status})`, response.status);
            }

            if (isRiskControlHtml(responseText)) {
                throw createBilibiliFetchError('Bilibili trailer request was blocked by a captcha page.');
            }

            let payload = null;
            try {
                payload = JSON.parse(responseText);
            } catch {
                throw createBilibiliFetchError('Bilibili trailer response is not valid JSON.');
            }

            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                throw createBilibiliFetchError('Bilibili trailer response has an unexpected JSON shape.');
            }

            if (!isBilibiliSuccessCode(payload.code)) {
                throw createBilibiliFetchError(
                    payload.message || `Bilibili trailer request failed with code ${payload.code ?? 'unknown'}.`,
                    payload.code
                );
            }

            if (payload.data?.v_voucher) {
                throw createBilibiliFetchError('Bilibili trailer request was blocked by risk control (v_voucher).', -352);
            }

            if (!Array.isArray(payload.data?.list?.vlist)) {
                throw createBilibiliFetchError('Bilibili trailer response is missing data.list.vlist.');
            }

            return payload;
        } catch (error) {
            attempt += 1;

            if (!shouldRetryBilibiliError(error) || attempt > maxRetries) {
                throw error;
            }

            await sleep(resolveRetryDelay(retryBaseDelayMs, attempt));
        } finally {
            cleanup();
        }
    }
}

function createBilibiliFetchError(message, code = null) {
    const error = new Error(message);
    error.code = code;
    return error;
}

async function fetchBilibiliSearchPageResults({
    keyword,
    page = 1,
    fetchImpl,
    maxRetries = DEFAULT_BILIBILI_TRAILER_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_BILIBILI_TRAILER_RETRY_BASE_DELAY_MS,
    requestTimeoutMs = DEFAULT_BILIBILI_TRAILER_REQUEST_TIMEOUT_MS
}) {
    let attempt = 0;

    while (true) {
        const { signal, cleanup } = createTimeoutController(requestTimeoutMs);
        try {
            const url = new URL('https://api.bilibili.com/x/web-interface/wbi/search/all/v2');
            url.searchParams.set('keyword', String(keyword || '').trim());
            url.searchParams.set('page', String(page));

            const response = await fetchImpl(url, {
                headers: BILIBILI_SEARCH_PAGE_HEADERS,
                ...(signal ? { signal } : {})
            });
            const responseText = await response.text();

            if (!response.ok) {
                throw createBilibiliFetchError(`Bilibili search API request failed (${response.status})`, response.status);
            }

            if (isRiskControlHtml(responseText)) {
                throw createBilibiliFetchError('Bilibili search API request was blocked by a risk-control page.');
            }

            return extractBilibiliSearchResultsFromJson(responseText);
        } catch (error) {
            attempt += 1;

            if (!shouldRetryBilibiliError(error) || attempt > maxRetries) {
                throw error;
            }

            await sleep(resolveRetryDelay(retryBaseDelayMs, attempt));
        } finally {
            cleanup();
        }
    }
}

export function extractBilibiliSearchResultsFromJson(jsonText) {
    const rawText = String(jsonText || '').trim();
    if (!rawText) {
        throw createBilibiliFetchError('Bilibili search API response is empty.');
    }

    let payload = null;
    try {
        payload = JSON.parse(rawText);
    } catch {
        throw createBilibiliFetchError('Bilibili search API response is not valid JSON.');
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw createBilibiliFetchError('Bilibili search API response has an unexpected JSON shape.');
    }

    if (!isBilibiliSuccessCode(payload.code)) {
        throw createBilibiliFetchError(
            payload.message || `Bilibili search API failed with code ${payload.code ?? 'unknown'}.`,
            payload.code
        );
    }

    if (payload.data?.v_voucher) {
        throw createBilibiliFetchError('Bilibili search API was blocked by risk control (v_voucher).', -352);
    }

    if (!Array.isArray(payload.data?.result)) {
        throw createBilibiliFetchError('Bilibili search API response is missing data.result array.');
    }

    const videoGroup = payload.data.result.find((group) => group?.result_type === 'video');
    const results = videoGroup?.data;
    return Array.isArray(results) ? results : [];
}

function shouldRetryBilibiliError(error) {
    const message = String(error?.message || '').toLowerCase();
    const name = String(error?.name || '');
    const code = Number(error?.code);

    if ([412, 429, 500, 502, 503, 504, -352].includes(code)) {
        return true;
    }

    if (name === 'AbortError' || name === 'TimeoutError') {
        return true;
    }

    return (
        message.includes('captcha') ||
        message.includes('频繁') ||
        message.includes('稍后再试') ||
        message.includes('too many requests') ||
        message.includes('request failed (412)') ||
        message.includes('request failed (429)') ||
        message.includes('risk control') ||
        message.includes('risk-control') ||
        message.includes('timed out') ||
        message.includes('timeout')
    );
}

function resolveWaitDuration(requestDelayMs, requestJitterMs) {
    const baseDelay = Math.max(0, Number(requestDelayMs) || 0);
    const jitter = Math.max(0, Number(requestJitterMs) || 0);
    if (jitter === 0) {
        return baseDelay;
    }

    return baseDelay + Math.floor(Math.random() * (jitter + 1));
}

function resolveRetryDelay(retryBaseDelayMs, attempt) {
    const baseDelay = Math.max(0, Number(retryBaseDelayMs) || 0);
    if (baseDelay === 0) {
        return 0;
    }
    return Math.min(baseDelay * (2 ** Math.max(0, attempt - 1)), 30000);
}

function createTimeoutController(timeoutMs) {
    const safeTimeoutMs = Math.max(0, Number(timeoutMs) || 0);
    if (safeTimeoutMs === 0) {
        return { signal: undefined, cleanup: () => {} };
    }
    if (typeof AbortController !== 'undefined') {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            const error = new Error(`Request timed out after ${safeTimeoutMs}ms`);
            error.name = 'TimeoutError';
            controller.abort(error);
        }, safeTimeoutMs);
        timer.unref?.();
        return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
    }
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        return { signal: AbortSignal.timeout(safeTimeoutMs), cleanup: () => {} };
    }
    return { signal: undefined, cleanup: () => {} };
}

function sleep(durationMs) {
    const safeDurationMs = Math.max(0, Number(durationMs) || 0);
    if (safeDurationMs === 0) {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        setTimeout(resolve, safeDurationMs);
    });
}

export function normalizeBilibiliTrailerRows(rows, mid = DEFAULT_BILIBILI_TRAILER_UP_MID) {
    if (!Array.isArray(rows)) {
        return [];
    }

    const dedupedRows = new Map();

    rows.forEach((row) => {
        const normalized = normalizeSingleTrailerRow(row, mid);
        if (!normalized) return;
        const rowKey = normalized.bvid || normalized.url;
        if (!rowKey || dedupedRows.has(rowKey)) return;
        dedupedRows.set(rowKey, normalized);
    });

    return [...dedupedRows.values()];
}

function normalizeSingleTrailerRow(row, mid) {
    if (!row || typeof row !== 'object') return null;

    const bvid = String(row.bvid || row.bv_id || '').trim();
    const title = String(row.title || '').trim();
    if (!bvid || !title) {
        return null;
    }

    const cover = normalizeBilibiliCoverUrl(row.pic || row.cover || '');
    const publishedAt = normalizePublishedAt(row.created || row.pubdate || row.ctime || row.publishedAt);

    return {
        source: 'bilibili',
        title,
        bvid,
        url: buildBilibiliVideoUrl(bvid),
        embedUrl: buildBilibiliEmbedUrl(bvid),
        cover,
        publishedAt,
        upMid: String(row.mid || mid || DEFAULT_BILIBILI_TRAILER_UP_MID)
    };
}

export function buildBilibiliVideoUrl(bvid) {
    return `https://www.bilibili.com/video/${String(bvid || '').trim()}`;
}

export function buildBilibiliEmbedUrl(bvid) {
    const url = new URL('https://player.bilibili.com/player.html');
    url.searchParams.set('bvid', String(bvid || '').trim());
    url.searchParams.set('page', '1');
    url.searchParams.set('qn', '64');
    url.searchParams.set('high_quality', '1');
    return url.toString();
}

function normalizeBilibiliCoverUrl(value) {
    const url = String(value || '').trim();
    if (!url) return '';
    if (url.startsWith('//')) return `https:${url}`;
    return url;
}

function normalizePublishedAt(value) {
    if (!value) return '';
    if (typeof value === 'number' || /^\d+$/.test(String(value))) {
        const timestamp = Number(value);
        const date = new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp);
        return Number.isNaN(date.getTime()) ? '' : date.toISOString();
    }

    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

export function normalizeMovieTrailerMatchKey(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200d\ufeff]/g, '')
        .replace(/[\s:：·•'"’“”.,，、!！?？\-—–_()（）\[\]【】《》]/g, '')
        .trim();
}

export function buildMovieTrailerLookupKeys(movie) {
    return buildCatalogTrailerLookupKeys(movie);
}

export function buildCatalogTrailerLookupKeys(item) {
    if (!item || typeof item !== 'object') return [];

    return [...new Set(
        [
            item.title,
            item.name,
            item.original_title,
            item.originalTitle,
            item.original_name,
            item.originalName,
            ...(Array.isArray(item.aka) ? item.aka : [])
        ]
            .map(normalizeMovieTrailerMatchKey)
            .filter(Boolean)
    )];
}

export function buildTrailerCandidateKeys(title) {
    // 2026-06-06: B 站 v2 搜索 API 返回 title 含 HTML 高亮标签 <em class=keyword>,
    // 必须在所有处理前先 strip, 否则 normalizeMovieTrailerMatchKey 输出 新剧<emclass=keyword>主角...
    // 跟 movie key 主角 匹配不到
    const rawTitle = stripHtmlTags(String(title || '')).trim();
    if (!rawTitle) return [];

    const keys = new Set();
    const quotedMatches = rawTitle.matchAll(/[《「『“"]([^》」』”"]{1,60})[》」』”"]/g);
    for (const match of quotedMatches) {
        const key = normalizeMovieTrailerMatchKey(match[1]);
        if (key) keys.add(key);
    }

    rawTitle
        .split(/[|｜/\\:：\-_—–]+/)
        .map((segment) => normalizeTrailerDescriptorText(segment))
        .filter(Boolean)
        .forEach((key) => keys.add(key));

    const normalizedWholeTitle = normalizeTrailerDescriptorText(rawTitle);
    if (normalizedWholeTitle) {
        keys.add(normalizedWholeTitle);
    }

    return [...keys].sort((left, right) => right.length - left.length);
}

function stripHtmlTags(value) {
    return String(value || '').replace(/<[^>]+>/g, '');
}

function buildTrailerSearchQueries(movie, searchSuffix = DEFAULT_BILIBILI_TRAILER_SEARCH_SUFFIX) {
    const rawTitles = [
        movie?.title,
        movie?.name,
        movie?.original_title,
        movie?.originalTitle,
        movie?.original_name,
        movie?.originalName,
        ...(Array.isArray(movie?.aka) ? movie.aka : [])
    ]
        .map((value) => String(value || '').trim())
        .filter(Boolean);

    return [...new Set(rawTitles.map((title) => `${title} ${searchSuffix}`.trim()))];
}

function normalizeTrailerDescriptorText(value) {
    let cleaned = String(value || '').trim();
    cleaned = cleaned.replace(/[【】\[\]()（）]/g, ' ');
    cleaned = cleaned.replace(/\b(19|20)\d{2}\b/g, ' ');

    TRAILER_DESCRIPTOR_PATTERNS.forEach((pattern) => {
        cleaned = cleaned.replace(pattern, ' ');
    });

    return normalizeMovieTrailerMatchKey(cleaned);
}

export function mergeTrailersIntoMovies(movies, trailerRows, options = {}) {
    return mergeTrailersIntoCatalogItems(movies, trailerRows, options);
}

export function mergeTrailersIntoCatalogItems(items, trailerRows, options = {}) {
    const normalizedMovies = Array.isArray(items) ? items : [];
    const normalizedRows = normalizeBilibiliTrailerRows(trailerRows);
    const existingTrailersByMovie = createExistingTrailersMap(options.existingMovies || options.existingItems);
    const manualOverrides = normalizeTrailerOverrides(options.overrides);
    const assignedTrailers = new Map();
    const lockedMovieIds = new Set();
    // 06-03 改造：bvid 维度的全局锁定。
    // 旧版只对 override 锁 movie id，对 '同一 bvid 在不同跑次中漂移到不同 movie' 无防御
    // ——一次跑匹配到 A 电影，下一次跑可能匹配到 B 电影，cron 报告会误判为 B 新增。
    // 现在：每个 bvid 在整轮中只允许匹配到第一个分数最高且 > 0 的 movie，重复 bvid 跳过。
    const assignedBvids = new Set();

    manualOverrides.forEach((override) => {
        const constraints = extractOverrideExplicitConstraints(override.match);
        // 带显式 ID/subject 的人工覆盖，无论是否命中当前片单目标，均先锁定其 BVID，防止泄漏至自动匹配给同名条目。
        if (constraints.hasExplicitId) {
            (override.trailers || []).forEach((t) => {
                const bvid = String(t?.bvid || '').trim();
                if (bvid) assignedBvids.add(bvid);
            });
        }
        const movie = normalizedMovies.find((candidate) => movieMatchesOverride(candidate, override.match));
        if (!movie) return;
        assignedTrailers.set(movie.id, dedupeTrailers(override.trailers));
        lockedMovieIds.add(movie.id);
        (override.trailers || []).forEach((t) => {
            const bvid = String(t?.bvid || '').trim();
            if (bvid) assignedBvids.add(bvid);
        });
    });

    normalizedRows.forEach((row) => {
        const rowBvid = String(row?.bvid || '').trim();
        if (rowBvid && assignedBvids.has(rowBvid)) return; // 已锁定
        const match = findBestMovieMatch(row, normalizedMovies, lockedMovieIds);
        if (!match) return;
        if (rowBvid) assignedBvids.add(rowBvid);
        const movieTrailers = assignedTrailers.get(match.movie.id) || [];
        movieTrailers.push(row);
        assignedTrailers.set(match.movie.id, dedupeTrailers(movieTrailers));
    });

    return normalizedMovies.map((movie) => {
        const matchedTrailers = assignedTrailers.get(movie.id);
        const preservedTrailers =
            existingTrailersByMovie.byMovieId.get(movie.id) ||
            buildCatalogTrailerLookupKeys(movie)
                .map((titleKey) => existingTrailersByMovie.byTitleKey.get(titleKey))
                .find((trailers) => Array.isArray(trailers) && trailers.length > 0) ||
            [];
        const nextTrailers = dedupeTrailers(matchedTrailers?.length ? matchedTrailers : preservedTrailers);

        if (nextTrailers.length === 0) {
            const { trailers, ...movieWithoutTrailers } = movie;
            return movieWithoutTrailers;
        }

        return {
            ...movie,
            trailers: nextTrailers
        };
    });
}

function getBilibiliApiHeaders(mid) {
    return {
        ...BILIBILI_API_HEADERS,
        Referer: `https://space.bilibili.com/${String(mid || DEFAULT_BILIBILI_TRAILER_UP_MID)}/upload/video`
    };
}

function createExistingTrailersMap(existingMovies) {
    const trailersByMovieId = new Map();
    const trailersByTitleKey = new Map();
    if (!Array.isArray(existingMovies)) {
        return {
            byMovieId: trailersByMovieId,
            byTitleKey: trailersByTitleKey
        };
    }

    existingMovies.forEach((movie) => {
        const trailers = dedupeTrailers(movie.trailers);
        if (trailers.length === 0) return;

        if (movie?.id) {
            trailersByMovieId.set(movie.id, trailers);
        }

        buildCatalogTrailerLookupKeys(movie).forEach((titleKey) => {
            if (titleKey && !trailersByTitleKey.has(titleKey)) {
                trailersByTitleKey.set(titleKey, trailers);
            }
        });
    });

    return {
        byMovieId: trailersByMovieId,
        byTitleKey: trailersByTitleKey
    };
}

function findBestMovieMatch(row, movies, lockedMovieIds) {
    let bestMatch = null;
    let tied = false;

    movies.forEach((movie) => {
        if (!movie?.id || lockedMovieIds.has(movie.id)) return;

        const score = scoreTrailerMovieMatch(row, movie);
        if (score <= 0) return;

        if (!bestMatch || score > bestMatch.score) {
            bestMatch = { movie, score };
            tied = false;
        } else if (score === bestMatch.score && String(movie.id) !== String(bestMatch.movie.id)) {
            tied = true;
        }
    });

    return tied ? null : bestMatch;
}

function isTvCatalogItem(item) {
    return Boolean(
        item &&
        typeof item === 'object' &&
        (Array.isArray(item.seasons) || item.first_air_date !== undefined || (item.name && !item.title))
    );
}

export function scoreTrailerMovieMatch(row, movie) {
    const movieKeys = buildCatalogTrailerLookupKeys(movie);
    const trailerKeys = buildTrailerCandidateKeys(row?.title);
    if (movieKeys.length === 0 || trailerKeys.length === 0) {
        return -1;
    }
    if (isTvCatalogItem(movie) && hasSeasonConflict(movie, { name: row?.title })) {
        return -1;
    }

    let bestScore = -1;

    trailerKeys.forEach((trailerKey) => {
        movieKeys.forEach((movieKey) => {
            if (!trailerKey || !movieKey) return;

            let score = -1;
            if (trailerKey === movieKey) {
                score = 100 + movieKey.length;
            } else if (movieKey.length >= 4 && trailerKey.includes(movieKey)) {
                score = 70 + movieKey.length;
            } else if (trailerKey.length >= 4 && movieKey.includes(trailerKey)) {
                score = 55 + trailerKey.length;
            }

            if (score > 0) {
                score += scoreTrailerYearAffinity(row, movie);
                if (score > bestScore) {
                    bestScore = score;
                }
            }
        });
    });

    return bestScore;
}

function scoreTrailerYearAffinity(row, movie) {
    const titleYear = extractYearFromText(row?.title);
    const movieYear = String(movie?.release_date || movie?.first_air_date || movie?.date || '').slice(0, 4);
    if (!titleYear || !movieYear) return 0;
    if (titleYear === movieYear) return 5;
    return -Math.min(5, Math.abs(Number(titleYear) - Number(movieYear)));
}

function extractYearFromText(value) {
    return String(value || '').match(/\b(19|20)\d{2}\b/)?.[0] || '';
}

function dedupeNormalizedTrailers(rawTrailers) {
    const trailerMap = new Map();
    rawTrailers
        .map((trailer) => normalizeManualTrailer(trailer))
        .filter(Boolean)
        .forEach((trailer) => {
            const trailerKey = trailer.bvid || trailer.url || `${trailer.title}-${trailer.publishedAt}`;
            if (!trailerKey || trailerMap.has(trailerKey)) return;
            trailerMap.set(trailerKey, trailer);
        });

    return [...trailerMap.values()].sort((left, right) => {
        const leftTime = Date.parse(left.publishedAt || '') || 0;
        const rightTime = Date.parse(right.publishedAt || '') || 0;
        return rightTime - leftTime;
    });
}

function dedupeTrailers(trailers) {
    if (!Array.isArray(trailers)) return [];
    return dedupeNormalizedTrailers(trailers);
}

export function dedupeTrailerCollections(collections) {
    if (!Array.isArray(collections)) return [];
    return dedupeNormalizedTrailers(
        collections.flatMap((collection) => (Array.isArray(collection) ? collection : []))
    );
}

function normalizeTrailerOverrides(overrides) {
    if (!Array.isArray(overrides)) return [];

    return overrides
        .map((override) => {
            const trailers = dedupeTrailers(override?.trailers);
            if (trailers.length === 0) return null;

            return {
                match: override?.match || {},
                trailers
            };
        })
        .filter(Boolean);
}

function normalizeManualTrailer(trailer) {
    if (!trailer || typeof trailer !== 'object') return null;

    const bvid = String(trailer.bvid || '').trim();
    const title = String(trailer.title || '').trim();
    const url = String(trailer.url || (bvid ? buildBilibiliVideoUrl(bvid) : '')).trim();
    const embedUrl = bvid
        ? buildBilibiliEmbedUrl(bvid)
        : String(trailer.embedUrl || '').trim();
    if (!title || (!bvid && !url)) return null;

    return {
        source: 'bilibili',
        title,
        bvid,
        url,
        embedUrl,
        cover: normalizeBilibiliCoverUrl(trailer.cover || ''),
        publishedAt: normalizePublishedAt(trailer.publishedAt || trailer.published_at || ''),
        // 2026-06-08: 保留 _matchedItemId 等额外字段
        // 之前 normalizeManualTrailer 只返回标准字段, 丢弃 _matchedItemId,
        // 导致 searchTrailerRowsForCatalogWithCache cache 写入分桶失效 (rows=[]),
        // 搜到的 trailer 写不进 cache, 下次重搜浪费时间
        ...(trailer._matchedItemId ? { _matchedItemId: trailer._matchedItemId } : {})
    };
}

function extractOverrideExplicitConstraints(match = {}) {
    if (!match || typeof match !== 'object') {
        return { hasExplicitId: false, invalidExplicit: false, itemIds: [], tmdbIds: [], doubanSubjectIds: [] };
    }
    const cleanValues = (values) =>
        [...new Set(values.filter((v) => v !== undefined && v !== null && String(v).trim() !== '').map((v) => String(v).trim()))];

    const itemIds = cleanValues([match.movieId, match.itemId, match.id]);
    const tmdbIds = cleanValues([match.tmdbId, match.tmdb_id]);
    const rawSubjectValues = cleanValues([match.doubanSubjectId, match.douban_subject_id]);
    const rawLinks = cleanValues([match.doubanLink, match.douban_link]);
    const doubanSubjectIds = [...rawSubjectValues];
    let invalidExplicit = false;

    for (const rawLink of rawLinks) {
        const parsed = extractVerifiedDoubanSubjectId(rawLink, true);
        if (!parsed) {
            invalidExplicit = true;
        } else if (!doubanSubjectIds.includes(parsed)) {
            doubanSubjectIds.push(parsed);
        }
    }

    const hasExplicitId = itemIds.length > 0 || tmdbIds.length > 0 || doubanSubjectIds.length > 0 || rawLinks.length > 0;
    return { hasExplicitId, invalidExplicit, itemIds, tmdbIds, doubanSubjectIds };
}

function movieMatchesOverride(movie, match = {}) {
    if (!movie || !match || typeof match !== 'object') return false;

    const { hasExplicitId, invalidExplicit, itemIds, tmdbIds, doubanSubjectIds } = extractOverrideExplicitConstraints(match);
    if (hasExplicitId) {
        if (invalidExplicit) return false;
        // 携带多个显式 ID/subject 时必须全部满足（AND），拒绝冲突组合。
        if (itemIds.length > 0 && !itemIds.every((id) => String(movie.id ?? '') === id)) {
            return false;
        }
        if (tmdbIds.length > 0 && !tmdbIds.every((id) => String(movie.tmdb_id ?? movie.tmdbId ?? '') === id)) {
            return false;
        }
        if (doubanSubjectIds.length > 0) {
            const subjectId = extractOverrideDoubanSubjectId(movie);
            if (!subjectId || !doubanSubjectIds.every((id) => subjectId === id)) {
                return false;
            }
        }
        return true;
    }

    const candidateTitles = [
        match.title,
        ...(Array.isArray(match.titles) ? match.titles : [])
    ]
        .map(normalizeMovieTrailerMatchKey)
        .filter(Boolean);
    if (candidateTitles.length === 0) return false;

    const movieKeys = new Set(buildCatalogTrailerLookupKeys(movie));
    return candidateTitles.some((titleKey) => movieKeys.has(titleKey));
}

function extractOverrideDoubanSubjectId(item) {
    const firstSeason = Array.isArray(item?.seasons) && item.seasons[0] && typeof item.seasons[0] === 'object'
        ? item.seasons[0]
        : null;
    const holders = firstSeason ? [firstSeason, item] : [item];
    for (const holder of holders) {
        const verified = extractVerifiedDoubanSubjectId(
            holder?.douban_link_google || holder?.doubanLink || '',
            holder?.douban_link_verified === true
        );
        if (verified) return verified;
    }
    return null;
}

async function readJsonFile(targetPath, fallbackValue) {
    try {
        return JSON.parse(await readFile(targetPath, 'utf8'));
    } catch {
        return fallbackValue;
    }
}
