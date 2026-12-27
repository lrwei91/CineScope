import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
    createDeferredCompleteScheduler,
    createPrioritySettleTracker
} from '../js/modules/data-loader.js';
import {
    applyPosterWithFallback,
    resolvePosterAvifThumbnail,
    resolvePosterThumbnail
} from '../js/modules/poster-url.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SW_SOURCE = await readFile(path.join(ROOT, 'sw.js'), 'utf8');

function createFetchResponse(bytes, contentType) {
    const headers = {
        get(name) {
            return name.toLowerCase() === 'content-type' ? contentType : null;
        }
    };
    const make = () => {
        let bodyUsed = false;
        return {
            ok: true,
            status: 200,
            type: 'basic',
            headers,
            get bodyUsed() {
                return bodyUsed;
            },
            clone() {
                if (bodyUsed) {
                    throw new TypeError('Response body is already used');
                }
                return make();
            },
            async arrayBuffer() {
                if (bodyUsed) {
                    throw new TypeError('Response body is already used');
                }
                bodyUsed = true;
                return bytes.slice().buffer;
            }
        };
    };
    return make();
}

function loadServiceWorker({ caches, fetchImpl } = {}) {
    const source = SW_SOURCE;
    const listeners = new Map();
    const self = {
        location: { origin: 'https://movie.lrwei91.cn' },
        addEventListener(type, handler) {
            listeners.set(type, handler);
        },
        skipWaiting: async () => {},
        clients: { claim: async () => {} }
    };
    const context = vm.createContext({
        self,
        URL,
        Promise,
        console,
        caches,
        fetch: fetchImpl
    });
    new vm.Script(source).runInContext(context);
    return { api: self.CineScopeCoverPerf, listeners };
}

test('service worker classifies cache-first routes and rejects non-cover or unsafe requests', () => {
    const { api } = loadServiceWorker();
    const origin = 'https://movie.lrwei91.cn';
    const classify = (url, extra = {}) => api.classifyRequest({ url, method: 'GET', origin, ...extra });

    assert.equal(classify(`${origin}/poster-thumbnails/v1/douban/tv_cn/1.jpg.jpg`), 'cache-first');
    assert.equal(classify(`${origin}/posters/douban/tv_cn/1.jpg`), 'cache-first');
    assert.equal(classify(`${origin}/json/tv_cn_latest.json`), 'network');
    assert.equal(classify(`${origin}/json/tv_cn_complete.json.gz`), 'network');
    assert.equal(classify(`${origin}/index.html`), 'network');
    assert.equal(classify(`${origin}/`), 'network');
    assert.equal(classify(`${origin}/sw.js`), 'network');
    assert.equal(classify(`${origin}/poster-thumbnails/../json/tv_cn_latest.json`), 'network');
    assert.equal(classify('https://other.example/posters/douban/tv_cn/1.jpg'), 'network');
    assert.equal(classify(`${origin}/poster-thumbnails/v1/douban/tv_cn/1.jpg.jpg`, { method: 'POST' }), 'network');
    assert.equal(classify(`${origin}/assets/illustrations/watchlist-tickets-v2.webp`), 'network');
});

