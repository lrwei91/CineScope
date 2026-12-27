/**
 * CineScope Service Worker
 * 仅对同源封面资源（/poster-thumbnails/、/posters/）做 Cache-First 持久化缓存；
 * JSON、HTML、sw.js 自身与跨域请求保持网络新鲜策略，不干扰现有缓存头。
 *
 * 纯策略函数挂在 self.CineScopeCoverPerf 上，便于离线单测；本文件保持 classic script，
 * 不使用 ES module export，避免浏览器解析失败。
 */

const COVER_CACHE_PREFIX = 'cinescope-cover-';
const COVER_CACHE_VERSION = 'v1';
const COVER_CACHE_NAME = `${COVER_CACHE_PREFIX}${COVER_CACHE_VERSION}`;
const MAX_COVER_CACHE_ENTRIES = 600;
const CACHE_FIRST_PATH_PREFIXES = ['/poster-thumbnails/', '/posters/'];

function normalizeUrl(url, base) {
    try {
        return new URL(url, base || 'https://cinescope.invalid/');
    } catch {
        return null;
    }
}

/**
 * 判定请求策略：仅 GET 同源封面资源走 cache-first，其余一律 network。
 * @param {{ url?: string, method?: string, origin?: string }} request
 * @returns {'cache-first'|'network'}
 */
function classifyRequest(request) {
    const method = String(request?.method || 'GET').toUpperCase();
    if (method !== 'GET') {
        return 'network';
    }
    const parsed = normalizeUrl(request?.url);
    if (!parsed) {
        return 'network';
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return 'network';
    }
    if (request?.origin && parsed.origin !== request.origin) {
        return 'network';
    }
    const pathname = parsed.pathname;
    if (
        pathname === '/sw.js' ||
        pathname === '/' ||
        pathname === '/index.html' ||
        pathname.startsWith('/json/')
    ) {
        return 'network';
    }
    return CACHE_FIRST_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))
        ? 'cache-first'
        : 'network';
}

function isAvifThumbnailUrl(url) {
    const parsed = normalizeUrl(url);
    return Boolean(
        parsed &&
        parsed.pathname.startsWith('/poster-thumbnails/') &&
        /\.avif$/i.test(parsed.pathname)
    );
}

function getContentType(response) {
    const headers = response?.headers;
    const raw = typeof headers?.get === 'function' ? headers.get('content-type') : '';
    return String(raw || '').split(';')[0].trim().toLowerCase();
}

/**
 * 仅缓存完整成功的 200 响应，拒绝 206/opaque/error 响应。
 * 对 Nginx < 1.25.1 的 AVIF 缩略图可能返回 application/octet-stream（或空），
 * 此处先放行到异步写缓存路径，再用 ISO BMFF ftyp/avif 魔数二次校验。
 * @param {Response} response
 * @param {string} [requestUrl]
 * @returns {boolean}
 */
function isCacheableResponse(response, requestUrl) {
    if (!response) {
        return false;
    }
    if (
        response.type === 'opaque' ||
        response.type === 'opaqueredirect' ||
        response.type === 'error'
    ) {
        return false;
    }
    if (response.status !== 200 || response.ok === false) {
        return false;
    }
    const contentType = getContentType(response);
    if (contentType.startsWith('image/')) {
        return true;
    }
    if (contentType === '' || contentType === 'application/octet-stream') {
        return Boolean(requestUrl && isAvifThumbnailUrl(requestUrl));
    }
    return false;
}

/**
 * 校验前 12 字节是否包含 ISO BMFF ftyp + avif/avis 主品牌签名。
 * @param {ArrayBuffer|Uint8Array} input
 * @returns {boolean}
 */
function hasAvifSignature(input) {
    let bytes;
    try {
        bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    } catch {
        return false;
    }
    if (!bytes || bytes.length < 12) {
        return false;
    }
    const tag = (start) =>
        String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]);
    return tag(4) === 'ftyp' && (tag(8) === 'avif' || tag(8) === 'avis');
}

/**
 * 按 FIFO 顺序计算需要淘汰的旧条目（缓存 keys 顺序即写入顺序）。
 * @param {Array<Request|string>} keys
 * @param {number} [maxEntries]
 * @returns {Array<Request|string>}
 */
function selectEntriesToEvict(keys, maxEntries = MAX_COVER_CACHE_ENTRIES) {
    if (!Array.isArray(keys)) {
        return [];
    }
    const limit = Math.max(0, Number.isFinite(maxEntries) ? maxEntries : MAX_COVER_CACHE_ENTRIES);
    if (keys.length <= limit) {
        return [];
    }
    return keys.slice(0, keys.length - limit);
}

/**
 * 仅清理本 Service Worker 管理的旧版本封面缓存。
 * @param {string} cacheName
 * @param {string} [currentName]
 * @returns {boolean}
 */
