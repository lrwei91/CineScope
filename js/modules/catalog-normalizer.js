/**
 * 目录数据规范化模块（纯函数，不依赖 DOM 或网络）
 * 负责 JSON 载荷解析、标准化、去重合并、预告片与猫眼实时指标规范化。
 */

import { VALID_GENRES } from './config.js?v=20261223a';
import { parseDateStringAsLocalDate } from './date-utils.js?v=20261223a';

/**
 * 构建 TMDB 搜索 URL
 * @param {string} title
 * @returns {string}
 */
function buildTmdbSearchUrl(title) {
    const query = encodeURIComponent(String(title || '').trim());
    return `https://www.themoviedb.org/search?query=${query}`;
}

/**
 * 标准化文本用于去重和实时榜单匹配比较。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeCatalogText(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[\s:：·•'".,，、!！?？\-—_()（）\[\]【】]/g, '')
        .trim();
}

/**
 * 从豆瓣链接中提取 subject ID。
 * @param {string|null|undefined} link
 * @returns {string|null}
 */
export function extractDoubanSubjectId(link) {
    const match = String(link || '').match(/subject\/(\d+)/);
    return match ? match[1] : null;
}

/**
 * 从实时榜单元数据提取快照状态字段，供 UI 标记过期数据。
 * @param {object|null|undefined} metadata
 * @param {string} fallbackUpdatedAt
 * @returns {{ stale: boolean, status: string, snapshotUpdatedAt: string, statusMessage: string }}
 */
export function extractRealtimeMeta(metadata, fallbackUpdatedAt = '') {
    const status = String(metadata?.status || '').trim();
    const snapshotUpdatedAt = String(metadata?.last_updated || fallbackUpdatedAt || '').trim();
    const statusMessage = String(metadata?.message || '').trim();
    return {
        stale: status === 'stale_upstream',
        status,
        snapshotUpdatedAt,
        statusMessage
    };
}

/**
 * 标准化数据载荷。
 * @param {object} data
 * @param {object} config
 * @returns {Array<object>}
 */
export function normalizePayload(data, config) {
    if (!data || typeof data !== 'object') {
        throw new Error('Data payload is not a valid object.');
    }

    if (config.kind === 'tv') {
        if (!Array.isArray(data.shows)) {
            throw new Error('TV payload must contain a "shows" array.');
        }
        const normalizedItems = dedupeCatalogItems('tv', normalizeTvItems(data.shows, config));
        return typeof config.itemFilter === 'function' ? normalizedItems.filter(config.itemFilter) : normalizedItems;
    }

    if (!Array.isArray(data.movies)) {
        throw new Error('Movie payload must contain a "movies" array.');
    }

    const normalizedItems = dedupeCatalogItems('movie', normalizeMovieItems(data.movies));
    return typeof config.itemFilter === 'function' ? normalizedItems.filter(config.itemFilter) : normalizedItems;
}

