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
import {
    extractVerifiedDoubanSubjectId,
    getRawDoubanMeta,
    hasSeasonConflict,
    positiveId,
    sharesCatalogIdentity,
    titleYearKey
} from '../lib/catalog-dedupe.mjs';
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

function restoreTrailersFromExisting(kind, targetItems, existingItems, preferExisting = false) {
    if (!Array.isArray(targetItems) || targetItems.length === 0) return [];
    if (!Array.isArray(existingItems) || existingItems.length === 0) return targetItems;

    const index = new Map();
    const keysFor = (item) => [
        getRawDoubanMeta(kind, item).verifiedSubjectId,
        positiveId(item.tmdb_id),
        titleYearKey(kind, item)
    ].map((value, i) => value && i + ':' + value).filter(Boolean);
    // 建立完整历史索引（包含无预告条目），先校验身份唯一性再取预告，防止单季有预告导致缺季条目错领。
    for (const oldItem of existingItems) {
        if (!oldItem || typeof oldItem !== 'object') continue;
        for (const key of keysFor(oldItem)) {
            if (!index.has(key)) index.set(key, []);
            index.get(key).push(oldItem);
        }
    }
    return targetItems.map((item) => {
        if (!preferExisting && item.trailers?.length) return item;
        for (const key of keysFor(item)) {
            const candidates = (index.get(key) || []).filter((oldItem) => sharesCatalogIdentity(kind, item, oldItem));
            if (candidates.length === 0) continue;
            // 若命中多条互不共享身份的历史候选（例如同 TMDB 第 1 季与第 2 季），存在歧义直接拒绝补缺。
            const hasAmbiguity = candidates.some((candidate, idx) =>
                candidates.slice(0, idx).some((other) => !sharesCatalogIdentity(kind, candidate, other))
            );
            if (hasAmbiguity) return item;
            const withTrailers = candidates.find((candidate) => Array.isArray(candidate.trailers) && candidate.trailers.length > 0);
            if (withTrailers) return { ...item, trailers: withTrailers.trailers };
        }
        return item;
    });
}

// 在当前两层片单中排除同名异作和不同季，避免预告被分配给第一个同名条目。
function indexTrailerTitles(kind, complete, latest) {
    const byTitle = new Map();
    for (const item of [...complete, ...latest]) {
        for (const key of buildCatalogTrailerLookupKeys(item)) {
            if (!byTitle.has(key)) byTitle.set(key, new Set());
            byTitle.get(key).add(item);
        }
    }
    return (row) => {
        const candidates = new Set();
        for (const key of buildTrailerCandidateKeys(row.title)) {
            for (const item of byTitle.get(key) || []) candidates.add(item);
        }
        const items = [...candidates];
        if (row._matchedItemId && !items.some((item) => getItemId(item) === String(row._matchedItemId))) return null;
        if (items.some((item, i) => items.slice(0, i).some((other) => !sharesCatalogIdentity(kind, item, other)))) {
            return null;
        }
        if (kind === 'tv' && items.some((item) => hasSeasonConflict(item, { name: row.title }))) return null;
        return items;
    };
}

