/**
 * 数据加载模块
 * 负责分类 JSON 与猫眼实时榜单的网络获取、缓存与合并触发；不直接操作 DOM。
 */

import { CATEGORY_CONFIG } from './config.js?v=20261223a';
import {
    normalizeBoxOffice,
    normalizeCatalogText,
    normalizePayload,
    normalizeTrailerEmbedUrl,
    normalizeTrailerList,
    normalizeTvHeat,
    resolveTvPosterStatusLabel
} from './catalog-normalizer.js?v=20261223a';

// Re-export pure normalizers for backward-compatible test imports.
export {
    normalizeTrailerEmbedUrl, // exported for tests
    normalizeTrailerList, // exported for tests
    resolveTvPosterStatusLabel // exported for tests
};

const realtimePayloadCache = new Map();

// 实时数据源驱动表。新增数据源时，同时更新 CATEGORY_CONFIG 与 catalog-normalizer.js。
const REALTIME_ENRICHMENTS = [
    {
        urlKey: 'boxOfficeUrl',
        expectedKind: 'movie',
        collectionKey: 'movies',
        titleKey: 'movie_name',
        targetKey: 'boxOffice',
        normalize: normalizeBoxOffice,
        label: 'box office'
    },
    {
        urlKey: 'tvHeatUrl',
        expectedKind: 'tv',
        collectionKey: 'series',
        titleKey: 'series_name',
        targetKey: 'tvHeat',
        normalize: normalizeTvHeat,
        label: 'TV heat'
    }
];

/**
 * 格式化更新时间戳为中文 24 小时制。
 * @param {string|number|Date} value
 * @returns {string}
 */
export function formatUpdateTimestamp(value) {
    if (!value) {
        return '';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return String(value);
    }
    return new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).format(date);
}

/**
 * 加载分类数据；所有 UI 反馈通过 options 回调交由调用层处理。
 * @param {string} categoryId
 * @param {'latest'|'complete'} level
 * @param {Record<string, object>} categoryState
 * @param {object} [options]
 * @returns {Promise<boolean>}
 */
export async function loadCategoryData(categoryId, level, categoryState, options = {}) {
    const config = CATEGORY_CONFIG[categoryId];
    const state = categoryState[categoryId];
    const promiseKey = level === 'latest' ? 'latestPromise' : 'completePromise';
    const loadedKey = level === 'latest' ? 'latestLoaded' : 'completeLoaded';
    const url = level === 'latest' ? config?.latestUrl : config?.completeUrl;
    const {
        forceRefresh = false,
        silent = false,
        getCurrentCategoryId = () => categoryId,
        onSync = () => {},
        onCompleteToast = () => {},
        onError = () => {},
        isDesktop = false
    } = options;

    if (!url || !state) {
        return false;
    }

    if (state[loadedKey] && !forceRefresh) {
        return true;
    }
    if (state[promiseKey]) {
        return state[promiseKey];
    }

    state[promiseKey] = (async () => {
        try {
            // 使用 cache: 'no-cache' 走 ETag / If-None-Match 条件验证。
            const response = await fetch(url, { cache: 'no-cache' });
            if (!response.ok) {
                if (level === 'latest') {
                    console.warn(`Could not load ${url}, will fall back to complete data.`);
                    return false;
                }
                throw new Error(`Could not load ${url}`);
            }

            const data = await response.json();
            ingestCategoryData(categoryId, data, level, categoryState, { sync: false });
            await applyRealtimeDataIfNeeded(config, state, { forceRefresh });
            if (categoryId === getCurrentCategoryId()) {
                onSync(categoryState);
            }

            if (!silent && level === 'complete' && categoryId === getCurrentCategoryId() && isDesktop) {
                onCompleteToast('已加载全部片单');
            }

            return true;
        } catch (error) {
            console.error(`Failed to load ${level} data for ${categoryId}:`, error);
            if (level === 'complete' && categoryId === getCurrentCategoryId() && !state.latestLoaded) {
                onError('加载数据失败或文件格式无效。');
            }
            return false;
        } finally {
            state[promiseKey] = null;
        }
    })();

    return state[promiseKey];
}

