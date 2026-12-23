import {
    dedupeTrailerCollections,
    loadBilibiliTrailerDataset,
    mergeTrailersIntoCatalogItems,
    searchBilibiliTrailerRowsForCatalogItems,
    searchTrailerRowsForCatalogWithCache
} from '../lib/bilibili-trailers.mjs';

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
    existingItems = [],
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
            trailersById: new Map(),
            trailerRows: [],
            catalogSearchRows: [],
            searchFallbackRows: [],
            datasetMetadata: null,
            sourceResults: []
        };
    }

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
        rootDir,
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

    let catalogSearchRows = [];
    if (source.searchFromCatalog && latestItems.length > 0) {
        catalogSearchRows = await searchWithCacheImpl({
            ...commonRequestOptions,
            items: latestItems,
            cacheRelativePath: source.searchFromCatalogCacheRelativePath,
            rootDir
        });
    }

    const mergedTrailerRows = dedupeTrailerCollections([trailerRows, catalogSearchRows]);
    let finalItems = mergeTrailersIntoCatalogItems(completeItems, mergedTrailerRows, {
        existingItems,
        overrides
    });

    let searchFallbackRows = [];
    if (config.enableSearchFallback && dataset?.metadata?.status !== 'remote') {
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
                    { existingItems, overrides }
                );
            }
        }
    }

    const trailersById = new Map();
    for (const item of finalItems) {
        const key = String(item?.id ?? '');
        if (key && Array.isArray(item?.trailers) && item.trailers.length > 0) {
            trailersById.set(key, item.trailers);
        }
    }

    const syncedLatestItems = syncTrailersIntoItems(latestItems, trailersById);
    const sourceResults = [
        {
            slug: source.sourceSlug,
            source: 'bilibili',
            items: trailerRows,
            fetchError: dataset?.metadata?.status === 'failed' ? dataset?.metadata?.message || null : null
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
        sourceResults
    };
}
