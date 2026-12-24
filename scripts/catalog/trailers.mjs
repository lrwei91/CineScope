import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    dedupeTrailerCollections,
    loadBilibiliTrailerDataset,
    mergeTrailersIntoCatalogItems,
    searchBilibiliTrailerRowsForCatalogItems,
    searchTrailerRowsForCatalogWithCache
} from '../lib/bilibili-trailers.mjs';

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function buildTrailersById(items) {
    const map = new Map();
    if (!Array.isArray(items)) return map;
    for (const item of items) {
        const key = String(item?.id ?? '');
        if (key && Array.isArray(item?.trailers) && item.trailers.length > 0) {
            map.set(key, item.trailers);
        }
    }
    return map;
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

    // 上游失败且无任何新预告数据时，保留既有 complete/latest 预告与映射并显式标示降级。
    if (datasetStatus === 'failed' && mergedTrailerRows.length === 0) {
        if (config.enableSearchFallback) {
            const missingTrailerItems = completeItems.filter(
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
            const preservedTrailersById = buildTrailersById(completeItems);
            return {
                completeItems,
                latestItems,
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
