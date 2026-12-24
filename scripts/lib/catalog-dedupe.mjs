import { getItemId, getPosterPath } from './catalog-fields.mjs';

const TMDB_COLLISION_ID_OFFSET = 1_000_000_000;

export function isStrictVerified(value) {
    return value === true;
}

/**
 * 直接读取原始字段获取豆瓣链接、验证状态（严格 === true）及同源评分数据，
 * 避免上游 Boolean("false") 将字符串 "false" 误转为 true。
 */
export function getRawDoubanMeta(kind, item) {
    if (!item || typeof item !== 'object') {
        return {
            link: '',
            verified: false,
            rating: null,
            ratingCount: null,
            ratingStarCount: null,
            verifiedSubjectId: null,
            source: 'none'
        };
    }

    const firstSeason = kind === 'tv' && Array.isArray(item.seasons) && item.seasons[0] && typeof item.seasons[0] === 'object'
        ? item.seasons[0]
        : null;
    const seasonLink = firstSeason ? String(firstSeason.douban_link_google || '').trim() : '';
    const useSeason = kind === 'tv' && seasonLink !== '';
    const holder = useSeason ? firstSeason : item;
    const link = String(holder.douban_link_google || '').trim();
    const verified = isStrictVerified(holder.douban_link_verified);
    const verifiedSubjectId = extractVerifiedDoubanSubjectId(link, verified);

    return {
        link,
        verified,
        rating: holder.douban_rating ?? null,
        ratingCount: holder.rating_count ?? item.rating_count ?? null,
        ratingStarCount: holder.rating_star_count ?? item.rating_star_count ?? null,
        verifiedSubjectId,
        source: useSeason ? 'season' : 'top'
    };
}

export function getRawDoubanLinkVerified(kind, item) {
    return getRawDoubanMeta(kind, item).verified;
}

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
    const leftMeta = getRawDoubanMeta(kind, left);
    const rightMeta = getRawDoubanMeta(kind, right);
    const leftDoubanId = leftMeta.verifiedSubjectId;
    const rightDoubanId = rightMeta.verifiedSubjectId;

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

function hasValue(value) {
    return value !== null && value !== undefined && value !== '' && value !== 0;
}

/**
 * 严格整组同源合并豆瓣链接、验证状态、评分与评分数，
 * 严禁把未核验新分绑到已核验旧 subject，也严禁把旧 true 粘贴到另一条未核验链接。
 */
export function selectCoherentDoubanFields(primaryObj, secondaryObj) {
    const pLink = String(primaryObj?.douban_link_google || '').trim();
    const pVerified = isStrictVerified(primaryObj?.douban_link_verified);
    const pSubjectId = extractVerifiedDoubanSubjectId(pLink, pVerified);

    const sLink = String(secondaryObj?.douban_link_google || '').trim();
    const sVerified = isStrictVerified(secondaryObj?.douban_link_verified);
    const sSubjectId = extractVerifiedDoubanSubjectId(sLink, sVerified);

    if (pSubjectId) {
        const sameVerifiedSubject = sSubjectId && sSubjectId === pSubjectId;
        return {
            douban_link_google: pLink,
            douban_link_verified: true,
            douban_rating: hasValue(primaryObj?.douban_rating)
                ? primaryObj.douban_rating
                : sameVerifiedSubject && hasValue(secondaryObj?.douban_rating)
                    ? secondaryObj.douban_rating
                    : null,
            rating_count: hasValue(primaryObj?.rating_count)
                ? primaryObj.rating_count
                : sameVerifiedSubject && hasValue(secondaryObj?.rating_count)
                    ? secondaryObj.rating_count
                    : null,
            rating_star_count: hasValue(primaryObj?.rating_star_count)
                ? primaryObj.rating_star_count
                : sameVerifiedSubject && hasValue(secondaryObj?.rating_star_count)
                    ? secondaryObj.rating_star_count
                    : null
        };
    }

    if (sSubjectId) {
        return {
            douban_link_google: sLink,
            douban_link_verified: true,
            douban_rating: hasValue(secondaryObj?.douban_rating) ? secondaryObj.douban_rating : null,
            rating_count: hasValue(secondaryObj?.rating_count) ? secondaryObj.rating_count : null,
            rating_star_count: hasValue(secondaryObj?.rating_star_count) ? secondaryObj.rating_star_count : null
        };
    }

    // 双方均无已核验豆瓣 subject 时，绝不泄漏 douban_link_verified: true。
    return {
        douban_link_google: pLink || sLink || null,
        douban_link_verified: false,
        douban_rating: pLink
            ? (hasValue(primaryObj?.douban_rating) ? primaryObj.douban_rating : null)
            : (hasValue(primaryObj?.douban_rating)
                ? primaryObj.douban_rating
                : (hasValue(secondaryObj?.douban_rating) ? secondaryObj.douban_rating : null)),
        rating_count: hasValue(primaryObj?.rating_count)
            ? primaryObj.rating_count
            : (hasValue(secondaryObj?.rating_count) ? secondaryObj.rating_count : null),
        rating_star_count: hasValue(primaryObj?.rating_star_count)
            ? primaryObj.rating_star_count
            : (hasValue(secondaryObj?.rating_star_count) ? secondaryObj.rating_star_count : null)
    };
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
    const meta = getRawDoubanMeta(kind, item);
    const poster = getPosterPath(kind, item);
    return (
        (meta.verifiedSubjectId ? 100 : 0) +
        (meta.verifiedSubjectId && hasValue(meta.rating) ? 40 : 0) +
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
        if (targetIndex === -1) {
            result.push(season);
            return;
        }
        const primarySeason = result[targetIndex];
        const coherent = selectCoherentDoubanFields(primarySeason, season);
        result[targetIndex] = {
            ...season,
            ...primarySeason,
            douban_link_google: coherent.douban_link_google,
            douban_link_verified: coherent.douban_link_verified,
            douban_rating: coherent.douban_rating,
            ...(primarySeason.rating_count !== undefined || season.rating_count !== undefined || coherent.rating_count !== null
                ? { rating_count: coherent.rating_count }
                : {}),
            ...(primarySeason.rating_star_count !== undefined || season.rating_star_count !== undefined || coherent.rating_star_count !== null
                ? { rating_star_count: coherent.rating_star_count }
                : {})
        };
    });
    return result;
}

