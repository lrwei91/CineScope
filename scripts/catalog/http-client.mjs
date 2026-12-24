const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_RETRY_DELAY_MS = 30000;

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
    if (headerValue === undefined || headerValue === null) return null;
    const text = String(headerValue).trim();
    if (!text) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
        const seconds = Number(text);
        if (!Number.isFinite(seconds) || seconds < 0) return null;
        return Math.min(Math.round(seconds * 1000), MAX_RETRY_DELAY_MS);
    }
    const parsedMs = Date.parse(text);
    if (!Number.isFinite(parsedMs)) return null;
    return Math.min(Math.max(0, parsedMs - nowMs), MAX_RETRY_DELAY_MS);
}

function defaultSleep(ms) {
    if (!ms || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createHttpClient({
    requestHeaders,
    timeoutMs,
    tmdbApiBase,
    tmdbApiKey,
    fetchImpl = fetch,
    maxAttempts = 3,
    retryBaseDelayMs = 1500,
    jitterRatio = 0.2,
    sleepImpl = defaultSleep,
    randomImpl = Math.random
}) {
    async function requestOnce(
        url,
        {
            headers = requestHeaders,
            responseType = 'json',
            errorPrefix = 'Request failed',
            errorTarget = String(url),
            redirect = 'follow'
        } = {}
    ) {
        const response = await fetchImpl(url, {
            headers,
            redirect,
            signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
        });
        if (responseType === 'raw' && redirect === 'manual' && REDIRECT_STATUS.has(response.status)) {
            return response;
        }
        if (!response.ok) {
            const error = new Error(`${errorPrefix} (${response.status}): ${errorTarget}`);
            error.status = response.status;
            const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
            if (retryAfterMs !== null) {
                error.retryAfterMs = retryAfterMs;
            }
            throw error;
        }
        if (responseType === 'raw') return response;
        if (responseType === 'text') return response.text();
        if (responseType === 'binary') return Buffer.from(await response.arrayBuffer());
        return response.json();
    }

    // 网络抖动（ECONNRESET、超时）与限流/网关错误重试；优先遵循上游 Retry-After。
    async function request(url, options = {}) {
        const attempts = Math.max(1, options.maxAttempts ?? maxAttempts);
        const baseDelay = options.retryBaseDelayMs ?? retryBaseDelayMs;
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await requestOnce(url, options);
            } catch (error) {
                const retryable = !error?.status || RETRYABLE_STATUS.has(error.status);
                if (!retryable || attempt >= attempts) {
                    throw error;
                }
                let delayMs;
                if (Number.isFinite(error?.retryAfterMs)) {
                    delayMs = error.retryAfterMs;
                } else {
                    const exponential = Math.min(baseDelay * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
                    const jitter = jitterRatio > 0 ? Math.round(exponential * jitterRatio * randomImpl()) : 0;
                    delayMs = Math.min(exponential + jitter, MAX_RETRY_DELAY_MS);
                }
                await sleepImpl(delayMs);
            }
        }
    }

    return {
        fetchJson(url, options = {}) {
            return request(url, options);
        },
        fetchBinary(url, options = {}) {
            return request(url, { ...options, responseType: 'binary' });
        },
        fetchRaw(url, options = {}) {
            return request(url, { ...options, responseType: 'raw' });
        },
        fetchHtml(url, options = {}) {
            return request(url, {
                ...options,
                headers: {
                    Referer: 'https://movie.douban.com/',
                    'User-Agent': requestHeaders['User-Agent'],
                    Accept: 'text/html,application/xhtml+xml'
                },
                responseType: 'text'
            });
        },
        async fetchTmdbJson(endpoint, params = {}) {
            if (!tmdbApiKey) throw new Error('TMDB_API_KEY is not set');
            const url = new URL(`${tmdbApiBase}${endpoint}`);
            url.searchParams.set('api_key', tmdbApiKey);
            for (const [key, value] of Object.entries(params)) {
                if (value !== undefined && value !== null && value !== '') {
                    url.searchParams.set(key, String(value));
                }
            }
            return request(url, {
                headers: {
                    Accept: 'application/json',
                    'User-Agent': requestHeaders['User-Agent']
                },
                errorPrefix: 'TMDB request failed',
                errorTarget: endpoint
            });
        }
    };
}
