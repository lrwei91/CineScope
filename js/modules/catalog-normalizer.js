/**
 * 目录数据规范化模块（纯函数，不依赖 DOM 或网络）
 * 负责 JSON 载荷解析、标准化、去重合并、豆瓣同源校验、预告片白名单与猫眼快照元数据规范化。
 */

import { VALID_GENRES } from './config.js?v=20261223a';
import { parseDateStringAsLocalDate } from './date-utils.js?v=20261223a';

const ALLOWED_TRAILER_PLAYER_HOSTS = new Set(['player.bilibili.com']);
const ALLOWED_TRAILER_PAGE_HOSTS = new Set(['www.bilibili.com', 'm.bilibili.com', 'b23.tv']);
const VALID_BVID_PATTERN = /^BV[0-9A-Za-z]{6,}$/;
const VALID_AID_PATTERN = /^\d+$/;
const VIDEO_PATH_BVID_PATTERN = /^\/video\/(BV[0-9A-Za-z]{6,})\/?$/i;
const VIDEO_PATH_AV_PATTERN = /^\/video\/av\d+\/?$/i;
const SHORT_LINK_PATH_PATTERN = /^\/[0-9A-Za-z_-]{4,}\/?$/;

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
 * 严格从标准 HTTPS 豆瓣详情 URL 提取 subject ID：
 * 仅允许默认端口的 https://movie.douban.com/subject/<digits>/? 或 https://m.douban.com/movie/subject/<digits>/?。
 * @param {string|null|undefined} link
 * @returns {string|null}
 */
export function extractDoubanSubjectId(link) {
    const raw = String(link || '').trim();
    if (!raw) {
        return null;
    }
    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.username || parsed.password) {
        return null;
    }
    if (parsed.hostname === 'movie.douban.com') {
        const match = parsed.pathname.match(/^\/subject\/(\d+)\/?$/);
        return match ? match[1] : null;
    }
    if (parsed.hostname === 'm.douban.com') {
        const match = parsed.pathname.match(/^\/movie\/subject\/(\d+)\/?$/);
        return match ? match[1] : null;
    }
    return null;
}

/**
 * 从实时榜单元数据或内嵌历史快照提取状态信息，供 UI 标记过期数据。
 * 未传独立榜单元数据时（内嵌 box_office / tv_heat），一律视作历史快照。
 * @param {object|null|undefined} metadata
 * @param {string} fallbackUpdatedAt
 * @returns {{ stale: boolean, status: string, snapshotUpdatedAt: string, statusMessage: string, sourceKind: 'realtime'|'stale'|'embedded' }}
 */