function shouldDeleteCache(cacheName, currentName = COVER_CACHE_NAME) {
    return (
        typeof cacheName === 'string' &&
        cacheName.startsWith(COVER_CACHE_PREFIX) &&
        cacheName !== currentName
    );
}

async function trimCoverCache(cache, maxEntries = MAX_COVER_CACHE_ENTRIES) {
    const keys = await cache.keys();
    const evicted = selectEntriesToEvict(keys, maxEntries);
    await Promise.all(evicted.map((key) => cache.delete(key)));
    return evicted.length;
}

let trimInFlight = null;
let trimQueued = false;

/**
 * 合并并发写入触发的裁剪扫描，避免首屏 12 张封面同时重复扫描 600 个 key。
 * @param {Cache} cache
 * @param {number} [maxEntries]
 */
function scheduleTrimCoverCache(cache, maxEntries = MAX_COVER_CACHE_ENTRIES) {
    if (trimInFlight) {
        trimQueued = true;
        return trimInFlight;
    }
    trimInFlight = (async () => {
        try {
            do {
                trimQueued = false;
                await trimCoverCache(cache, maxEntries);
            } while (trimQueued);
        } catch {
            // 裁剪失败不能影响已返回给浏览器的响应。
        } finally {
            trimInFlight = null;
        }
    })();
    return trimInFlight;
}

async function cacheCoverResponse(cache, request, response) {
    try {
        if (!isCacheableResponse(response, request?.url)) {
            return false;
        }
        const contentType = getContentType(response);
        if (!contentType.startsWith('image/')) {
            // 兼容 Nginx 返回 application/octet-stream/空的 AVIF，必须在 await 前同步克隆嗅探副本，
            // 校验前 12 字节魔数防 HTML 错误页污染；通过后直接缓存传入的专用副本。
            const sniffCopy = response.clone();
            const buffer = await sniffCopy.arrayBuffer();
            if (!hasAvifSignature(new Uint8Array(buffer))) {
                return false;
            }
        }
        await cache.put(request, response);
        await scheduleTrimCoverCache(cache);
        return true;
    } catch {
        return false;
    }
}

async function handleCoverRequest(request, event) {
    // event.waitUntil 必须在 fetch 事件派发期间同步调用；先注册任务，再异步决定是否写缓存。
    let resolveTask = null;
    if (event && typeof event.waitUntil === 'function') {
        const task = new Promise((resolve) => {
            resolveTask = resolve;
        });
        event.waitUntil(task);
    }
    const finishTask = (work = null) => {
        if (!resolveTask) {
            if (work && typeof work.catch === 'function') {
                work.catch(() => {});
            }
            return;
        }
        const done = resolveTask;
        resolveTask = null;
        if (work && typeof work.then === 'function') {
            work.then(() => done(), () => done());
        } else {
            done();
        }
    };

    let cache = null;
    try {
        try {
            cache = await caches.open(COVER_CACHE_NAME);
            const cached = await cache.match(request);
            if (cached) {
                finishTask();
                return cached;
            }
        } catch {
            cache = null;
        }
        const response = await fetch(request);
        if (cache && isCacheableResponse(response, request?.url)) {
            // 在返回浏览器前同步克隆专用副本，避免原始 response 被消费后二次 clone 抛 TypeError。
            finishTask(cacheCoverResponse(cache, request, response.clone()));
        } else {
            finishTask();
        }
        return response;
    } catch (error) {
        finishTask();
        throw error;
    }
}

async function cleanupOldCaches() {
    const names = await caches.keys();
    await Promise.all(
        names
            .filter((name) => shouldDeleteCache(name))
            .map((name) => caches.delete(name))
    );
}

const coverPerfApi = {
    COVER_CACHE_PREFIX,
    COVER_CACHE_VERSION,
    COVER_CACHE_NAME,
    MAX_COVER_CACHE_ENTRIES,
    classifyRequest,
    isAvifThumbnailUrl,
    isCacheableResponse,
    hasAvifSignature,
    selectEntriesToEvict,
    shouldDeleteCache,
    trimCoverCache,
    scheduleTrimCoverCache,
    cacheCoverResponse,
    handleCoverRequest,
    cleanupOldCaches
};

if (typeof self !== 'undefined') {
    self.CineScopeCoverPerf = coverPerfApi;

    if (typeof self.addEventListener === 'function') {
        self.addEventListener('install', (event) => {
            event?.waitUntil?.(Promise.resolve(self.skipWaiting?.()));
        });

        self.addEventListener('activate', (event) => {
            event?.waitUntil?.(
                (async () => {
                    await cleanupOldCaches();
                    await self.clients?.claim?.();
                })()
            );
        });

        self.addEventListener('fetch', (event) => {
            const request = event?.request;
            if (!request) {
                return;
            }
            const decision = classifyRequest({
                url: request.url,
                method: request.method,
                origin: self.location?.origin
            });
            if (decision !== 'cache-first') {
                return;
            }
            event.respondWith(handleCoverRequest(request, event));
        });
    }
}
