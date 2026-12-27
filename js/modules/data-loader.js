/**
 * 数据加载模块
 * 负责分类 JSON 与猫眼实时榜单的网络获取、缓存、乱序代次防护与合并触发；不直接操作 DOM。
 */

import { CATEGORY_CONFIG } from './config.js?v=20261228a';
import {
    normalizeBoxOffice,
    normalizeCatalogText,
    normalizePayload,
    normalizeTrailerEmbedUrl,
    normalizeTrailerList,
    normalizeTvHeat,
    resolveTvPosterStatusLabel
} from './catalog-normalizer.js?v=20261228a';

// Re-export pure normalizers for backward-compatible test imports.
export {
    normalizeTrailerEmbedUrl, // exported for tests
    normalizeTrailerList, // exported for tests
    resolveTvPosterStatusLabel // exported for tests
};

const realtimePayloadCache = new Map();
const categoryGenerations = new WeakMap();

function getGeneration(state) {
    let record = categoryGenerations.get(state);
    if (!record) {
        record = { latest: 0, complete: 0 };
        categoryGenerations.set(state, record);
    }
    return record;
}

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
 * 创建首屏优先封面结算追踪器；替换旧 tracker 时迁移尚未触发的监听器，
 * 使已订阅 complete 调度的回调不会因豆瓣水合重渲染而丢失。
 * @param {{ settled?: boolean, drainListeners?: () => Array<() => void> } | null} [previous]
 */
export function createPrioritySettleTracker(previous = null) {
    const listeners = [];
    const tracker = {
        settled: false,
        settle() {
            if (tracker.settled) {
                return;
            }
            tracker.settled = true;
            listeners.splice(0).forEach((listener) => listener());
        },
        onSettled(listener) {
            if (tracker.settled) {
                listener();
                return;
            }
            listeners.push(listener);
        },
        drainListeners() {
            return listeners.splice(0);
        }
    };
    if (previous && !previous.settled && typeof previous.drainListeners === 'function') {
        previous.drainListeners().forEach((listener) => tracker.onSettled(listener));
    }
    return tracker;
}

/**
 * 创建可取消的 complete.json 延迟调度器：
 * 首屏优先封面全部结算后等空闲回调再加载；超时兜底强制加载；用户操作可 flush 立即加载。
 * @param {{
 *   timeoutMs?: number,
 *   load?: (payload: any, token: number) => void,
 *   setTimeout?: (handler: () => void, ms: number) => any,
 *   clearTimeout?: (id: any) => void,
 *   requestIdleCallback?: ((handler: () => void, options?: { timeout?: number }) => any) | null,
 *   cancelIdleCallback?: ((id: any) => void) | null
 * }} [options]
 */
export function createDeferredCompleteScheduler(options = {}) {
    const timeoutMs = options.timeoutMs ?? 4500;
    const load = options.load ?? (() => {});
    const setTimeoutFn = options.setTimeout ?? ((handler, ms) => setTimeout(handler, ms));
    const clearTimeoutFn = options.clearTimeout ?? ((id) => clearTimeout(id));
    const requestIdle =
        options.requestIdleCallback !== undefined
            ? options.requestIdleCallback
            : typeof globalThis.requestIdleCallback === 'function'
              ? globalThis.requestIdleCallback.bind(globalThis)
              : null;
    const cancelIdle =
        options.cancelIdleCallback !== undefined
            ? options.cancelIdleCallback
            : typeof globalThis.cancelIdleCallback === 'function'
              ? globalThis.cancelIdleCallback.bind(globalThis)
              : null;

    let pending = null;
    let tokenSequence = 0;

    const cleanup = (current) => {
        if (current.timer !== null) {
            clearTimeoutFn(current.timer);
            current.timer = null;
        }
        if (current.idleId !== null && cancelIdle) {
            cancelIdle(current.idleId);
            current.idleId = null;
        }
    };

    const finish = (current) => {
        if (pending !== current) {
            return;
        }
        pending = null;
        cleanup(current);
        load(current.payload, current.token);
    };

    const cancel = () => {
        if (!pending) {
            return;
        }
        cleanup(pending);
        pending = null;
    };

    const schedule = (payload) => {
        cancel();
        const token = ++tokenSequence;
        const current = {
            token,
            payload,
            settled: false,
            idleScheduled: false,
            timer: null,
            idleId: null
        };
        current.timer = setTimeoutFn(() => {
            if (pending === current) {
                current.timer = null;
                finish(current);
            }
        }, timeoutMs);
        pending = current;
        return token;
    };

    const markPrioritySettled = (token) => {
        if (!pending) {
            return;
        }
        if (token !== undefined && pending.token !== token) {
            return;
        }
        const current = pending;
        if (current.settled) {
            return;
        }
        current.settled = true;
        if (requestIdle) {
            if (!current.idleScheduled) {
                current.idleScheduled = true;
                current.idleId = requestIdle(
                    () => {
                        current.idleId = null;
                        if (pending === current) {
                            finish(current);
                        }
                    },
                    { timeout: timeoutMs }
                );
            }
        } else {
            finish(current);
        }
    };

    const flush = () => {
        if (!pending) {
            return;
        }
        finish(pending);
    };

    const isCurrent = (token) => Boolean(pending && pending.token === token);
    const isPending = () => Boolean(pending);

    return { schedule, markPrioritySettled, flush, cancel, isCurrent, isPending };
}