// 人工表中的指定 ID / subject 先在全集核实目标身份；未命中或冲突直接跳过，严禁退回按标题错投给其他已核验 subject。
function resolveOverrides(kind, items, overrides) {
    const resolved = [];
    const claimedBvids = new Map();
    for (const override of overrides) {
        const match = override.match || {};
        const explicitSubject = positiveId(match.doubanSubjectId ?? match.douban_subject_id) ||
            extractVerifiedDoubanSubjectId(match.doubanLink ?? match.douban_link, true);
        const rawId = match.itemId ?? match.movieId ?? match.id;
        const explicitId = rawId !== undefined && rawId !== null && String(rawId).trim() !== ''
            ? String(rawId).trim()
            : '';

        if (!explicitSubject && !explicitId) {
            resolved.push(override);
            continue;
        }

        const titles = buildCatalogTrailerLookupKeys({ title: match.title, aka: match.titles });
        let target = null;
        if (explicitSubject) {
            const subjectMatches = items.filter((item) => getRawDoubanMeta(kind, item).verifiedSubjectId === explicitSubject);
            if (subjectMatches.length === 1) {
                const candidate = subjectMatches[0];
                if (!explicitId || getItemId(candidate) === explicitId || explicitId === explicitSubject) {
                    target = candidate;
                }
            }
        } else {
            const subjectMatches = items.filter((item) => getRawDoubanMeta(kind, item).verifiedSubjectId === explicitId);
            if (subjectMatches.length === 1) {
                target = subjectMatches[0];
            } else if (subjectMatches.length === 0) {
                const idMatches = items.filter((item) => getItemId(item) === explicitId);
                if (idMatches.length === 1) {
                    const candidate = idMatches[0];
                    const candidateSubject = getRawDoubanMeta(kind, candidate).verifiedSubjectId;
                    const titleMatches = !titles.length ||
                        buildCatalogTrailerLookupKeys(candidate).some((key) => titles.includes(key));
                    // 若裸 ID 命中的条目已绑定别的已验证豆瓣 subject，仅在标题一致（如旧 TMDB ID 映射）时接受。
                    if (!candidateSubject || candidateSubject === explicitId || titleMatches) {
                        target = candidate;
                    }
                }
            }
        }

        const targetId = target ? getItemId(target) : null;
        for (const row of override?.trailers || []) {
            if (row?.bvid) claimedBvids.set(row.bvid, targetId);
        }
        if (target) {
            resolved.push({ ...override, match: { itemId: target.id } });
        }
    }
    return { overrides: resolved, claimedBvids };
}

function mergeDegradedSearch(complete, latest, rows, candidatesFor) {
    const matches = new Map();
    for (const row of rows) {
        const { _matchedItemId, ...trailer } = row;
        for (const item of candidatesFor(row) || []) {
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
    existingLatestItems = [],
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
    const { overrides, claimedBvids } = resolveOverrides(kind, completeItems, dataset?.overrides || []);
    const manualBvidsByItemId = new Map();
    const unscopedManualBvids = new Set();
    for (const override of overrides) {
        const targetId = override?.match?.itemId !== undefined && override?.match?.itemId !== null
            ? String(override.match.itemId)
            : null;
        for (const row of override?.trailers || []) {
            if (!row?.bvid) continue;
            if (targetId) {
                if (!manualBvidsByItemId.has(targetId)) manualBvidsByItemId.set(targetId, new Set());
                manualBvidsByItemId.get(targetId).add(row.bvid);
            } else {
                unscopedManualBvids.add(row.bvid);
            }
        }
    }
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
    const restoredComplete = restoreTrailersFromExisting(kind, completeItems, resolvedExistingItems);
    // 全量生成的 latest 初始条目来自 complete，优先恢复旧 latest 自身的独立预告。
    const restoredLatest = restoreTrailersFromExisting(
        kind,
        restoreTrailersFromExisting(kind, latestItems, existingLatestItems, true),
        resolvedExistingItems
    );
    const candidatesFor = indexTrailerTitles(kind, restoredComplete, restoredLatest);
    const merge = (rows) => {
        if (degraded) return mergeDegradedSearch(restoredComplete, restoredLatest, rows, candidatesFor);

        // 通用合并只做本轮匹配，禁止其按历史裸 ID 或标题回填。
        const fresh = mergeTrailersIntoCatalogItems(
            restoredComplete,
            rows.filter((row) => candidatesFor(row) !== null),
            { existingItems: [], overrides }
        );
        // 通用匹配还会尝试标题子串，不能借此绕过季号和同名歧义检查。
        for (const item of fresh) {
            if (!item.trailers?.length) continue;
            const itemId = getItemId(item);
            const allowedManualBvids = manualBvidsByItemId.get(itemId);
            item.trailers = item.trailers.filter((row) => {
                if (claimedBvids.has(row.bvid) && claimedBvids.get(row.bvid) !== itemId) return false;
                if (allowedManualBvids?.has(row.bvid) || unscopedManualBvids.has(row.bvid)) return true;
                if (kind === 'tv' && hasSeasonConflict(item, { name: row.title })) return false;
                const exact = candidatesFor(row);
                if (exact?.length) return exact.some((other) => sharesCatalogIdentity(kind, item, other));
                return exact !== null && candidatesFor({ title: item.name || item.title }) !== null;
            });
        }
        const merged = fresh.map((item, index) => item.trailers?.length ? item : restoredComplete[index]);
        const latest = restoreTrailersFromExisting(kind, restoredLatest, fresh, true);
        return [merged, latest];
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