function normalizeTvItems(shows, config = {}) {
    const normalizedItems = [];
    shows.forEach((show) => {
        const seasons = Array.isArray(show.seasons) ? show.seasons : [];
        const title = buildLocalizedTitle(show.name, show.original_name);
        const genres = normalizeNameList(show.genres, { filterValid: true });
        const networks = normalizeNameList(show.networks);
        const tmdbId = typeof show.tmdb_id === 'number' ? show.tmdb_id : null;
        const trailers = normalizeTrailerList(show.trailers);

        seasons.forEach((season) => {
            if (!season.air_date) {
                return;
            }
            const dossierTitle = show.name || title;
            const dossierSubtitle =
                show.original_name && show.original_name !== show.name
                    ? show.original_name
                    : season.name || '';
            const dossierOverview = show.overview || season.overview || '';
            const dossierNetworks = normalizeNameList(show.networks);

            normalizedItems.push({
                kind: 'tv',
                categoryId: config.id || '',
                id: season.id || `${show.id}-${season.season_number}-${season.air_date}`,
                date: season.air_date,
                title,
                subtitle: season.name || '',
                posterPath: season.poster_path || show.poster_path || null,
                genres,
                networks,
                doubanRating: season.douban_rating || null,
                doubanLink: season.douban_link_google || null,
                doubanSubjectId: extractDoubanSubjectId(season.douban_link_google || null),
                doubanCollectionStatus: null,
                doubanVerified: Boolean(season.douban_link_verified),
                tmdbId,
                imdbId: show.imdb_id || null,
                tmdbUrl: tmdbId ? `https://www.themoviedb.org/tv/${tmdbId}` : null,
                tmdbSearchUrl: buildTmdbSearchUrl(title),
                imdbUrl: show.imdb_id ? `https://www.imdb.com/title/${show.imdb_id}/` : null,
                directors: normalizeNameList(show.directors),
                actors: normalizeNameList(show.actors),
                countries: normalizeStringList(show.countries),
                languages: normalizeStringList(show.languages),
                aka: normalizeStringList(show.aka),
                overview: show.overview || season.overview || '',
                trailers,
                primaryTrailer: trailers[0] || null,
                dossierTitle,
                dossierSubtitle,
                dossierOverview,
                dossierNetworks,
                posterStatusLabel: config.id === 'tv_cn' ? resolveTvPosterStatusLabel(show) : null,
                detailStatus: show.episodes_info || show.status || '',
                detailRuntime: show.number_of_episodes ? `${show.number_of_episodes} 集` : '',
                ratingCount: normalizeCount(show.rating_count),
                ratingStarCount: normalizeCount(show.rating_star_count)
            });
        });
    });
    return normalizedItems;
}

/**
 * 解析国产剧海报角标状态（仅在确定连载中时返回 '连载中'）。
 * @param {object} show
 * @param {Date} [referenceDate]
 * @returns {string|null}
 */
export function resolveTvPosterStatusLabel(show, referenceDate = new Date()) { // exported for tests
    if (!show || typeof show !== 'object') {
        return null;
    }

    const statusValue = String(show.status || '').trim();
    const episodesInfoValue = String(show.episodes_info || '').trim();
    const statusText = statusValue || episodesInfoValue;
    const normalizedStatusValue = statusValue.toLowerCase();
    const totalEpisodeCount = normalizeCount(show.number_of_episodes);
    const updatedEpisodeMatch = (episodesInfoValue || statusText).match(/更新至\s*(\d+)\s*集/);
    const updatedEpisodeCount = updatedEpisodeMatch ? Number(updatedEpisodeMatch[1]) : null;
    const lastAirDate = parseDateStringAsLocalDate(show.last_air_date || '');
    const hasValidReferenceDate = referenceDate instanceof Date && !Number.isNaN(referenceDate.getTime());
    const daysSinceLastAir = lastAirDate && !Number.isNaN(lastAirDate.getTime()) && hasValidReferenceDate
        ? computeDayDifference(lastAirDate, referenceDate)
        : null;
    const explicitEndedStatus = ['ended', 'canceled', 'cancelled'].includes(normalizedStatusValue);
    const explicitReturningStatus = normalizedStatusValue.includes('returning series');
    const endedByEpisodeText = /\d+\s*集全/.test(statusText);
    const endedByStaleUpdate = Boolean(
        updatedEpisodeCount &&
        totalEpisodeCount &&
        updatedEpisodeCount >= totalEpisodeCount &&
        daysSinceLastAir !== null &&
        daysSinceLastAir > 14
    );
    const endedByStaleReturningSeason = Boolean(
        daysSinceLastAir !== null &&
        daysSinceLastAir > 14 &&
        (explicitReturningStatus || show.in_production === true)
    );

    if (explicitEndedStatus || endedByEpisodeText || endedByStaleUpdate || endedByStaleReturningSeason) {
        return null;
    }

    if (
        statusText.includes('更新至') ||
        statusText.includes('连载中') ||
        statusText.includes('连載中') ||
        explicitReturningStatus ||
        normalizedStatusValue.includes('in production')
    ) {
        return '连载中';
    }

    if (show.in_production === true) {
        return '连载中';
    }

    return null;
}