test('service worker validates cacheable responses, trims FIFO overflow, and cleans only old cover caches', async () => {
    const deletedCaches = [];
    const { api } = loadServiceWorker({
        caches: {
            async keys() {
                return ['cinescope-cover-v0', 'cinescope-cover-v1', 'unrelated-cache'];
            },
            async delete(name) {
                deletedCaches.push(name);
                return true;
            }
        }
    });

    const imageResponse = {
        ok: true,
        status: 200,
        type: 'basic',
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/jpeg' : null) }
    };
    assert.equal(api.isCacheableResponse(imageResponse), true);
    assert.equal(api.isCacheableResponse({ ...imageResponse, ok: false, status: 404 }), false);
    assert.equal(api.isCacheableResponse({ ...imageResponse, status: 206 }), false, '206 partial must not be cached');
    assert.equal(api.isCacheableResponse({ ...imageResponse, type: 'opaque', status: 0, ok: false }), false);
    assert.equal(api.isCacheableResponse({ ...imageResponse, type: 'error', status: 200 }), false);
    assert.equal(api.isCacheableResponse({
        ...imageResponse,
        headers: { get: () => 'text/html' }
    }), false);

    const keys = Array.from({ length: 10 }, (_, index) => ({ url: `/poster-thumbnails/${index}.jpg` }));
    assert.deepEqual(Array.from(api.selectEntriesToEvict(keys, 6)), keys.slice(0, 4));
    assert.deepEqual(Array.from(api.selectEntriesToEvict(keys.slice(0, 4), 6)), []);
    assert.equal(api.shouldDeleteCache('cinescope-cover-v0'), true);
    assert.equal(api.shouldDeleteCache(api.COVER_CACHE_NAME), false);
    assert.equal(api.shouldDeleteCache('unrelated-cache'), false);

    await api.cleanupOldCaches();
    assert.deepEqual(deletedCaches, ['cinescope-cover-v0']);
});

test('service worker serves cached covers with zero network and skips caching non-image responses', async () => {
    const store = new Map();
    let fetchCalls = 0;
    const cache = {
        async match(request) {
            return store.get(request.url);
        },
        async put(request, response) {
            store.set(request.url, response);
        },
        async delete(request) {
            store.delete(request.url);
            return true;
        },
        async keys() {
            return [...store.keys()].map((url) => ({ url }));
        }
    };
    const { api } = loadServiceWorker({
        caches: {
            async open() {
                return cache;
            }
        },
        fetchImpl: async (request) => {
            fetchCalls += 1;
            const isHtml = String(request?.url || '').endsWith('.html');
            return {
                ok: true,
                status: 200,
                type: 'basic',
                headers: { get: () => (isHtml ? 'text/html' : 'image/avif') },
                clone() {
                    return { ...this };
                }
            };
        }
    });
    const tasks = [];
    const event = { waitUntil(task) { tasks.push(task); } };

    const request = { url: 'https://movie.lrwei91.cn/poster-thumbnails/v1/a.avif' };
    const first = await api.handleCoverRequest(request, event);
    assert.equal(first.status, 200);
    assert.equal(fetchCalls, 1);
    await Promise.all(tasks);
    assert.equal(store.size, 1);

    await api.handleCoverRequest(request, event);
    assert.equal(fetchCalls, 1, 'cached cover must not hit network');

    const nonImage = await api.handleCoverRequest({ url: 'https://movie.lrwei91.cn/posters/a.html' }, event);
    assert.equal(nonImage.status, 200);
    assert.equal(fetchCalls, 2);
    assert.equal(store.has('https://movie.lrwei91.cn/posters/a.html'), false);
});