function mergeDuplicate(kind, left, right) {
    const [primary, secondary] = scoreItem(kind, right) > scoreItem(kind, left) ? [right, left] : [left, right];
    const secondaryTitle = kind === 'tv' ? secondary.name : secondary.title;
    const secondaryOriginalTitle = kind === 'tv' ? secondary.original_name : secondary.original_title;

    const merged = {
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

    if (kind === 'movie') {
        const coherent = selectCoherentDoubanFields(primary, secondary);
        merged.douban_link_google = coherent.douban_link_google;
        merged.douban_link_verified = coherent.douban_link_verified;
        merged.douban_rating = coherent.douban_rating;
        merged.rating_count = coherent.rating_count;
        merged.rating_star_count = coherent.rating_star_count;
    } else if ('douban_link_google' in primary || 'douban_link_google' in secondary || 'douban_link_verified' in primary || 'douban_link_verified' in secondary) {
        const coherentTop = selectCoherentDoubanFields(primary, secondary);
        if ('douban_link_google' in primary || 'douban_link_google' in secondary) {
            merged.douban_link_google = coherentTop.douban_link_google;
        }
        merged.douban_link_verified = coherentTop.douban_link_verified;
        if ('douban_rating' in primary || 'douban_rating' in secondary) {
            merged.douban_rating = coherentTop.douban_rating;
        }
    }

    return merged;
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

function allocateDisjointTmdbId(usedIds, item) {
    const numericTmdb = Number(item?.tmdb_id ?? item?.id);
    const base = Number.isSafeInteger(numericTmdb) && numericTmdb > 0
        ? TMDB_COLLISION_ID_OFFSET + numericTmdb
        : TMDB_COLLISION_ID_OFFSET + 1;
    let candidate = base;
    while (usedIds.has(String(candidate))) {
        candidate += 1;
    }
    return candidate;
}

/**
 * 解决不同身份来源共享同一裸 ID 的冲突，确保输出数组绝无重复 ID 且绝不跨作品合并。
 * 优先级：保留已核验豆瓣主 ID 的条目原 ID；仅对无已核验豆瓣主 ID 的冲突 TMDB 条目重分配不冲突数值 ID。
 */
export function resolveStableIdConflicts(kind, items) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const usedIds = new Set();
    const groups = new Map();

    items.forEach((item, index) => {
        const id = getItemId(item);
        if (id) usedIds.add(id);
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push({ item, index });
    });

    const resolved = items.map((item) => item);
    for (const [id, group] of groups.entries()) {
        if (!id || group.length <= 1) continue;

        const sorted = [...group].sort((a, b) => {
            const aVerified = getRawDoubanMeta(kind, a.item).verifiedSubjectId ? 1 : 0;
            const bVerified = getRawDoubanMeta(kind, b.item).verifiedSubjectId ? 1 : 0;
            if (aVerified !== bVerified) return bVerified - aVerified;
            const scoreDiff = scoreItem(kind, b.item) - scoreItem(kind, a.item);
            if (scoreDiff !== 0) return scoreDiff;
            return a.index - b.index;
        });

        const owner = sorted[0];
        const ownerVerifiedId = getRawDoubanMeta(kind, owner.item).verifiedSubjectId;

        for (let i = 1; i < sorted.length; i += 1) {
            const contender = sorted[i];
            const contenderVerifiedId = getRawDoubanMeta(kind, contender.item).verifiedSubjectId;

            if (ownerVerifiedId && contenderVerifiedId && ownerVerifiedId !== contenderVerifiedId) {
                throw new Error(
                    `[${kind}] Unresolvable duplicate id=${id} between distinct verified Douban subjects (${ownerVerifiedId} vs ${contenderVerifiedId})`
                );
            }

            const newId = allocateDisjointTmdbId(usedIds, contender.item);
            usedIds.add(String(newId));
            const nextItem = { ...contender.item, id: newId };
            if (contender.item?.tmdb_id == null && /^\d+$/.test(id)) {
                nextItem.tmdb_id = Number(id);
            }
            resolved[contender.index] = nextItem;
        }
    }

    return resolved;
}