function computeDayDifference(fromDate, toDate) {
    const millisecondsPerDay = 24 * 60 * 60 * 1000;
    return Math.floor((toDate.getTime() - fromDate.getTime()) / millisecondsPerDay);
}

function normalizeMovieItems(movies) {
    return movies.reduce((normalizedItems, movie) => {
        const releaseDate = movie.release_date || movie.air_date || movie.first_air_date;
        if (!releaseDate) {
            return normalizedItems;
        }

        const primaryTitle = movie.title || movie.name || movie.original_title || movie.original_name || '未命名';
        const originalTitle = movie.original_title || movie.original_name || primaryTitle;
        const tmdbId = typeof movie.tmdb_id === 'number' ? movie.tmdb_id : null;
        const trailers = normalizeTrailerList(movie.trailers);

        normalizedItems.push({
            kind: 'movie',
            categoryId: '',
            id: movie.id || `${primaryTitle}-${releaseDate}`,
            date: releaseDate,
            title: primaryTitle,
            subtitle: primaryTitle !== originalTitle ? originalTitle : '',
            posterPath: movie.poster_path || null,
            genres: normalizeNameList(movie.genres, { filterValid: true }),
            releaseWindows: normalizeReleaseWindows(movie.release_windows),
            boxOffice: normalizeBoxOffice(movie.box_office),
            networks: [],
            doubanRating: movie.douban_rating || null,
            doubanLink: movie.douban_link_google || null,
            doubanSubjectId: extractDoubanSubjectId(movie.douban_link_google || null),
            doubanCollectionStatus: null,
            doubanVerified: Boolean(movie.douban_link_verified),
            tmdbId,
            imdbId: movie.imdb_id || null,
            tmdbUrl: tmdbId ? `https://www.themoviedb.org/movie/${tmdbId}` : null,
            tmdbSearchUrl: buildTmdbSearchUrl(primaryTitle),
            imdbUrl: movie.imdb_id ? `https://www.imdb.com/title/${movie.imdb_id}/` : null,
            directors: normalizeNameList(movie.directors),
            actors: normalizeNameList(movie.actors),
            countries: normalizeStringList(movie.countries),
            languages: normalizeStringList(movie.languages),
            aka: normalizeStringList(movie.aka),
            overview: movie.overview || '',
            trailers,
            primaryTrailer: trailers[0] || null,
            dossierTitle: primaryTitle,
            dossierSubtitle: primaryTitle !== originalTitle ? originalTitle : '',
            dossierOverview: movie.overview || '',
            dossierNetworks: [],
            detailStatus: '',
            detailRuntime: buildMovieRuntime(movie.durations),
            ratingCount: normalizeCount(movie.rating_count),
            ratingStarCount: normalizeCount(movie.rating_star_count)
        });

        return normalizedItems;
    }, []);
}

function dedupeCatalogItems(kind, items) {
    const dedupedItems = [];
    const itemIndexByKey = new Map();

    items.forEach((item) => {
        const dedupeKey = createCatalogDedupeKey(kind, item);
        const existingIndex = itemIndexByKey.get(dedupeKey);

        if (existingIndex === undefined) {
            itemIndexByKey.set(dedupeKey, dedupedItems.length);
            dedupedItems.push(item);
            return;
        }

        dedupedItems[existingIndex] = mergeCatalogItems(dedupedItems[existingIndex], item);
    });

    return dedupedItems;
}

