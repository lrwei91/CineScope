import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    buildCatalogTrailerLookupKeys,
    buildTrailerCandidateKeys,
    dedupeTrailerCollections,
    loadBilibiliTrailerDataset,
    mergeTrailersIntoCatalogItems,
    searchBilibiliTrailerRowsForCatalogItems,
    searchTrailerRowsForCatalogWithCache
} from '../lib/bilibili-trailers.mjs';
import { getRawDoubanMeta, positiveId, sharesCatalogIdentity, titleYearKey } from '../lib/catalog-dedupe.mjs';
import { getItemId } from '../lib/catalog-fields.mjs';

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function buildTrailersById(items) {
    const map = new Map();
    if (!Array.isArray(items)) return map;
    for (const item of items) {
        const key = getItemId(item);
        if (key && Array.isArray(item?.trailers) && item.trailers.length > 0) {
            map.set(key, item.trailers);
        }
    }
    return map;
}

function buildCombinedTrailersById(completeItems, latestItems) {
    const map = buildTrailersById(completeItems);
    if (Array.isArray(latestItems)) {
        for (const item of latestItems) {
            const key = getItemId(item);
            if (key && !map.has(key) && Array.isArray(item?.trailers) && item.trailers.length > 0) {
                map.set(key, item.trailers);
            }
        }
    }
    return map;
}

function restoreTrailersFromExisting(kind, targetItems, existingItems) {
    if (!Array.isArray(targetItems) || targetItems.length === 0) return [];
    if (!Array.isArray(existingItems) || existingItems.length === 0) return targetItems;

    const index = new Map();
    const keysFor = (item) => [
        getRawDoubanMeta(kind, item).verifiedSubjectId,
        positiveId(item.tmdb_id),
        titleYearKey(kind, item)
    ].map((value, i) => value && i + ':' + value).filter(Boolean);
    for (const oldItem of existingItems) {
        if (!oldItem?.trailers?.length) continue;
        for (const key of keysFor(oldItem)) {
            if (!index.has(key)) index.set(key, []);
            index.get(key).push(oldItem);
        }
    }
    return targetItems.map((item) => {
        if (item.trailers?.length) return item;
        for (const key of keysFor(item)) {
            const candidates = (index.get(key) || []).filter((oldItem) => sharesCatalogIdentity(kind, item, oldItem));
            if (candidates.length === 1) return { ...item, trailers: candidates[0].trailers };
        }
        return item;
    });
}

// 主源失败时不使用按裸 ID 或模糊标题回填的通用匹配。仅接受能唯一指向一部作品的精确标题。
function mergeDegradedSearch(kind, complete, latest, rows) {
    if (!rows.length) return [complete, latest];
    const byTitle = new Map();
    for (const item of [...complete, ...latest]) {
        for (const key of buildCatalogTrailerLookupKeys(item)) {
            if (!byTitle.has(key)) byTitle.set(key, new Set());
            byTitle.get(key).add(item);
        }
    }
    const matches = new Map();
    for (const row of rows) {
        const candidates = new Set();
        for (const key of buildTrailerCandidateKeys(row.title)) {
            for (const item of byTitle.get(key) || []) candidates.add(item);
        }
        const items = [...candidates];
        if (row._matchedItemId && !items.some((item) => getItemId(item) === String(row._matchedItemId))) continue;
        if (items.some((item, i) => items.slice(0, i).some((other) => !sharesCatalogIdentity(kind, item, other)))) {
            continue;
        }
        const { _matchedItemId, ...trailer } = row;
        for (const item of items) {
            if (!matches.has(item)) matches.set(item, []);
            matches.get(item).push(trailer);
        }
    }
    const apply = (item) => matches.has(item) ? { ...item, trailers: matches.get(item) } : item;
    return [complete.map(apply), latest.map(apply)];
}

export function syncTrailersIntoItems(targetItems, trailersById) {
    if (!Array.isArray(targetItems)) return [];
    if (!(trailersById instanceof Map)) return [...targetItems];
    return targetItems.map((item) => {
        const key = String(item?.id ?? '');
        const trailers = key ? trailersById.get(key) : null;
        if (!Array.isArray(trailers) || trailers.length === 0) {
            if (!('trailers' in (item || {}))) return item;
            const { trailers: _removed, ...rest } = item;
            return rest;
        }
        return {
            ...item,
            trailers
        };
    });
}

