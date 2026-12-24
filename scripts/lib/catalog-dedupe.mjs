import { getDoubanLink, getDoubanLinkVerified, getDoubanRating, getItemId, getPosterPath } from './catalog-fields.mjs';

export function extractVerifiedDoubanSubjectId(link, verified = false) {
    if (verified !== true) return null;
    const text = String(link || '').trim();
    if (!text) return null;
    try {
        const parsed = new URL(text);
        if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.username !== '' || parsed.password !== '') {
            return null;
        }
        const host = parsed.hostname.toLowerCase();
        if (host === 'movie.douban.com') {
            const match = parsed.pathname.match(/^\/subject\/(\d+)\/?$/);
            return match ? match[1] : null;
        }
        if (host === 'm.douban.com') {
            const match = parsed.pathname.match(/^\/movie\/subject\/(\d+)\/?$/);
            return match ? match[1] : null;
        }
        return null;
    } catch {
        return null;
    }
}

export function hasConflictingCatalogIdentity(kind, left, right) {
    const leftDoubanId = extractVerifiedDoubanSubjectId(
        getDoubanLink(kind, left),
        getDoubanLinkVerified(kind, left)
    );
    const rightDoubanId = extractVerifiedDoubanSubjectId(
        getDoubanLink(kind, right),
        getDoubanLinkVerified(kind, right)
    );
    if (leftDoubanId && rightDoubanId && leftDoubanId !== rightDoubanId) {
        return true;
    }
    if (left?.tmdb_id && right?.tmdb_id && String(left.tmdb_id) !== String(right.tmdb_id)) {
        return true;
    }
    if (left?.imdb_id && right?.imdb_id && String(left.imdb_id) !== String(right.imdb_id)) {
        return true;
    }
    // 一方带已核验豆瓣 subject、另一方是无链 TMDB 同号条目时不得混同合并。
    if ((leftDoubanId && !rightDoubanId && right?.tmdb_id && !left?.tmdb_id) ||
        (rightDoubanId && !leftDoubanId && left?.tmdb_id && !right?.tmdb_id)) {
        return true;
    }
    return false;
}

function mergeUniqueValues(...lists) {
    const seen = new Set();
    return lists
        .flat()
        .filter((value) => value !== undefined && value !== null && String(value).trim() !== '')
        .filter((value) => {
            const key =
                typeof value === 'object'
                    ? value.id !== undefined && value.id !== null
                        ? `object-id:${value.id}:${value.name || ''}`
                        : `object:${JSON.stringify(value)}`
                    : `primitive:${String(value)}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

function trailerKey(trailer) {
    return String(trailer?.bvid || trailer?.url || `${trailer?.title || ''}:${trailer?.publishedAt || ''}`).trim();
}

function mergeTrailers(primary = [], secondary = []) {
    const seen = new Set();
    return [...primary, ...secondary].filter((trailer) => {
        const key = trailerKey(trailer);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function scoreItem(kind, item) {
    const doubanLink = getDoubanLink(kind, item);
    const rating = getDoubanRating(kind, item);
    const poster = getPosterPath(kind, item);
    return (
        (doubanLink ? 100 : 0) +
        (rating ? 40 : 0) +
        (poster ? 20 : 0) +
        (String(item?.overview || item?.seasons?.[0]?.overview || '').trim() ? 10 : 0) +
        (Array.isArray(item?.trailers) ? item.trailers.length : 0)
    );
}

function mergeSeasons(primary = [], secondary = []) {
    if (!Array.isArray(primary) || primary.length === 0) return Array.isArray(secondary) ? secondary : [];
    if (!Array.isArray(secondary) || secondary.length === 0) return primary;

    const result = primary.map((season) => ({ ...season }));
    secondary.forEach((season, index) => {
        const seasonNumber = season?.season_number;
        const targetIndex = result.findIndex((candidate, candidateIndex) =>
            seasonNumber !== undefined && seasonNumber !== null
                ? candidate?.season_number === seasonNumber
                : candidateIndex === index
        );
        if (targetIndex === -1) result.push(season);
        else result[targetIndex] = { ...season, ...result[targetIndex] };
    });
    return result;
}

function mergeDuplicate(kind, left, right) {
    const [primary, secondary] = scoreItem(kind, right) > scoreItem(kind, left) ? [right, left] : [left, right];
    const secondaryTitle = kind === 'tv' ? secondary.name : secondary.title;
    const secondaryOriginalTitle = kind === 'tv' ? secondary.original_name : secondary.original_title;

    return {
        ...secondary,
        ...primary,
        aka: mergeUniqueValues(primary.aka || [], secondary.aka || [], [secondaryTitle, secondaryOriginalTitle]),
        directors: mergeUniqueValues(primary.directors || [], secondary.directors || []),
        actors: mergeUniqueValues(primary.actors || [], secondary.actors || []),
        networks: mergeUniqueValues(primary.networks || [], secondary.networks || []),
        ...(Array.isArray(primary.trailers) || Array.isArray(secondary.trailers)
            ? { trailers: mergeTrailers(primary.trailers || [], secondary.trailers || []) }
            : {}),
        ...(kind === 'tv' ? { seasons: mergeSeasons(primary.seasons, secondary.seasons) } : {})
    };
}

function normalizeCollections(item) {
    const normalized = { ...item };
    for (const field of ['aka', 'directors', 'actors', 'networks']) {
        if (Array.isArray(item?.[field])) normalized[field] = mergeUniqueValues(item[field]);
    }
    if (Array.isArray(item?.trailers)) normalized.trailers = mergeTrailers(item.trailers);
    return normalized;
}

export function dedupeCatalogByStableId(kind, items) {
    const result = [];
    const indicesById = new Map();

    for (const item of Array.isArray(items) ? items : []) {
        const normalizedItem = normalizeCollections(item);
        const id = getItemId(item);
        if (!id) {
            result.push(normalizedItem);
            continue;
        }

        const existingIndices = indicesById.get(id) || [];
        const mergeTargetIndex = existingIndices.find(
            (idx) => !hasConflictingCatalogIdentity(kind, result[idx], normalizedItem)
        );
        if (mergeTargetIndex === undefined) {
            existingIndices.push(result.length);
            indicesById.set(id, existingIndices);
            result.push(normalizedItem);
            continue;
        }

        result[mergeTargetIndex] = mergeDuplicate(kind, result[mergeTargetIndex], normalizedItem);
    }

    return result;
}