function createCatalogDedupeKey(kind, item) {
    const normalizedTitle = normalizeCatalogText(item.title || item.name || '');

    if (item.doubanSubjectId) {
        return `${kind}::douban::${item.doubanSubjectId}`;
    }
    if (item.tmdbId) {
        return `${kind}::tmdb::${item.tmdbId}`;
    }
    if (item.imdbId) {
        return `${kind}::imdb::${item.imdbId}`;
    }

    const normalizedSubtitle = normalizeCatalogText(item.subtitle || '');
    const date = item.date || '';

    if (kind === 'movie') {
        return `movie::${normalizedTitle}::${date.slice(0, 7)}`;
    }
    return `tv::${normalizedTitle}::${normalizedSubtitle}::${date}`;
}

function mergeCatalogItems(leftItem, rightItem) {
    const preferredItem = scoreCatalogItem(rightItem) > scoreCatalogItem(leftItem) ? rightItem : leftItem;
    const secondaryItem = preferredItem === rightItem ? leftItem : rightItem;
    const mergedTrailers = mergeTrailers(preferredItem.trailers, secondaryItem.trailers);

    return {
        ...secondaryItem,
        ...preferredItem,
        categoryId: preferredItem.categoryId || secondaryItem.categoryId || '',
        title: preferredItem.title || secondaryItem.title,
        subtitle: preferredItem.subtitle || secondaryItem.subtitle,
        posterPath: preferredItem.posterPath || secondaryItem.posterPath,
        doubanRating: preferredItem.doubanRating || secondaryItem.doubanRating,
        doubanLink: preferredItem.doubanLink || secondaryItem.doubanLink,
        doubanVerified: preferredItem.doubanVerified || secondaryItem.doubanVerified,
        tmdbUrl: preferredItem.tmdbUrl || secondaryItem.tmdbUrl,
        imdbUrl: preferredItem.imdbUrl || secondaryItem.imdbUrl,
        genres: mergeUniqueStrings(preferredItem.genres, secondaryItem.genres),
        releaseWindows: mergeReleaseWindows(preferredItem.releaseWindows, secondaryItem.releaseWindows),
        boxOffice: preferredItem.boxOffice || secondaryItem.boxOffice || null,
        networks: mergeUniqueStrings(preferredItem.networks, secondaryItem.networks),
        directors: mergeUniqueStrings(preferredItem.directors, secondaryItem.directors),
        actors: mergeUniqueStrings(preferredItem.actors, secondaryItem.actors),
        countries: mergeUniqueStrings(preferredItem.countries, secondaryItem.countries),
        languages: mergeUniqueStrings(preferredItem.languages, secondaryItem.languages),
        aka: mergeUniqueStrings(preferredItem.aka, secondaryItem.aka),
        overview: preferredItem.overview || secondaryItem.overview || '',
        trailers: mergedTrailers,
        primaryTrailer: mergedTrailers[0] || null,
        dossierTitle: preferredItem.dossierTitle || secondaryItem.dossierTitle || preferredItem.title || secondaryItem.title,
        dossierSubtitle: preferredItem.dossierSubtitle || secondaryItem.dossierSubtitle || preferredItem.subtitle || secondaryItem.subtitle,
        dossierOverview: preferredItem.dossierOverview || secondaryItem.dossierOverview || preferredItem.overview || secondaryItem.overview || '',
        dossierNetworks: mergeUniqueStrings(preferredItem.dossierNetworks, secondaryItem.dossierNetworks),
        posterStatusLabel: preferredItem.posterStatusLabel || secondaryItem.posterStatusLabel || null,
        detailStatus: preferredItem.detailStatus || secondaryItem.detailStatus || '',
        detailRuntime: preferredItem.detailRuntime || secondaryItem.detailRuntime || '',
        ratingCount: preferredItem.ratingCount || secondaryItem.ratingCount || null,
        ratingStarCount: preferredItem.ratingStarCount || secondaryItem.ratingStarCount || null
    };
}