test('service worker accepts AVIF octet-stream only with ftyp avif magic bytes and rejects HTML', async () => {
    const store = new Map();
    const cache = {
        async match(request) {
            return store.get(request.url);
        },
        async put(request, response) {
            store.set(request.url, response);
        },
        async delete(request) {
            store.delete(request.url);
            return true;
        },
        async keys() {
            return [...store.keys()].map((url) => ({ url }));
        }
    };
    const encoder = new TextEncoder();
    const avifBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0]);
    const avisBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73, 0, 0, 0, 0]);
    const htmlBytes = encoder.encode('<html><body>error</body></html>');
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const bodies = new Map([
        ['https://movie.lrwei91.cn/poster-thumbnails/v1/good.avif', avifBytes],
        ['https://movie.lrwei91.cn/poster-thumbnails/v1/avis.avif', avisBytes],
        ['https://movie.lrwei91.cn/poster-thumbnails/v1/html.avif', htmlBytes],
        ['https://movie.lrwei91.cn/poster-thumbnails/v1/good.jpg', jpegBytes]
    ]);
    const { api } = loadServiceWorker({
        caches: {
            async open() {
                return cache;
            }
        },
        fetchImpl: async (request) => {
            const url = request.url;
            const contentType = url.endsWith('.jpg') ? 'image/jpeg' : 'application/octet-stream';
            return createFetchResponse(bodies.get(url), contentType);
        }
    });
    const tasks = [];
    const event = { waitUntil(task) { tasks.push(task); } };

    assert.equal(api.hasAvifSignature(avifBytes), true);
    assert.equal(api.hasAvifSignature(avisBytes), true);
    assert.equal(api.hasAvifSignature(htmlBytes), false);
    assert.equal(api.isAvifThumbnailUrl('https://movie.lrwei91.cn/poster-thumbnails/v1/a.avif'), true);
    assert.equal(api.isAvifThumbnailUrl('https://movie.lrwei91.cn/posters/a.avif'), false);

    const goodResponse = await api.handleCoverRequest({ url: 'https://movie.lrwei91.cn/poster-thumbnails/v1/good.avif' }, event);
    assert.equal(goodResponse.bodyUsed, false);
    await goodResponse.arrayBuffer();
    assert.equal(goodResponse.bodyUsed, true);

    const avisResponse = await api.handleCoverRequest({ url: 'https://movie.lrwei91.cn/poster-thumbnails/v1/avis.avif' }, event);
    await avisResponse.arrayBuffer();

    const jpegResponse = await api.handleCoverRequest({ url: 'https://movie.lrwei91.cn/poster-thumbnails/v1/good.jpg' }, event);
    await jpegResponse.arrayBuffer();

    const htmlResponse = await api.handleCoverRequest({ url: 'https://movie.lrwei91.cn/poster-thumbnails/v1/html.avif' }, event);
    await htmlResponse.arrayBuffer();

    await Promise.all(tasks);
    assert.equal(store.has('https://movie.lrwei91.cn/poster-thumbnails/v1/good.avif'), true);
    assert.equal(store.has('https://movie.lrwei91.cn/poster-thumbnails/v1/avis.avif'), true);
    assert.equal(store.has('https://movie.lrwei91.cn/poster-thumbnails/v1/good.jpg'), true);
    assert.equal(store.has('https://movie.lrwei91.cn/poster-thumbnails/v1/html.avif'), false);
});

test('service worker returns cover immediately and performs cache writes via waitUntil without blocking', async () => {
    const store = new Map();
    let releasePut;
    let putStarted = false;
    const cache = {
        async match() {
            return undefined;
        },
        put(request, response) {
            putStarted = true;
            return new Promise((resolve) => {
                releasePut = () => {
                    store.set(request.url, response);
                    resolve();
                };
            });
        },
        async delete() {
            return true;
        },
        async keys() {
            return [];
        }
    };
    const { api } = loadServiceWorker({
        caches: {
            async open() {
                return cache;
            }
        },
        fetchImpl: async () => {
            const response = {
                ok: true,
                status: 200,
                type: 'basic',
                headers: { get: () => 'image/jpeg' }
            };
            response.clone = () => ({ ...response });
            return response;
        }
    });
    let waitTask = null;
    const event = { waitUntil(task) { waitTask = task; } };
    const response = await api.handleCoverRequest(
        { url: 'https://movie.lrwei91.cn/poster-thumbnails/v1/a.jpg' },
        event
    );
    assert.equal(response.status, 200);
    assert.equal(putStarted, true);
    assert.equal(store.size, 0, 'response must resolve before background cache write finishes');
    assert.ok(waitTask, 'cache write must be registered with event.waitUntil');
    releasePut();
    await waitTask;
    assert.equal(store.size, 1);
});

test('service worker coalesces concurrent trim scans', async () => {
    let keyScans = 0;
    let releaseScan;
    const cache = {
        async keys() {
            keyScans += 1;
            if (keyScans === 1) {
                await new Promise((resolve) => {
                    releaseScan = resolve;
                });
            }
            return [];
        },
        async delete() {
            return true;
        }
    };
    const { api } = loadServiceWorker();
    const first = api.scheduleTrimCoverCache(cache);
    const second = api.scheduleTrimCoverCache(cache);
    const third = api.scheduleTrimCoverCache(cache);
    assert.equal(first, second);
    assert.equal(second, third);
    releaseScan();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(keyScans, 2, 'concurrent trims should coalesce into one follow-up scan');
});

