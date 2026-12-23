import { normalizeMatchTitle } from './catalog-fields.mjs';

const DEFAULT_MAOYAN_API_URL = 'https://60s.viki.moe/v2/maoyan/realtime/movie';
const DEFAULT_MAOYAN_TV_HEAT_API_URL = 'https://60s.viki.moe/v2/maoyan/realtime/web';
const DEFAULT_MAOYAN_REQUEST_TIMEOUT_MS = 10000;
const DEFAULT_USER_AGENT =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export function normalizeBoxOfficeTitle(value) {
    return normalizeMatchTitle(value);
}

function normalizeTvHeatTitle(value) {
    return normalizeMatchTitle(value);
}

function sanitizeSourceUrl(rawUrl) {
    const text = String(rawUrl || '').trim();
    if (!text) return '';
    try {
        const parsed = new URL(text);
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString();
    } catch {
        return text.replace(/\/\/[^/@]+@/, '//').split(/[?#]/, 1)[0];
    }
}

function safeIsoTimestamp(value, fallback = new Date().toISOString()) {
    if (value === undefined || value === null || value === '') return fallback;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return fallback;
    return date.toISOString();
}

function createTimeoutSignal(timeoutMs) {
    if (!timeoutMs || timeoutMs <= 0 || typeof AbortSignal?.timeout !== 'function') {
        return undefined;
    }
    return AbortSignal.timeout(timeoutMs);
}

async function fetchMaoyanApiData({
    apiUrl,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_MAOYAN_REQUEST_TIMEOUT_MS,
    label
}) {
    const response = await fetchImpl(apiUrl, {
        headers: {
            Accept: 'application/json',
            'User-Agent': DEFAULT_USER_AGENT
        },
        signal: createTimeoutSignal(timeoutMs)
    });
    if (!response.ok) {
        throw new Error(`Maoyan ${label} request failed (${response.status})`);
    }

    const payload = await response.json();
    const data = payload?.data;
    const rows = Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : [];
    if (Number(payload?.code) !== 200 || !Array.isArray(rows)) {
        throw new Error(payload?.message || `Maoyan ${label} response is invalid.`);
    }

    return { payload, data, rows };
}

export function normalizeBoxOfficeRows(rows, updatedAt = new Date().toISOString()) {
    if (!Array.isArray(rows)) {
        return [];
    }

    return rows
        .map((row, index) => {
            const movieName = String(row?.movieName || row?.movie_name || '').trim();
            const titleKey = normalizeBoxOfficeTitle(movieName);
            if (!movieName || !titleKey) {
                return null;
            }

            return {
                source: 'maoyan',
                updated_at: updatedAt,
                rank: normalizePositiveInteger(row.top ?? row.rank ?? index + 1),
                maoyan_movie_id: normalizePositiveInteger(row.movieId ?? row.movie_id),
                movie_name: movieName,
                release_info: stringifyValue(row.releaseInfo ?? row.release_info ?? row.releaseDay),
                real_time_box_office: stringifyValue(row.box_office_desc),
                cumulative_box_office: stringifyValue(row.sumBoxDesc ?? row.sum_box_desc),
                split_cumulative_box_office: stringifyValue(row.sumSplitBoxDesc ?? row.sum_split_box_desc),
                box_office_rate: stringifyValue(row.boxRate ?? row.box_office_rate),
                split_box_office_rate: stringifyValue(row.splitBoxRate ?? row.split_box_office_rate),
                show_count: normalizePositiveInteger(row.showCount ?? row.show_count),
                show_count_rate: stringifyValue(row.showCountRate ?? row.show_count_rate),
                seat_occupancy: stringifyValue(row.avgSeatView ?? row.avg_seat_view),
                avg_show_view: stringifyValue(row.avgShowView ?? row.avg_show_view),
                title_key: titleKey
            };
        })
        .filter(Boolean);
}

export function mergeBoxOfficeIntoMovies(movies, boxOfficeRows) {
    if (!Array.isArray(movies) || !Array.isArray(boxOfficeRows) || boxOfficeRows.length === 0) {
        return Array.isArray(movies) ? movies : [];
    }

    const rowByTitleKey = new Map();
    boxOfficeRows.forEach((row) => {
        const titleKey = row?.title_key || normalizeBoxOfficeTitle(row?.movie_name);
        if (titleKey && !rowByTitleKey.has(titleKey)) {
            rowByTitleKey.set(titleKey, row);
        }
    });

    return movies.map((movie) => {
        const row = findBoxOfficeRow(movie, rowByTitleKey);
        if (!row) {
            return movie;
        }

        const { title_key, ...boxOffice } = row;
        return {
            ...movie,
            box_office: boxOffice
        };
    });
}

export function createBoxOfficePayload(rows, options = {}) {
    const {
        updatedAt = new Date().toISOString(),
        sourceUrl = DEFAULT_MAOYAN_API_URL,
        status = 'ok',
        message = '',
        market = null
    } = options;
    const normalizedRows = normalizeBoxOfficeRows(rows, updatedAt);

    return {
        metadata: {
            last_updated: updatedAt,
            source: 'maoyan',
            source_url: sanitizeSourceUrl(sourceUrl),
            status,
            message,
            market,
            total_items: normalizedRows.length
        },
        movies: normalizedRows.map(({ title_key, ...row }) => row)
    };
}

export function createBoxOfficeFallbackPayload(cachedPayload, error, options = {}) {
    if (!cachedPayload?.metadata || !Array.isArray(cachedPayload.movies) || cachedPayload.movies.length === 0) {
        return null;
    }
    return {
        ...cachedPayload,
        metadata: {
            ...cachedPayload.metadata,
            source_url: sanitizeSourceUrl(
                options.sourceUrl || cachedPayload.metadata.source_url || DEFAULT_MAOYAN_API_URL
            ),
            status: 'stale_upstream',
            message: `上游猫眼票房接口暂时不可用：${error?.message || 'unknown upstream error'}；继续保留 ${cachedPayload.metadata.last_updated || 'unknown'} 快照。`
        }
    };
}

export async function fetchMaoyanBoxOfficePayload({
    apiUrl = DEFAULT_MAOYAN_API_URL,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_MAOYAN_REQUEST_TIMEOUT_MS
} = {}) {
    const { payload, data, rows } = await fetchMaoyanApiData({
        apiUrl,
        fetchImpl,
        timeoutMs,
        label: 'box office'
    });

    const updatedAt = safeIsoTimestamp(data?.updated_at);
    const market = data && !Array.isArray(data)
        ? {
              title: data.title || '',
              show_count_desc: data.show_count_desc || '',
              view_count_desc: data.view_count_desc || '',
              box_office: data.box_office || '',
              box_office_unit: data.box_office_unit || '',
              split_box_office: data.split_box_office || '',
              split_box_office_unit: data.split_box_office_unit || '',
              update_gap_second: data.update_gap_second || null,
              updated: data.updated || '',
              updated_at: data.updated_at || null
          }
        : null;

    const result = createBoxOfficePayload(rows, {
        sourceUrl: apiUrl,
        updatedAt,
        message: payload.message || '',
        market
    });
    if (result.movies.length === 0) {
        throw new Error('Maoyan box office response returned no valid rows.');
    }
    return result;
}

function findBoxOfficeRow(movie, rowByTitleKey) {
    const keys = [
        movie?.title,
        movie?.original_title,
        ...(Array.isArray(movie?.aka) ? movie.aka : [])
    ]
        .map(normalizeBoxOfficeTitle)
        .filter(Boolean);

    for (const key of keys) {
        const row = rowByTitleKey.get(key);
        if (row) {
            return row;
        }
    }

    return null;
}

function normalizePositiveInteger(value) {
    const numericValue = Number(value);
    return Number.isInteger(numericValue) && numericValue > 0 ? numericValue : null;
}

export function normalizeTvHeatRows(rows, updatedAt = new Date().toISOString()) {
    if (!Array.isArray(rows)) {
        return [];
    }

    return rows
        .map((row, index) => {
            const seriesName = String(row?.seriesName || row?.series_name || '').trim();
            const titleKey = normalizeTvHeatTitle(seriesName);
            if (!seriesName || !titleKey) {
                return null;
            }

            return {
                source: 'maoyan',
                updated_at: updatedAt,
                rank: normalizePositiveInteger(row.top ?? row.rank ?? index + 1),
                maoyan_series_id: normalizePositiveInteger(row.seriesId ?? row.series_id),
                series_name: seriesName,
                release_info: stringifyValue(row.releaseInfo ?? row.release_info),
                platform_desc: stringifyValue(row.platformDesc ?? row.platform_desc),
                curr_heat: stringifyValue(row.curr_heat ?? row.heat),
                curr_heat_desc: stringifyValue(row.curr_heat_desc),
                bar_value: typeof row.bar_value === 'number' ? row.bar_value : null,
                title_key: titleKey
            };
        })
        .filter(Boolean);
}

export function mergeTvHeatIntoCatalogItems(items, rows) {
    if (!Array.isArray(items) || !Array.isArray(rows) || rows.length === 0) {
        return Array.isArray(items) ? items : [];
    }

    const rowByTitleKey = new Map();
    rows.forEach((row) => {
        const titleKey = row?.title_key || normalizeTvHeatTitle(row?.series_name);
        if (titleKey && !rowByTitleKey.has(titleKey)) {
            rowByTitleKey.set(titleKey, row);
        }
    });

    return items.map((item) => {
        const row = findTvHeatRow(item, rowByTitleKey);
        if (!row) {
            return item;
        }

        const { title_key, ...heat } = row;
        return { ...item, tv_heat: heat };
    });
}

function findTvHeatRow(item, rowByTitleKey) {
    const keys = [
        item?.title,
        item?.original_title,
        ...(Array.isArray(item?.aka) ? item.aka : [])
    ]
        .map(normalizeTvHeatTitle)
        .filter(Boolean);

    for (const key of keys) {
        const row = rowByTitleKey.get(key);
        if (row) {
            return row;
        }
    }

    return null;
}

export function createTvHeatPayload(rows, options = {}) {
    const {
        updatedAt = new Date().toISOString(),
        sourceUrl = DEFAULT_MAOYAN_TV_HEAT_API_URL,
        status = 'ok',
        message = ''
    } = options;
    const normalizedRows = normalizeTvHeatRows(rows, updatedAt);

    return {
        metadata: {
            last_updated: updatedAt,
            source: 'maoyan',
            source_url: sanitizeSourceUrl(sourceUrl),
            status,
            message,
            total_items: normalizedRows.length
        },
        series: normalizedRows.map(({ title_key, ...row }) => row)
    };
}

export function isTvHeatPayloadShape(payload) {
    return Boolean(payload && payload.metadata && Array.isArray(payload.series));
}

export function createTvHeatFallbackPayload(cachedPayload, error, options = {}) {
    if (!isTvHeatPayloadShape(cachedPayload) || cachedPayload.series.length === 0) {
        return null;
    }

    const sourceUrl = sanitizeSourceUrl(
        options.sourceUrl || cachedPayload.metadata?.source_url || DEFAULT_MAOYAN_TV_HEAT_API_URL
    );
    const priorUpdatedAt = cachedPayload.metadata?.last_updated || 'unknown';
    const errorMessage = String(error?.message || 'unknown upstream error').trim();

    return {
        ...cachedPayload,
        metadata: {
            ...cachedPayload.metadata,
            source_url: sourceUrl,
            status: 'stale_upstream',
            message: `上游猫眼网播热度接口暂时不可用：${errorMessage}；继续保留 ${priorUpdatedAt} 快照。`
        }
    };
}

export async function fetchMaoyanTvHeatPayload({
    apiUrl = DEFAULT_MAOYAN_TV_HEAT_API_URL,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_MAOYAN_REQUEST_TIMEOUT_MS
} = {}) {
    const { payload, data, rows } = await fetchMaoyanApiData({
        apiUrl,
        fetchImpl,
        timeoutMs,
        label: 'TV heat'
    });

    const updatedAt = safeIsoTimestamp(data?.updated_at);
    const result = createTvHeatPayload(rows, {
        sourceUrl: apiUrl,
        updatedAt,
        message: payload.message || ''
    });
    if (result.series.length === 0) {
        throw new Error('Maoyan TV heat response returned no valid rows.');
    }
    return result;
}

function stringifyValue(value) {
    const text = String(value ?? '').trim();
    return text || null;
}