/**
 * 加载分类数据；通过请求代次避免乱序响应覆盖较新的 complete/强制刷新结果。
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
    if (state[promiseKey] && !forceRefresh) {
        return state[promiseKey];
    }

    const generation = getGeneration(state);
    if (level === 'complete') {
        generation.complete += 1;
    } else {
        generation.latest += 1;
    }
    const requestLatestGen = generation.latest;
    const requestCompleteGen = generation.complete;

    const isStaleRequest = () => {
        if (level === 'latest') {
            return Boolean(
                state.completeLoaded ||
                generation.latest !== requestLatestGen ||
                generation.complete !== requestCompleteGen
            );
        }
        return generation.complete !== requestCompleteGen;
    };

    const currentPromise = (async () => {
        try {
            const response = await fetch(url, { cache: 'no-cache' });
            if (!response.ok) {
                if (level === 'latest') {
                    console.warn(`Could not load ${url}, will fall back to complete data.`);
                    return false;
                }
                throw new Error(`Could not load ${url}`);
            }

            const data = await response.json();
            if (isStaleRequest()) {
                return false;
            }

            ingestCategoryData(categoryId, data, level, categoryState, { sync: false, invalidateInFlight: false });
            const baseItems = state.items;
            const enrichedItems = await applyRealtimeDataIfNeeded(baseItems, config, { forceRefresh });
            if (isStaleRequest() || state.items !== baseItems) {
                return false;
            }

            state.items = enrichedItems;
            if (categoryId === getCurrentCategoryId()) {
                onSync(categoryState);
            }

            if (!silent && level === 'complete' && categoryId === getCurrentCategoryId() && isDesktop) {
                onCompleteToast('已加载全部片单');
            }

            return true;
        } catch (error) {
            if (isStaleRequest()) {
                return false;
            }
            console.error(`Failed to load ${level} data for ${categoryId}:`, error);
            if (level === 'complete' && categoryId === getCurrentCategoryId() && !state.latestLoaded) {
                onError('加载数据失败或文件格式无效。');
            }
            return false;
        } finally {
            if (state[promiseKey] === currentPromise) {
                state[promiseKey] = null;
            }
        }
    })();

    state[promiseKey] = currentPromise;
    return currentPromise;
}

async function applyRealtimeDataIfNeeded(items, config, options = {}) {
    const { forceRefresh = false } = options;
    const enrichments = REALTIME_ENRICHMENTS.filter(
        (enrichment) => config.kind === enrichment.expectedKind && config[enrichment.urlKey]
    );
    if (enrichments.length === 0) {
        return items;
    }

    let nextItems = items;
    for (const enrichment of enrichments) {
        const payload = await loadRealtimePayload(config[enrichment.urlKey], enrichment, { forceRefresh });
        const rows = Array.isArray(payload?.[enrichment.collectionKey]) ? payload[enrichment.collectionKey] : [];
        if (rows.length === 0) {
            continue;
        }
        nextItems = mergeRealtimeRowsIntoCatalogItems(nextItems, rows, enrichment, payload.metadata || null);
    }
    return nextItems;
}

function hasValidRealtimeRow(rows, titleKey) {
    return Array.isArray(rows) && rows.some((row) => (
        row && typeof row === 'object' && Boolean(normalizeCatalogText(row[titleKey]))
    ));
}

async function loadRealtimePayload(url, enrichment, options = {}) {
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
            const rows = payload && typeof payload === 'object' ? payload[enrichment.collectionKey] : null;
            if (!hasValidRealtimeRow(rows, enrichment.titleKey)) {
                throw new Error(`Empty or invalid ${enrichment.label} payload from ${url}`);
            }
            return payload;
        })
        .catch((error) => {
            console.warn(`${enrichment.label} data skipped: ${error.message}`);
            // 失败、空数组或缺少有效标题行时不缓存，且仅删除自身 Promise 避免误删新请求。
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
        if (!row || typeof row !== 'object') {
            return;
        }
        const titleKey = normalizeCatalogText(row[enrichment.titleKey]);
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
        invalidateInFlight = true,
        getCurrentCategoryId = () => categoryId,
        onSync = () => {}
    } = options;

    if (level === 'latest' && state.completeLoaded) {
        return;
    }

    // 先完成 payload 校验与规范化，确认合法后再失效在途请求与替换状态，
    // 防止非法本地 JSON 导入抛错时意外取消正在进行的正常网络/猫眼加载。
    const normalizedItems = normalizePayload(data, config);

    if (invalidateInFlight) {
        const generation = getGeneration(state);
        generation.latest += 1;
        generation.complete += 1;
        state.latestPromise = null;
        state.completePromise = null;
    }

    state.items = normalizedItems;
    state.updateDate = data.metadata && data.metadata.last_updated ? data.metadata.last_updated : '';
    state.latestLoaded = state.latestLoaded || level === 'latest';
    state.completeLoaded = state.completeLoaded || level === 'complete';

    if (sync && categoryId === getCurrentCategoryId()) {
        onSync(categoryState);
    }
}