test('service worker waitUntil awaits trimCoverCache including queued follow-up scans', async () => {
    const store = new Map();
    let scanCount = 0;
    let releaseFirstScan;
    let resolveFirstScanStarted;
    const firstScanStarted = new Promise((resolve) => {
        resolveFirstScanStarted = resolve;
    });
    let putCount = 0;
    let resolveBothPuts;
    const bothPuts = new Promise((resolve) => {
        resolveBothPuts = resolve;
    });
    const cache = {
        async match() {
            return undefined;
        },
        async put(request, response) {
            store.set(request.url, response);
            putCount += 1;
            if (putCount === 2) {
                resolveBothPuts();
            }
        },
        async delete() {
            return true;
        },
        async keys() {
            scanCount += 1;
            if (scanCount === 1) {
                resolveFirstScanStarted();
                await new Promise((resolve) => {
                    releaseFirstScan = resolve;
                });
            }
            return [];
        }
    };
    const { api } = loadServiceWorker({
        caches: {
            async open() {
                return cache;
            }
        },
        fetchImpl: async () => createFetchResponse(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg')
    });
    const tasks = [];
    let resolvedTasks = 0;
    const event = {
        waitUntil(task) {
            tasks.push(task.then(() => {
                resolvedTasks += 1;
            }));
        }
    };
    const [firstResponse, secondResponse] = await Promise.all([
        api.handleCoverRequest({ url: 'https://movie.lrwei91.cn/poster-thumbnails/v1/a.jpg' }, event),
        api.handleCoverRequest({ url: 'https://movie.lrwei91.cn/poster-thumbnails/v1/b.jpg' }, event)
    ]);
    assert.equal(firstResponse.status, 200);
    assert.equal(secondResponse.status, 200);
    await firstScanStarted;
    await bothPuts;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(scanCount, 1);
    assert.equal(resolvedTasks, 0, 'waitUntil must stay pending while trim scan is in flight');

    releaseFirstScan();
    await Promise.all(tasks);
    assert.equal(scanCount, 2, 'queued follow-up trim must run before waitUntil resolves');
    assert.equal(resolvedTasks, 2);
});

test('priority settle tracker replacement migrates listeners and ignores stale DOM settlement', () => {
    const first = createPrioritySettleTracker();
    let migrated = 0;
    first.onSettled(() => {
        migrated += 1;
    });
    const second = createPrioritySettleTracker(first);

    first.settle();
    assert.equal(migrated, 0, 'stale DOM callbacks settling old tracker must not settle new tracker');
    second.settle();
    assert.equal(migrated, 1);
    second.settle();
    first.settle();
    assert.equal(migrated, 1);

    const third = createPrioritySettleTracker(second);
    let thirdFired = 0;
    third.onSettled(() => {
        thirdFired += 1;
    });
    second.settle();
    assert.equal(thirdFired, 0);
    third.settle();
    assert.equal(thirdFired, 1);
});

test('app wiring binds per-render tracker and flushes complete on mobile search tab', async () => {
    const source = await readFile(path.join(ROOT, 'app.js'), 'utf8');
    assert.match(source, /function replacePrioritySettleTracker\(\)/);
    assert.match(source, /const tracker = replacePrioritySettleTracker\(\)/);
    assert.match(source, /onPriorityPostersSettled: \(\) => tracker\.settle\(\)/);
    assert.match(
        source,
        /if \(view === 'search'\) \{[\s\S]*?flushDeferredComplete\(\);[\s\S]*?void ensureCategoryComplete\(state\.currentCategoryId\);/
    );
});

test('poster-url resolves AVIF thumbnails and falls back AVIF → JPEG → original → placeholder', () => {
    assert.equal(
        resolvePosterAvifThumbnail('posters/douban/tv_cn/1.jpg', 'v1'),
        '/poster-thumbnails/v1/douban/tv_cn/1.jpg.avif'
    );
    assert.equal(resolvePosterAvifThumbnail('https://example.com/a.jpg', 'v1'), null);
    assert.equal(
        resolvePosterThumbnail('posters/douban/tv_cn/1.jpg', 'v1'),
        '/poster-thumbnails/v1/douban/tv_cn/1.jpg.jpg'
    );

    const previousDocument = globalThis.document;
    globalThis.document = {
        documentElement: {
            dataset: { posterThumbnails: 'v1', posterAvif: 'v1' }
        }
    };
    try {
        const listeners = new Map();
        let onErrorCalls = 0;
        let onLoadCalls = 0;
        const img = {
            src: '',
            onerror: null,
            addEventListener(type, handler) {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type).add(handler);
            },
            removeEventListener(type, handler) {
                listeners.get(type)?.delete(handler);
            },
            dispatch(type) {
                for (const handler of [...(listeners.get(type) || [])]) handler({});
            }
        };
        applyPosterWithFallback(img, 'posters/douban/tv_cn/1.jpg', {
            fallbackToPlaceholder: true,
            onLoad: () => {
                onLoadCalls += 1;
            },
            onError: () => {
                onErrorCalls += 1;
            }
        });
        assert.equal(img.src, '/poster-thumbnails/v1/douban/tv_cn/1.jpg.avif');
        img.onerror();
        assert.equal(img.src, '/poster-thumbnails/v1/douban/tv_cn/1.jpg.jpg');
        img.onerror();
        assert.equal(img.src, 'posters/douban/tv_cn/1.jpg');
        img.onerror();
        assert.match(img.src, /^data:image\/svg\+xml/);
        assert.equal(onErrorCalls, 1);

        // 全链路失败回退占位图前必须解绑 onLoad，避免占位图加载触发假成功。
        assert.equal((listeners.get('load') || new Set()).size, 0);
        img.dispatch('load');
        assert.equal(onLoadCalls, 0);

        const okListeners = new Map();
        let okLoadCalls = 0;
        const okImg = {
            src: '',
            onerror: null,
            addEventListener(type, handler) {
                if (!okListeners.has(type)) okListeners.set(type, new Set());
                okListeners.get(type).add(handler);
            },
            removeEventListener(type, handler) {
                okListeners.get(type)?.delete(handler);
            },
            dispatch(type) {
                for (const handler of [...(okListeners.get(type) || [])]) handler({});
            }
        };
        applyPosterWithFallback(okImg, 'posters/douban/tv_cn/1.jpg', {
            onLoad: () => {
                okLoadCalls += 1;
            }
        });
        okImg.dispatch('load');
        assert.equal(okLoadCalls, 1);

        // 未启用 AVIF 时直接从 JPEG 缩略图开始回退。
        globalThis.document.documentElement.dataset.posterAvif = '';
        const jpegFirst = { src: '', onerror: null, addEventListener() {} };
        applyPosterWithFallback(jpegFirst, 'posters/douban/tv_cn/1.jpg', {});
        assert.equal(jpegFirst.src, '/poster-thumbnails/v1/douban/tv_cn/1.jpg.jpg');
        jpegFirst.onerror();
        assert.equal(jpegFirst.src, 'posters/douban/tv_cn/1.jpg');
    } finally {
        globalThis.document = previousDocument;
    }
});

test('deferred complete scheduler waits for priority posters plus idle, flushes, times out, and cancels', () => {
    const loaded = [];
    const timers = [];
    let timerSeq = 0;
    const idleQueue = [];
    let idleSeq = 0;

    const scheduler = createDeferredCompleteScheduler({
        timeoutMs: 4500,
        load: (payload, token) => loaded.push({ payload, token }),
        setTimeout: (handler, ms) => {
            const id = ++timerSeq;
            timers.push({ id, handler, ms, cleared: false });
            return id;
        },
        clearTimeout: (id) => {
            const timer = timers.find((entry) => entry.id === id);
            if (timer) timer.cleared = true;
        },
        requestIdleCallback: (handler) => {
            const id = ++idleSeq;
            idleQueue.push({ id, handler, cancelled: false });
            return id;
        },
        cancelIdleCallback: (id) => {
            const entry = idleQueue.find((item) => item.id === id);
            if (entry) entry.cancelled = true;
        }
    });

    const runIdle = () => {
        const pending = idleQueue.splice(0);
        pending.filter((entry) => !entry.cancelled).forEach((entry) => entry.handler());
    };
    const fireTimers = (ms) => {
        timers.filter((timer) => !timer.cleared && timer.ms === ms).forEach((timer) => {
            timer.cleared = true;
            timer.handler();
        });
    };

    const token = scheduler.schedule({ categoryId: 'tv_cn' });
    assert.equal(scheduler.isPending(), true);
    assert.equal(loaded.length, 0);

    scheduler.markPrioritySettled(token);
    assert.equal(loaded.length, 0, 'idle callback must still run before loading');
    assert.equal(idleQueue.length, 1);
    runIdle();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].payload.categoryId, 'tv_cn');
    assert.equal(scheduler.isPending(), false);

    // flush 立即加载并取消 idle/timer
    scheduler.schedule({ categoryId: 'tv_kr' });
    scheduler.flush();
    assert.equal(loaded.length, 2);
    assert.equal(loaded[1].payload.categoryId, 'tv_kr');
    assert.equal(scheduler.isPending(), false);

    // 安全超时兜底
    scheduler.schedule({ categoryId: 'tv_jp' });
    fireTimers(4500);
    assert.equal(loaded.length, 3);
    assert.equal(loaded[2].payload.categoryId, 'tv_jp');

    // cancel 后不加载
    scheduler.schedule({ categoryId: 'tv_us' });
    scheduler.cancel();
    fireTimers(4500);
    assert.equal(loaded.length, 3);

    // 过期 token 不触发当前延迟
    const latestToken = scheduler.schedule({ categoryId: 'movie_cn' });
    scheduler.markPrioritySettled(latestToken - 1);
    assert.equal(idleQueue.length, 0);
    scheduler.markPrioritySettled(latestToken);
    assert.equal(idleQueue.length, 1);
    scheduler.cancel();
});