function scoreCatalogItem(item) {
    let score = 0;
    if (item.doubanVerified) score += 4;
    if (item.doubanRating) score += 3;
    if (item.doubanLink) score += 2;
    if (item.tmdbUrl) score += 1;
    if (item.imdbUrl) score += 1;
    if (item.posterPath) score += 1;
    if (item.subtitle) score += 1;
    score += (item.genres || []).length * 0.1;
    score += (item.networks || []).length * 0.1;
    return score;
}

function mergeUniqueStrings(primaryList = [], secondaryList = []) {
    return [...new Set([...(primaryList || []), ...(secondaryList || [])].filter(Boolean))];
}

function mergeReleaseWindows(primaryList = [], secondaryList = []) {
    const seen = new Set();
    return [...(primaryList || []), ...(secondaryList || [])].filter((windowItem) => {
        if (!windowItem?.id || seen.has(windowItem.id)) {
            return false;
        }
        seen.add(windowItem.id);
        return true;
    });
}

function mergeTrailers(primaryList = [], secondaryList = []) {
    const dedupedTrailers = new Map();

    [...(primaryList || []), ...(secondaryList || [])]
        .map((trailer) => normalizeSingleTrailer(trailer))
        .filter(Boolean)
        .forEach((trailer) => {
            const trailerKey = trailer.bvid || trailer.url || `${trailer.title}-${trailer.publishedAt}`;
            if (!trailerKey || dedupedTrailers.has(trailerKey)) {
                return;
            }
            dedupedTrailers.set(trailerKey, trailer);
        });

    return [...dedupedTrailers.values()];
}

function normalizeNameList(list, options = {}) {
    const { filterValid = false } = options;
    if (!Array.isArray(list)) {
        return [];
    }
    const result = list
        .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item.name === 'string') return item.name.trim();
            return '';
        })
        .filter(Boolean);

    if (filterValid && VALID_GENRES.size > 0) {
        return result.filter((name) => VALID_GENRES.has(name));
    }

    return result;
}

function normalizeStringList(list) {
    if (!Array.isArray(list)) {
        return [];
    }
    return list.map((item) => String(item || '').trim()).filter(Boolean);
}

function normalizeReleaseWindows(list) {
    if (!Array.isArray(list)) {
        return [];
    }
    return list
        .map((item) => ({
            id: String(item?.id || '').trim(),
            label: String(item?.label || '').trim()
        }))
        .filter((item) => item.id && item.label);
}

/**
 * 标准化预告片列表，过滤空标题或无有效标识的脏条目。
 * @param {Array<object>} list
 * @returns {Array<object>}
 */
export function normalizeTrailerList(list) { // exported for tests
    if (!Array.isArray(list)) {
        return [];
    }

    return list
        .map((item) => normalizeSingleTrailer(item))
        .filter(Boolean);
}

function normalizeSingleTrailer(item) {
    if (!item || typeof item !== 'object') {
        return null;
    }

    const title = String(item.title || '').replace(/<[^>]*>/g, '').trim();
    const bvid = String(item.bvid || '').trim();
    const url = String(item.url || '').trim();
    const embedUrl = normalizeTrailerEmbedUrl(item.embedUrl || item.embed_url || '', bvid);
    if (!title || (!bvid && !url)) {
        return null;
    }

    return {
        source: String(item.source || 'bilibili').trim() || 'bilibili',
        title,
        bvid,
        url,
        embedUrl,
        cover: String(item.cover || '').trim(),
        publishedAt: String(item.publishedAt || item.published_at || '').trim()
    };
}

/**
 * 标准化 B 站嵌入播放地址；对畸形 URL 做异常兜底避免单条数据阻塞整个分类。
 * @param {string} value
 * @param {string} [bvid]
 * @returns {string}
 */