async function applyRealtimeDataIfNeeded(config, state, options = {}) {
    const { forceRefresh = false } = options;
    const enrichments = REALTIME_ENRICHMENTS.filter(
        (enrichment) => config.kind === enrichment.expectedKind && config[enrichment.urlKey]
    );
    if (enrichments.length === 0) {
        return;
    }

    for (const enrichment of enrichments) {
        const payload = await loadRealtimePayload(config[enrichment.urlKey], enrichment.label, enrichment.collectionKey, { forceRefresh });
        const rows = Array.isArray(payload?.[enrichment.collectionKey]) ? payload[enrichment.collectionKey] : [];
        if (rows.length === 0) {
            continue;
        }

        state.items = mergeRealtimeRowsIntoCatalogItems(state.items, rows, enrichment, payload.metadata || null);
    }
}

async function loadRealtimePayload(url, label, collectionKey, options = {}) {
    const { forceRefresh = false } = options;
    if (forceRefresh) {
        realtimePayloadCache.delete(url);
    }
    if (realtimePayloadCache.has(url)) {
        return realtimePayloadCache.get(url);
    }

    const payloadPromise = fetch(url, { cache: 'no-cache' })
        .then((response) => {
            if (!response.ok) {
                throw new Error(`Could not load ${url}`);
            }
            return response.json();
        })
        .then((payload) => {
            const rows = payload && typeof payload === 'object' ? payload[collectionKey] : null;
            if (!Array.isArray(rows) || rows.length === 0) {
                throw new Error(`Empty or invalid ${label} payload from ${url}`);
            }
            return payload;
        })
        .catch((error) => {
            console.warn(`${label} data skipped: ${error.message}`);
            // 失败、空数组或错结构时不缓存，且仅删除自身 Promise 避免误删新请求。
            if (realtimePayloadCache.get(url) === payloadPromise) {
                realtimePayloadCache.delete(url);
            }
            return null;
        });

    realtimePayloadCache.set(url, payloadPromise);
    return payloadPromise;
}

function mergeRealtimeRowsIntoCatalogItems(items, rows, enrichment, metadata) {
    const rowByTitleKey = new Map();
    rows.forEach((row) => {
        const titleKey = normalizeCatalogText(row?.[enrichment.titleKey]);
        if (titleKey && !rowByTitleKey.has(titleKey)) {
            rowByTitleKey.set(titleKey, row);
        }
    });

    return items.map((item) => {
        const titleKeys = [item.title, item.subtitle, ...(Array.isArray(item.aka) ? item.aka : [])]
            .map(normalizeCatalogText)
            .filter(Boolean);
        const row = titleKeys.map((key) => rowByTitleKey.get(key)).find(Boolean);
        return row ? { ...item, [enrichment.targetKey]: enrichment.normalize(row, metadata) } : item;
    });
}

/**
 * 解析并存储分类数据。
 * @param {string} categoryId
 * @param {object} data
 * @param {'latest'|'complete'} level
 * @param {Record<string, object>} categoryState
 * @param {object} [options]
 */
export function ingestCategoryData(categoryId, data, level, categoryState, options = {}) {
    const config = CATEGORY_CONFIG[categoryId];
    const state = categoryState[categoryId];
    const {
        sync = true,
        getCurrentCategoryId = () => categoryId,
        onSync = () => {}
    } = options;

    if (level === 'latest' && state.completeLoaded) {
        return;
    }

    const normalizedItems = normalizePayload(data, config);
    state.items = normalizedItems;
    state.updateDate = data.metadata && data.metadata.last_updated ? data.metadata.last_updated : '';
    state.latestLoaded = state.latestLoaded || level === 'latest';
    state.completeLoaded = state.completeLoaded || level === 'complete';

    if (sync && categoryId === getCurrentCategoryId()) {
        onSync(categoryState);
    }
}