test('deferred complete scheduler without idle callback loads immediately after posters settle', () => {
    const loaded = [];
    const scheduler = createDeferredCompleteScheduler({
        timeoutMs: 4500,
        load: (payload) => loaded.push(payload),
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestIdleCallback: null,
        cancelIdleCallback: null
    });
    const token = scheduler.schedule({ categoryId: 'tv_cn' });
    scheduler.markPrioritySettled(token);
    assert.equal(loaded.length, 1);
});

function createMockDom() {
    const images = [];
    const createElement = (tag) => {
        const listeners = new Map();
        const attrs = new Map();
        const classes = new Set();
        const el = {
            tagName: String(tag).toUpperCase(),
            children: [],
            dataset: {},
            style: { setProperty() {}, removeProperty() {} },
            hidden: false,
            loading: '',
            fetchPriority: '',
            decoding: '',
            referrerPolicy: '',
            alt: '',
            textContent: '',
            className: '',
            parentElement: null,
            complete: false,
            naturalWidth: 0,
            src: '',
            classList: {
                add: (...names) => names.forEach((name) => classes.add(name)),
                remove: (...names) => names.forEach((name) => classes.delete(name)),
                toggle: (name, force) => {
                    const next = force === undefined ? !classes.has(name) : Boolean(force);
                    if (next) classes.add(name);
                    else classes.delete(name);
                    return next;
                },
                contains: (name) => classes.has(name)
            },
            setAttribute(name, value) {
                attrs.set(name, String(value));
            },
            getAttribute(name) {
                return attrs.get(name) ?? null;
            },
            removeAttribute(name) {
                attrs.delete(name);
            },
            addEventListener(type, handler) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(handler);
            },
            removeEventListener(type, handler) {
                const list = listeners.get(type);
                if (!list) return;
                const index = list.indexOf(handler);
                if (index !== -1) list.splice(index, 1);
            },
            dispatch(type, event = {}) {
                for (const handler of [...(listeners.get(type) || [])]) {
                    handler({ target: el, preventDefault() {}, stopPropagation() {}, ...event });
                }
            },
            appendChild(child) {
                child.parentElement = el;
                el.children.push(child);
                return child;
            },
            append(...nodes) {
                nodes.forEach((node) => el.appendChild(node));
            },
            replaceChildren(...nodes) {
                el.children.length = 0;
                nodes.forEach((node) => el.appendChild(node));
            },
            remove() {
                if (!el.parentElement) return;
                const index = el.parentElement.children.indexOf(el);
                if (index !== -1) el.parentElement.children.splice(index, 1);
                el.parentElement = null;
            },
            querySelector() {
                return null;
            },
            focus() {},
            closest() {
                return null;
            }
        };
        if (tag === 'img') {
            images.push(el);
        }
        return el;
    };
    const document = {
        createElement,
        createTextNode(text) {
            return { nodeType: 3, textContent: text };
        },
        createDocumentFragment() {
            return createElement('#fragment');
        }
    };
    return { document, images };
}

