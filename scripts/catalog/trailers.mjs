import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    dedupeTrailerCollections,
    loadBilibiliTrailerDataset,
    mergeTrailersIntoCatalogItems,
    searchBilibiliTrailerRowsForCatalogItems,
    searchTrailerRowsForCatalogWithCache
} from '../lib/bilibili-trailers.mjs';
import { getRawDoubanMeta, hasConflictingCatalogIdentity } from '../lib/catalog-dedupe.mjs';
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

function restoreTrailersFromExisting(kind, targetItems, existingItems) {
    if (!Array.isArray(targetItems) || targetItems.length === 0) return [];
    if (!Array.isArray(existingItems) || existingItems.length === 0) return targetItems;

    const byDouban = new Map();
    const byTmdb = new Map();
    const byImdb = new Map();
    const byId = new Map();

    for (const oldItem of existingItems) {
        if (!Array.isArray(oldItem?.trailers) || oldItem.trailers.length === 0) continue;
        const verifiedDoubanId = getRawDoubanMeta(kind, oldItem).verifiedSubjectId;
        if (verifiedDoubanId && !byDouban.has(verifiedDoubanId)) byDouban.set(verifiedDoubanId, oldItem);
        if (oldItem?.tmdb_id && !byTmdb.has(String(oldItem.tmdb_id))) byTmdb.set(String(oldItem.tmdb_id), oldItem);
        if (oldItem?.imdb_id && !byImdb.has(String(oldItem.imdb_id))) byImdb.set(String(oldItem.imdb_id), oldItem);
        const id = getItemId(oldItem);
        if (id) {
            if (!byId.has(id)) byId.set(id, []);
            byId.get(id).push(oldItem);
        }
    }

    return targetItems.map((item) => {
        if (Array.isArray(item?.trailers) && item.trailers.length > 0) {
            return item;
        }
        const candidates = [];
        const verifiedDoubanId = getRawDoubanMeta(kind, item).verifiedSubjectId;
        if (verifiedDoubanId && byDouban.has(verifiedDoubanId)) candidates.push(byDouban.get(verifiedDoubanId));
        if (item?.tmdb_id && byTmdb.has(String(item.tmdb_id))) candidates.push(byTmdb.get(String(item.tmdb_id)));
        if (item?.imdb_id && byImdb.has(String(item.imdb_id))) candidates.push(byImdb.get(String(item.imdb_id)));
        const id = getItemId(item);
        if (id && byId.has(id)) candidates.push(...byId.get(id));

        const matched = candidates.find((candidate) => !hasConflictingCatalogIdentity(kind, item, candidate));
        if (!matched) return item;
        return {
            ...item,
            trailers: matched.trailers
        };
    });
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
            trailersById: buildTrailersById(completeItems),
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

    // 上游失败且无任何新预告数据时，按可信身份从 existingItems 补回既有 trailers 并显式标示降级。
    if (datasetStatus === 'failed' && mergedTrailerRows.length === 0) {
        const restoredComplete = restoreTrailersFromExisting(kind, completeItems, resolvedExistingItems);
        if (config.enableSearchFallback) {
            const missingTrailerItems = restoredComplete.filter(
                (item) => !Array.isArray(item?.trailers) || item.trailers.length === 0
            );
            if (missingTrailerItems.length > 0) {
                searchFallbackRows = await searchFallbackImpl({
                    ...commonRequestOptions,
                    items: missingTrailerItems
                });
            }
        }
        if (searchFallbackRows.length === 0) {
            const preservedTrailersById = buildTrailersById(restoredComplete);
            const restoredLatest = restoreTrailersFromExisting(
                kind,
                syncTrailersIntoItems(latestItems, preservedTrailersById),
                resolvedExistingItems
            );
            // 若 latestItems 存在通过身份补回但未出现在 completeItems 的预告，一并补入 trailersById。
            for (const item of restoredLatest) {
                const key = getItemId(item);
                if (key && !preservedTrailersById.has(key) && Array.isArray(item?.trailers) && item.trailers.length > 0) {
                    preservedTrailersById.set(key, item.trailers);
                }
            }
            return {
                completeItems: restoredComplete,
                latestItems: restoredLatest,
                trailersById: preservedTrailersById,
                trailerRows,
                catalogSearchRows,
                searchFallbackRows,
                datasetMetadata: dataset?.metadata || null,
                sourceResults: [
                    {
                        slug: source.sourceSlug,
                        source: 'bilibili',
                        items: trailerRows,
                        fetchError: dataset?.metadata?.message || 'trailer_upstream_failed'
                    }
                ],
                status: 'degraded',
                degraded: true
            };
        }
    }

    let finalItems = mergeTrailersIntoCatalogItems(
        completeItems,
        dedupeTrailerCollections([mergedTrailerRows, searchFallbackRows]),
        {
            existingItems: resolvedExistingItems,
            overrides
        }
    );

    if (
        config.enableSearchFallback &&
        datasetStatus !== 'remote' &&
        searchFallbackRows.length === 0
    ) {
        const missingTrailerItems = finalItems.filter(
            (item) => !Array.isArray(item?.trailers) || item.trailers.length === 0
        );
        if (missingTrailerItems.length > 0) {
            searchFallbackRows = await searchFallbackImpl({
                ...commonRequestOptions,
                items: missingTrailerItems
            });
            if (searchFallbackRows.length > 0) {
                // 始终基于传入的 completeItems（已回填并锁 ID），不得退回未回填的中间列表。
                finalItems = mergeTrailersIntoCatalogItems(
                    completeItems,
                    [...trailerRows, ...catalogSearchRows, ...searchFallbackRows],
                    { existingItems: resolvedExistingItems, overrides }
                );
            }
        }
    }

    const trailersById = buildTrailersById(finalItems);
    const syncedLatestItems = syncTrailersIntoItems(latestItems, trailersById);
    const sourceResults = [
        {
            slug: source.sourceSlug,
            source: 'bilibili',
            items: trailerRows,
            fetchError: datasetStatus === 'failed' ? dataset?.metadata?.message || null : null
        },
        ...(source.searchFromCatalog && catalogSearchRows.length > 0
            ? [{ slug: 'bilibili_search_from_catalog', source: 'bilibili', items: catalogSearchRows }]
            : []),
        ...(searchFallbackRows.length > 0
            ? [{ slug: 'bilibili_search_html', source: 'bilibili', items: searchFallbackRows }]
            : [])
    ];

    const degraded = datasetStatus === 'failed';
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