export async function applyCatalogTrailers({
    spec,
    completeItems = [],
    latestItems = [],
    existingItems,
    rootDir,
    config = {},
    loadDatasetImpl = loadBilibiliTrailerDataset,
    searchWithCacheImpl = searchTrailerRowsForCatalogWithCache,
    searchFallbackImpl = searchBilibiliTrailerRowsForCatalogItems
} = {}) {
    const source = spec?.trailerSource;
    if (!source) {
        return {
            completeItems,
            latestItems,
            trailersById: buildCombinedTrailersById(completeItems, latestItems),
            trailerRows: [],
            catalogSearchRows: [],
            searchFallbackRows: [],
            datasetMetadata: null,
            sourceResults: [],
            status: 'skipped',
            degraded: false
        };
    }

    const kind = spec?.kind === 'tv' ? 'tv' : 'movie';
    const resolvedRootDir = path.resolve(rootDir || config.rootDir || DEFAULT_ROOT_DIR);
    // 缺省省略 existingItems 时以传入 completeItems 兜底，避免上游空/失败时误清空已有预告。
    const resolvedExistingItems = Array.isArray(existingItems) ? existingItems : completeItems;

    const commonRequestOptions = {
        mid: source.mid,
        searchSuffix: source.searchSuffix,
        requestDelayMs: config.requestDelayMs,
        requestJitterMs: config.requestJitterMs,
        maxRetries: config.maxRetries,
        retryBaseDelayMs: config.retryBaseDelayMs,
        requestTimeoutMs: config.requestTimeoutMs
    };

    const dataset = await loadDatasetImpl({
        rootDir: resolvedRootDir,
        mid: source.mid,
        cacheRelativePath: source.cacheRelativePath,
        overridesRelativePath: source.overridesRelativePath,
        forceBootstrap: config.forceBootstrap,
        bootstrapPageLimit: config.bootstrapPageLimit,
        incrementalPageLimit: config.incrementalPageLimit,
        requestDelayMs: config.requestDelayMs,
        requestJitterMs: config.requestJitterMs,
        maxRetries: config.maxRetries,
        retryBaseDelayMs: config.retryBaseDelayMs,
        requestTimeoutMs: config.requestTimeoutMs
    });
    const trailerRows = dataset?.rows || [];
    const overrides = dataset?.overrides || [];
    const datasetStatus = dataset?.metadata?.status || 'unknown';

    let catalogSearchRows = [];
    if (source.searchFromCatalog && latestItems.length > 0) {
        catalogSearchRows = await searchWithCacheImpl({
            ...commonRequestOptions,
            items: latestItems,
            cacheRelativePath: source.searchFromCatalogCacheRelativePath,
            rootDir: resolvedRootDir
        });
    }

    const mergedTrailerRows = dedupeTrailerCollections([trailerRows, catalogSearchRows]);
    let searchFallbackRows = [];

    const degraded = datasetStatus === 'failed';
    const restoredComplete = degraded ? restoreTrailersFromExisting(kind, completeItems, resolvedExistingItems) : completeItems;
    const restoredLatest = degraded ? restoreTrailersFromExisting(kind, latestItems, resolvedExistingItems) : latestItems;
    const merge = (rows) => {
        if (degraded) return mergeDegradedSearch(kind, restoredComplete, restoredLatest, rows);
        const merged = mergeTrailersIntoCatalogItems(completeItems, rows, {
            existingItems: resolvedExistingItems,
            overrides
        });
        return [merged, syncTrailersIntoItems(latestItems, buildTrailersById(merged))];
    };
    let [finalItems, syncedLatestItems] = merge(mergedTrailerRows);
    if (config.enableSearchFallback && datasetStatus !== 'remote') {
        const missingTrailerItems = finalItems.filter((item) => !item.trailers?.length);
        if (missingTrailerItems.length) {
            searchFallbackRows = await searchFallbackImpl({ ...commonRequestOptions, items: missingTrailerItems });
            if (searchFallbackRows.length) {
                [finalItems, syncedLatestItems] = merge(dedupeTrailerCollections([mergedTrailerRows, searchFallbackRows]));
            }
        }
    }
    const trailersById = buildCombinedTrailersById(finalItems, syncedLatestItems);
    const sourceResults = [
        {
            slug: source.sourceSlug,
            source: 'bilibili',
            items: trailerRows,
            fetchError: degraded ? dataset?.metadata?.message || 'trailer_upstream_failed' : null
        },
        ...(source.searchFromCatalog && catalogSearchRows.length > 0
            ? [{ slug: 'bilibili_search_from_catalog', source: 'bilibili', items: catalogSearchRows }]
            : []),
        ...(searchFallbackRows.length > 0
            ? [{ slug: 'bilibili_search_html', source: 'bilibili', items: searchFallbackRows }]
            : [])
    ];

    return {
        completeItems: finalItems,
        latestItems: syncedLatestItems,
        trailersById,
        trailerRows,
        catalogSearchRows,
        searchFallbackRows,
        datasetMetadata: dataset?.metadata || null,
        sourceResults,
        status: degraded ? 'degraded' : datasetStatus,
        degraded
    };
}