function createItems(count) {
    return Array.from({ length: count }, (_, index) => ({
        id: index + 1,
        title: `测试剧 ${index + 1}`,
        posterPath: `posters/douban/tv_cn/${index + 1}.jpg`,
        date: '2026-12-01',
        genres: ['剧情']
    }));
}

test('renderer marks desktop first 12 posters eager (top 4 high) and settles callback once', async () => {
    const previousDocument = globalThis.document;
    const { document, images } = createMockDom();
    globalThis.document = document;
    try {
        const { appendItemsToContainer } = await import('../js/modules/renderer.js');
        const items = createItems(20);
        let settled = 0;
        appendItemsToContainer(
            items,
            document.createElement('div'),
            null,
            () => {},
            () => {},
            {
                isMobile: false,
                onPriorityPostersSettled: () => {
                    settled += 1;
                }
            }
        );
        assert.equal(images.length, 20);
        assert.equal(images.filter((img) => img.loading === 'eager').length, 12);
        assert.equal(images.filter((img) => img.fetchPriority === 'high').length, 4);
        for (let index = 0; index < 4; index += 1) {
            assert.equal(images[index].loading, 'eager');
            assert.equal(images[index].fetchPriority, 'high');
        }
        for (let index = 4; index < 12; index += 1) {
            assert.equal(images[index].loading, 'eager');
            assert.notEqual(images[index].fetchPriority, 'high');
        }
        for (let index = 12; index < 20; index += 1) {
            assert.equal(images[index].loading, 'lazy');
        }
        assert.equal(settled, 0, 'must wait for priority posters to settle');
        images.slice(0, 12).forEach((img) => img.dispatch('load'));
        assert.equal(settled, 1);
        images[0].dispatch('load');
        assert.equal(settled, 1, 'settlement callback must only fire once');
    } finally {
        globalThis.document = previousDocument;
    }
});

test('renderer uses 6 eager posters on mobile and settles immediately when no posters exist', async () => {
    const previousDocument = globalThis.document;
    const { document, images } = createMockDom();
    globalThis.document = document;
    try {
        const { appendItemsToContainer } = await import('../js/modules/renderer.js');
        let settled = 0;
        appendItemsToContainer(
            createItems(10),
            document.createElement('div'),
            null,
            () => {},
            () => {},
            {
                isMobile: true,
                onPriorityPostersSettled: () => {
                    settled += 1;
                }
            }
        );
        assert.equal(images.filter((img) => img.loading === 'eager').length, 6);
        assert.equal(images.filter((img) => img.fetchPriority === 'high').length, 4);

        let emptySettled = 0;
        const noPosterItems = createItems(3).map((item) => ({ ...item, posterPath: null }));
        appendItemsToContainer(
            noPosterItems,
            document.createElement('div'),
            null,
            () => {},
            () => {},
            {
                isMobile: false,
                onPriorityPostersSettled: () => {
                    emptySettled += 1;
                }
            }
        );
        assert.equal(emptySettled, 1);
    } finally {
        globalThis.document = previousDocument;
    }
});