export function normalizeTrailerEmbedUrl(value, bvid = '') { // exported for tests
    const rawUrl = String(value || '').trim();
    const rawBvid = String(bvid || '').trim();

    if (!rawUrl && !rawBvid) {
        return '';
    }

    let url;
    try {
        url = rawUrl
            ? new URL(rawUrl, 'https://player.bilibili.com')
            : new URL('https://player.bilibili.com/player.html');
    } catch {
        if (!rawBvid) {
            return '';
        }
        url = new URL('https://player.bilibili.com/player.html');
    }

    if (rawBvid && !url.searchParams.get('bvid')) {
        url.searchParams.set('bvid', rawBvid);
    }
    if (!url.searchParams.get('page')) {
        url.searchParams.set('page', '1');
    }

    url.searchParams.set('qn', '64');
    url.searchParams.set('high_quality', '1');

    return url.toString();
}

/**
 * 标准化猫眼票房条目并透传快照是否过期元数据。
 * @param {object|null|undefined} value
 * @param {object|null|undefined} [metadata]
 * @returns {object|null}
 */
export function normalizeBoxOffice(value, metadata = null) {
    if (!value || typeof value !== 'object') {
        return null;
    }

    const updatedAt = String(value.updated_at || '');
    const meta = extractRealtimeMeta(metadata, updatedAt);

    return {
        source: String(value.source || 'maoyan'),
        updatedAt,
        rank: normalizeCount(value.rank),
        maoyanMovieId: normalizeCount(value.maoyan_movie_id),
        movieName: String(value.movie_name || '').trim(),
        releaseInfo: String(value.release_info || value.release_day || '').trim(),
        realTimeBoxOffice: String(value.real_time_box_office || '').trim(),
        cumulativeBoxOffice: String(value.cumulative_box_office || '').trim(),
        splitCumulativeBoxOffice: String(value.split_cumulative_box_office || '').trim(),
        boxOfficeRate: String(value.box_office_rate || '').trim(),
        splitBoxOfficeRate: String(value.split_box_office_rate || '').trim(),
        showCount: normalizeCount(value.show_count),
        showCountRate: String(value.show_count_rate || '').trim(),
        seatOccupancy: String(value.seat_occupancy || '').trim(),
        avgShowView: String(value.avg_show_view || '').trim(),
        stale: meta.stale,
        snapshotUpdatedAt: meta.snapshotUpdatedAt,
        statusMessage: meta.statusMessage
    };
}

/**
 * 标准化猫眼网播热度条目并透传快照是否过期元数据。
 * @param {object|null|undefined} value
 * @param {object|null|undefined} [metadata]
 * @returns {object|null}
 */
export function normalizeTvHeat(value, metadata = null) {
    if (!value || typeof value !== 'object') {
        return null;
    }

    const updatedAt = String(value.updated_at || '');
    const meta = extractRealtimeMeta(metadata, updatedAt);

    return {
        source: String(value.source || 'maoyan'),
        updatedAt,
        rank: normalizeCount(value.rank),
        maoyanSeriesId: normalizeCount(value.maoyan_series_id),
        seriesName: String(value.series_name || '').trim(),
        releaseInfo: String(value.release_info || '').trim(),
        platformDesc: String(value.platform_desc || '').trim(),
        currHeat: String(value.curr_heat || '').trim(),
        currHeatDesc: String(value.curr_heat_desc || '').trim(),
        barValue: typeof value.bar_value === 'number' ? value.bar_value : null,
        stale: meta.stale,
        snapshotUpdatedAt: meta.snapshotUpdatedAt,
        statusMessage: meta.statusMessage
    };
}

function normalizeCount(value) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) && numericValue > 0 ? numericValue : null;
}

function buildMovieRuntime(durations) {
    const values = normalizeStringList(durations);
    return values[0] || '';
}

function buildLocalizedTitle(name, originalName) {
    if (!name && !originalName) return '未命名';
    if (!name) return originalName;
    if (!originalName || name === originalName) return name;
    return `${name} (${originalName})`;
}