function extractRealtimeMeta(metadata, fallbackUpdatedAt = '') {
    if (!metadata || typeof metadata !== 'object') {
        const snapshotUpdatedAt = String(fallbackUpdatedAt || '').trim();
        return {
            stale: true,
            status: 'embedded_snapshot',
            snapshotUpdatedAt,
            statusMessage: snapshotUpdatedAt ? `内嵌历史快照（${snapshotUpdatedAt}）` : '内嵌历史快照',
            sourceKind: 'embedded'
        };
    }

    const status = String(metadata.status || '').trim();
    const snapshotUpdatedAt = String(metadata.last_updated || fallbackUpdatedAt || '').trim();
    const statusMessage = String(metadata.message || '').trim();
    const isStale = status === 'stale_upstream';
    return {
        stale: isStale,
        status,
        snapshotUpdatedAt,
        statusMessage,
        sourceKind: isStale ? 'stale' : 'realtime'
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

function buildDoubanIdentity(rawLink, rawVerified, rawRating) {
    const doubanLink = typeof rawLink === 'string' ? rawLink.trim() : '';
    const doubanSubjectId = extractDoubanSubjectId(doubanLink);
    const doubanVerified = rawVerified === true && Boolean(doubanSubjectId);
    return {
        doubanLink: doubanSubjectId ? doubanLink : null,
        doubanSubjectId,
        doubanVerified,
        doubanRating: doubanVerified ? (rawRating || null) : null
    };
}

function normalizeSeasonNumber(value) {
    if (Number.isInteger(value) && value >= 0) {
        return value;
    }
    if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
        const parsed = Number.parseInt(value, 10);
        return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    }
    return null;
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
            const douban = buildDoubanIdentity(season.douban_link_google, season.douban_link_verified, season.douban_rating);

            normalizedItems.push({
                kind: 'tv',
                categoryId: config.id || '',
                id: season.id || `${show.id}-${season.season_number}-${season.air_date}`,
                seasonNumber: normalizeSeasonNumber(season.season_number),
                date: season.air_date,
                title,
                subtitle: season.name || '',
                posterPath: season.poster_path || show.poster_path || null,
                genres,
                networks,
                ...douban,
                doubanCollectionStatus: null,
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
        const douban = buildDoubanIdentity(movie.douban_link_google, movie.douban_link_verified, movie.douban_rating);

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
            ...douban,
            doubanCollectionStatus: null,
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

function getRawIdentityKeys(kind, item) {
    const rawKeys = [];
    const verifiedSubjectId = item.doubanVerified === true ? extractDoubanSubjectId(item.doubanLink) : null;
    if (verifiedSubjectId) {
        rawKeys.push(`${kind}::douban::${verifiedSubjectId}`);
    }
    if (item.tmdbId) {
        rawKeys.push(`${kind}::tmdb::${item.tmdbId}`);
    }
    if (item.imdbId) {
        rawKeys.push(`${kind}::imdb::${item.imdbId}`);
    }
    return { verifiedSubjectId, rawKeys };
}

function collectSeriesKeyMetadata(kind, items) {
    const seasonsByRawKey = new Map();
    const seasonsByVerifiedDouban = new Map();
    const verifiedDoubanByScopedKey = new Map();
    const verifiedDoubanBySeriesKey = new Map();

    const addToSetMap = (map, key, val) => {
        let set = map.get(key);
        if (!set) {
            set = new Set();
            map.set(key, set);
        }
        set.add(val);
    };

    // Pass 1: 收集已知季号项在全部 rawKeys 上映射的季号，以及显式季号/电影的已验证豆瓣映射。
    items.forEach((item) => {
        const { verifiedSubjectId, rawKeys } = getRawIdentityKeys(kind, item);
        const seasonNumber = kind === 'tv' ? normalizeSeasonNumber(item.seasonNumber) : null;

        if (kind === 'tv' && seasonNumber !== null) {
            rawKeys.forEach((rk) => addToSetMap(seasonsByRawKey, rk, seasonNumber));
            if (verifiedSubjectId) {
                addToSetMap(seasonsByVerifiedDouban, verifiedSubjectId, seasonNumber);
            }
        }

        if (verifiedSubjectId) {
            const externalKeys = [];
            if (item.tmdbId) externalKeys.push(`${kind}::tmdb::${item.tmdbId}`);
            if (item.imdbId) externalKeys.push(`${kind}::imdb::${item.imdbId}`);
            externalKeys.forEach((baseKey) => {
                addToSetMap(verifiedDoubanBySeriesKey, baseKey, verifiedSubjectId);
                if (kind === 'tv' && seasonNumber !== null) {
                    addToSetMap(verifiedDoubanByScopedKey, `${baseKey}::s${seasonNumber}`, verifiedSubjectId);
                } else if (kind !== 'tv') {
                    addToSetMap(verifiedDoubanByScopedKey, baseKey, verifiedSubjectId);
                }
            });
        }
    });

    if (kind === 'tv') {
        // Pass 2: 按已验证豆瓣 ID 聚合跨行季号证据（汇总所有持有该豆瓣 ID 的缺季行经全部外部键可达的已知季号）。
        items.forEach((item) => {
            const seasonNumber = normalizeSeasonNumber(item.seasonNumber);
            if (seasonNumber !== null) {
                return;
            }
            const { verifiedSubjectId, rawKeys } = getRawIdentityKeys(kind, item);
            if (!verifiedSubjectId) {
                return;
            }
            rawKeys.forEach((rk) => {
                const seasons = seasonsByRawKey.get(rk);
                if (seasons) {
                    seasons.forEach((s) => addToSetMap(seasonsByVerifiedDouban, verifiedSubjectId, s));
                }
            });
        });

        // Pass 3: 对缺季号但持有已验证豆瓣 ID 的 TV 项，仅当跨行聚合后唯一归属某一季时，
        // 同步计入该季的 verifiedDoubanByScopedKey（跨季歧义项绝不污染任何已知季）。
        items.forEach((item) => {
            const seasonNumber = normalizeSeasonNumber(item.seasonNumber);
            if (seasonNumber !== null) {
                return;
            }
            const { verifiedSubjectId, rawKeys } = getRawIdentityKeys(kind, item);
            if (!verifiedSubjectId) {
                return;
            }
            const reachableSeasons = new Set();
            rawKeys.forEach((rk) => {
                const seasons = seasonsByRawKey.get(rk);
                if (seasons) {
                    seasons.forEach((s) => reachableSeasons.add(s));
                }
            });
            const doubanSeasons = seasonsByVerifiedDouban.get(verifiedSubjectId);
            if (doubanSeasons) {
                doubanSeasons.forEach((s) => reachableSeasons.add(s));
            }
            if (reachableSeasons.size === 1) {
                const targetSeason = [...reachableSeasons][0];
                if (item.tmdbId) {
                    addToSetMap(verifiedDoubanByScopedKey, `${kind}::tmdb::${item.tmdbId}::s${targetSeason}`, verifiedSubjectId);
                }
                if (item.imdbId) {
                    addToSetMap(verifiedDoubanByScopedKey, `${kind}::imdb::${item.imdbId}::s${targetSeason}`, verifiedSubjectId);
                }
            }
        });
    }

    return { seasonsByRawKey, seasonsByVerifiedDouban, verifiedDoubanByScopedKey, verifiedDoubanBySeriesKey };
}

function collectReachableVerifiedDouban(kind, externalKeys, targetSeason, metadata) {
    const union = new Set();
    if (!metadata) {
        return union;
    }
    externalKeys.forEach((baseKey) => {
        const verifiedSet = kind === 'tv'
            ? (targetSeason !== null
                ? metadata.verifiedDoubanByScopedKey.get(`${baseKey}::s${targetSeason}`)
                : metadata.verifiedDoubanBySeriesKey.get(baseKey))
            : metadata.verifiedDoubanByScopedKey.get(baseKey);
        if (verifiedSet) {
            verifiedSet.forEach((sid) => union.add(sid));
        }
    });
    return union;
}

function getCatalogDedupeKeys(kind, item, metadata = null, itemIndex = -1) {
    const { verifiedSubjectId, rawKeys } = getRawIdentityKeys(kind, item);
    const externalKeys = [];
    if (item.tmdbId) externalKeys.push(`${kind}::tmdb::${item.tmdbId}`);
    if (item.imdbId) externalKeys.push(`${kind}::imdb::${item.imdbId}`);
    const seasonNumber = kind === 'tv' ? normalizeSeasonNumber(item.seasonNumber) : null;
    const isolatedToken = itemIndex >= 0 ? itemIndex : (item.id || '0');

    if (kind === 'tv') {
        // 缺季号 TV 记录：汇总本行全部外部键 + 同已验证豆瓣 ID 的跨行季号证据。
        if (seasonNumber === null) {
            const reachableSeasons = new Set();
            if (metadata) {
                rawKeys.forEach((rk) => {
                    const seasons = metadata.seasonsByRawKey.get(rk);
                    if (seasons) {
                        seasons.forEach((s) => reachableSeasons.add(s));
                    }
                });
                if (verifiedSubjectId) {
                    const doubanSeasons = metadata.seasonsByVerifiedDouban.get(verifiedSubjectId);
                    if (doubanSeasons) {
                        doubanSeasons.forEach((s) => reachableSeasons.add(s));
                    }
                }
            }
            if (reachableSeasons.size > 1) {
                // 跨季歧义：持已验证豆瓣 ID 的缺季行仅按豆瓣 ID 在缺季空间内聚合（绝不挂入任何已知季），
                // 未核验缺季行直接独立隔离。
                if (verifiedSubjectId) {
                    return [`tv::douban::${verifiedSubjectId}::s?`];
                }
                return [`tv::ambiguous-seasonless::${isolatedToken}`];
            }
            const targetSeason = reachableSeasons.size === 1 ? [...reachableSeasons][0] : null;
            // 未核验行汇总其持有的全部外部键在目标季下关联的已验证豆瓣并集；>1 时直接独立隔离（不回退标题合并）。
            if (!verifiedSubjectId && externalKeys.length > 0) {
                const reachableVerified = collectReachableVerifiedDouban('tv', externalKeys, targetSeason, metadata);
                if (reachableVerified.size > 1) {
                    return [`tv::ambiguous-unverified::${isolatedToken}`];
                }
            }
            const suffix = targetSeason !== null ? `::s${targetSeason}` : '::s?';
            const keys = [];
            if (verifiedSubjectId) {
                keys.push(`tv::douban::${verifiedSubjectId}${suffix}`);
            }
            externalKeys.forEach((baseKey) => keys.push(`${baseKey}${suffix}`));
            if (keys.length > 0) {
                return keys;
            }
            const normalizedTitle = normalizeCatalogText(item.title || item.name || '');
            const normalizedSubtitle = normalizeCatalogText(item.subtitle || '');
            return [`tv::${normalizedTitle}::${normalizedSubtitle}::${item.date || ''}`];
        }

        // 已知季号 TV 记录：未核验行按该季汇总全部外部键关联的已验证豆瓣并集；>1 时直接独立隔离。
        if (!verifiedSubjectId && externalKeys.length > 0) {
            const reachableVerified = collectReachableVerifiedDouban('tv', externalKeys, seasonNumber, metadata);
            if (reachableVerified.size > 1) {
                return [`tv::ambiguous-unverified::${isolatedToken}`];
            }
        }
        const suffix = `::s${seasonNumber}`;
        const keys = [];
        if (verifiedSubjectId) {
            keys.push(`tv::douban::${verifiedSubjectId}${suffix}`);
        }
        externalKeys.forEach((baseKey) => keys.push(`${baseKey}${suffix}`));
        if (keys.length > 0) {
            return keys;
        }
        const normalizedTitle = normalizeCatalogText(item.title || item.name || '');
        const normalizedSubtitle = normalizeCatalogText(item.subtitle || '');
        return [`tv::${normalizedTitle}::${normalizedSubtitle}::${item.date || ''}${suffix}`];
    }

    // Movie 去重键：未核验行同样跨全部外部键汇总已验证豆瓣并集；>1 时直接独立隔离。
    if (!verifiedSubjectId && externalKeys.length > 0) {
        const reachableVerified = collectReachableVerifiedDouban('movie', externalKeys, null, metadata);
        if (reachableVerified.size > 1) {
            return [`movie::ambiguous-unverified::${isolatedToken}`];
        }
    }
    const keys = [];
    if (verifiedSubjectId) {
        keys.push(`movie::douban::${verifiedSubjectId}`);
    }
    externalKeys.forEach((baseKey) => keys.push(baseKey));
    if (keys.length > 0) {
        return keys;
    }

    const normalizedTitle = normalizeCatalogText(item.title || item.name || '');
    const date = item.date || '';
    return [`movie::${normalizedTitle}::${date.slice(0, 7)}`];
}

function canMergeCatalogItems(kind, existingItem, incomingItem) {
    const existingVerifiedId = existingItem?.doubanVerified === true
        ? extractDoubanSubjectId(existingItem.doubanLink)
        : null;
    const incomingVerifiedId = incomingItem?.doubanVerified === true
        ? extractDoubanSubjectId(incomingItem.doubanLink)
        : null;

    // 共享 TMDB/IMDb ID 但分属不同已验证豆瓣条目时绝不合并（如《风华合伙人》两个独立条目）。
    if (existingVerifiedId && incomingVerifiedId && existingVerifiedId !== incomingVerifiedId) {
        return false;
    }

    // 剧集按季身份隔离：不同季号绝不合并。
    if (kind === 'tv') {
        const existingSeason = normalizeSeasonNumber(existingItem?.seasonNumber);
        const incomingSeason = normalizeSeasonNumber(incomingItem?.seasonNumber);
        if (existingSeason !== null && incomingSeason !== null && existingSeason !== incomingSeason) {
            return false;
        }
    }

    return true;
}

function dedupeCatalogItems(kind, items) {
    const dedupedItems = [];
    const itemIndicesByKey = new Map();
    const seriesKeyMetadata = collectSeriesKeyMetadata(kind, items);

    const registerKeys = (keys, index) => {
        keys.forEach((key) => {
            const list = itemIndicesByKey.get(key);
            if (!list) {
                itemIndicesByKey.set(key, [index]);
            } else if (!list.includes(index)) {
                list.push(index);
            }
        });
    };

    const redirectIndex = (fromIndex, toIndex) => {
        itemIndicesByKey.forEach((list) => {
            const pos = list.indexOf(fromIndex);
            if (pos === -1) {
                return;
            }
            list.splice(pos, 1);
            if (!list.includes(toIndex)) {
                list.push(toIndex);
            }
        });
    };

    items.forEach((item, itemIndex) => {
        const candidateKeys = getCatalogDedupeKeys(kind, item, seriesKeyMetadata, itemIndex);
        const candidateIndices = [];
        candidateKeys.forEach((key) => {
            const indices = itemIndicesByKey.get(key);
            if (!indices) {
                return;
            }
            indices.forEach((idx) => {
                if (dedupedItems[idx] && !candidateIndices.includes(idx)) {
                    candidateIndices.push(idx);
                }
            });
        });

        candidateIndices.sort((a, b) => a - b);
        const compatibleIndices = candidateIndices.filter((index) => canMergeCatalogItems(kind, dedupedItems[index], item));

        if (compatibleIndices.length === 0) {
            const nextIndex = dedupedItems.length;
            dedupedItems.push(item);
            registerKeys(candidateKeys, nextIndex);
            return;
        }

        const primaryIndex = compatibleIndices[0];
        let merged = mergeCatalogItems(dedupedItems[primaryIndex], item);
        for (let k = 1; k < compatibleIndices.length; k += 1) {
            const secondaryIndex = compatibleIndices[k];
            const secondaryItem = dedupedItems[secondaryIndex];
            if (secondaryItem && canMergeCatalogItems(kind, merged, secondaryItem)) {
                merged = mergeCatalogItems(merged, secondaryItem);
                dedupedItems[secondaryIndex] = null;
                redirectIndex(secondaryIndex, primaryIndex);
            }
        }
        dedupedItems[primaryIndex] = merged;
        registerKeys(getCatalogDedupeKeys(kind, merged, seriesKeyMetadata, primaryIndex), primaryIndex);
    });

    return dedupedItems.filter(Boolean);
}

function hasPositiveRating(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0;
}

function pickDoubanIdentityAtomically(preferredItem, secondaryItem) {
    const toIdentity = (item) => {
        const doubanSubjectId = extractDoubanSubjectId(item?.doubanLink);
        const doubanVerified = item?.doubanVerified === true && Boolean(doubanSubjectId);
        return {
            doubanLink: doubanSubjectId ? item.doubanLink : null,
            doubanSubjectId,
            doubanVerified,
            doubanRating: doubanVerified ? (item?.doubanRating || null) : null
        };
    };

    const preferred = toIdentity(preferredItem);
    const secondary = toIdentity(secondaryItem);

    // 评分、核验标志、豆瓣链接与 subjectId 必须严格同源，禁止跨记录混拼。
    if (preferred.doubanVerified && hasPositiveRating(preferred.doubanRating)) {
        return preferred;
    }
    if (secondary.doubanVerified && hasPositiveRating(secondary.doubanRating)) {
        return secondary;
    }
    if (preferred.doubanVerified) {
        return preferred;
    }
    if (secondary.doubanVerified) {
        return secondary;
    }
    return preferred.doubanLink ? preferred : secondary;
}

function mergeCatalogItems(leftItem, rightItem) {
    const preferredItem = scoreCatalogItem(rightItem) > scoreCatalogItem(leftItem) ? rightItem : leftItem;
    const secondaryItem = preferredItem === rightItem ? leftItem : rightItem;
    const mergedTrailers = mergeTrailers(preferredItem.trailers, secondaryItem.trailers);
    const douban = pickDoubanIdentityAtomically(preferredItem, secondaryItem);
    const preferredSeason = normalizeSeasonNumber(preferredItem.seasonNumber);
    const secondarySeason = normalizeSeasonNumber(secondaryItem.seasonNumber);
    const mergedSeasonNumber = preferredSeason !== null ? preferredSeason : secondarySeason;

    return {
        ...secondaryItem,
        ...preferredItem,
        ...(preferredItem.kind === 'tv' || secondaryItem.kind === 'tv' ? { seasonNumber: mergedSeasonNumber } : {}),
        categoryId: preferredItem.categoryId || secondaryItem.categoryId || '',
        title: preferredItem.title || secondaryItem.title,
        subtitle: preferredItem.subtitle || secondaryItem.subtitle,
        posterPath: preferredItem.posterPath || secondaryItem.posterPath,
        ...douban,
        tmdbId: preferredItem.tmdbId ?? secondaryItem.tmdbId ?? null,
        imdbId: preferredItem.imdbId || secondaryItem.imdbId || null,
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
    const validDouban = item.doubanVerified === true && Boolean(extractDoubanSubjectId(item.doubanLink));
    if (validDouban) score += 4;
    if (validDouban && hasPositiveRating(item.doubanRating)) score += 3;
    if (extractDoubanSubjectId(item.doubanLink)) score += 2;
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
 * 校验预告片播放器嵌入 URL 是否为合法、默认端口且携带有效 bvid/aid 的 HTTPS B 站播放器地址。
 * @param {string|null|undefined} value
 * @returns {boolean}
 */
export function isSafeTrailerEmbedUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) {
        return false;
    }
    try {
        const parsed = new URL(raw);
        if (
            parsed.protocol !== 'https:' ||
            parsed.port !== '' ||
            parsed.username ||
            parsed.password ||
            !ALLOWED_TRAILER_PLAYER_HOSTS.has(parsed.hostname) ||
            parsed.pathname !== '/player.html'
        ) {
            return false;
        }
        const bvid = String(parsed.searchParams.get('bvid') || '').trim();
        const aid = String(parsed.searchParams.get('aid') || '').trim();
        return VALID_BVID_PATTERN.test(bvid) || VALID_AID_PATTERN.test(aid);
    } catch {
        return false;
    }
}

/**
 * 校验预告片外部详情页 URL 是否为合法、默认端口且符合视频路径约束的 HTTPS B 站域名。
 * @param {string|null|undefined} value
 * @returns {boolean}
 */
export function isSafeTrailerPageUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) {
        return false;
    }
    try {
        const parsed = new URL(raw);
        if (
            parsed.protocol !== 'https:' ||
            parsed.port !== '' ||
            parsed.username ||
            parsed.password ||
            !ALLOWED_TRAILER_PAGE_HOSTS.has(parsed.hostname)
        ) {
            return false;
        }
        if (parsed.hostname === 'b23.tv') {
            return SHORT_LINK_PATH_PATTERN.test(parsed.pathname);
        }
        return VIDEO_PATH_BVID_PATTERN.test(parsed.pathname) || VIDEO_PATH_AV_PATTERN.test(parsed.pathname);
    } catch {
        return false;
    }
}

function isValidBvid(bvid) {
    return VALID_BVID_PATTERN.test(String(bvid || '').trim());
}

function extractBvidFromPageUrl(pageUrl) {
    if (!isSafeTrailerPageUrl(pageUrl)) {
        return '';
    }
    const parsed = new URL(pageUrl);
    if (parsed.hostname === 'b23.tv') {
        return '';
    }
    const match = parsed.pathname.match(VIDEO_PATH_BVID_PATTERN);
    return match ? match[1] : '';
}

function extractAidFromPageUrl(pageUrl) {
    if (!isSafeTrailerPageUrl(pageUrl)) {
        return '';
    }
    const parsed = new URL(pageUrl);
    const match = parsed.pathname.match(/^\/video\/av(\d+)\/?$/i);
    return match ? match[1] : '';
}

/**
 * 标准化预告片列表，过滤空标题、非法来源或无法解析出可播放地址的条目。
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

function normalizeTrailerPageUrl(value, bvid = '') {
    const rawUrl = String(value || '').trim();
    if (rawUrl && isSafeTrailerPageUrl(rawUrl)) {
        return rawUrl;
    }
    const cleanBvid = String(bvid || '').trim();
    if (isValidBvid(cleanBvid)) {
        return `https://www.bilibili.com/video/${cleanBvid}`;
    }
    return '';
}

function normalizeSingleTrailer(item) {
    if (!item || typeof item !== 'object') {
        return null;
    }

    const title = String(item.title || '').replace(/<[^>]*>/g, '').trim();
    const rawBvid = String(item.bvid || '').trim();
    const pageBvid = extractBvidFromPageUrl(item.url || '');
    const bvid = isValidBvid(rawBvid) ? rawBvid : pageBvid;
    const pageAid = extractAidFromPageUrl(item.url || '');
    const url = normalizeTrailerPageUrl(item.url || '', bvid);
    let embedUrl = normalizeTrailerEmbedUrl(item.embedUrl || item.embed_url || '', bvid);
    if (!embedUrl && pageAid) {
        embedUrl = `https://player.bilibili.com/player.html?aid=${pageAid}&page=1&qn=64&high_quality=1`;
    }
    if (!title || !isSafeTrailerEmbedUrl(embedUrl)) {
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
 * 标准化 B 站嵌入播放地址；仅允许默认端口 HTTPS player.bilibili.com 且含有效 bvid/aid。
 * @param {string} value
 * @param {string} [bvid]
 * @returns {string}
 */
export function normalizeTrailerEmbedUrl(value, bvid = '') { // exported for tests
    const rawUrl = String(value || '').trim();
    const cleanBvid = isValidBvid(bvid) ? String(bvid).trim() : '';

    if (!rawUrl && !cleanBvid) {
        return '';
    }

    let url = null;
    if (rawUrl && isSafeTrailerEmbedUrl(rawUrl)) {
        url = new URL(rawUrl);
    } else if (rawUrl && /^\/player\.html(?:\?|$)/.test(rawUrl)) {
        try {
            const relativeCandidate = new URL(rawUrl, 'https://player.bilibili.com');
            if (isSafeTrailerEmbedUrl(relativeCandidate.toString())) {
                url = relativeCandidate;
            }
        } catch {
            url = null;
        }
    }

    if (!url) {
        if (!cleanBvid) {
            return '';
        }
        url = new URL('https://player.bilibili.com/player.html');
        url.searchParams.set('bvid', cleanBvid);
    } else if (cleanBvid && !url.searchParams.get('bvid')) {
        url.searchParams.set('bvid', cleanBvid);
    }

    if (!url.searchParams.get('page')) {
        url.searchParams.set('page', '1');
    }

    url.searchParams.set('qn', '64');
    url.searchParams.set('high_quality', '1');

    return isSafeTrailerEmbedUrl(url.toString()) ? url.toString() : '';
}

/**
 * 标准化猫眼票房条目并透传快照过期元数据（未传 metadata 时视作内嵌历史快照）。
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
        sourceKind: meta.sourceKind,
        snapshotUpdatedAt: meta.snapshotUpdatedAt,
        statusMessage: meta.statusMessage
    };
}

/**
 * 标准化猫眼网播热度条目并透传快照过期元数据（未传 metadata 时视作内嵌历史快照）。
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
        sourceKind: meta.sourceKind,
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
