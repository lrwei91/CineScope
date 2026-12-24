import { getItemId, getPosterPath } from './catalog-fields.mjs';

const TMDB_COLLISION_ID_OFFSET = 1_000_000_000;

export function isStrictVerified(value) {
    return value === true;
}

function hasValue(value) {
    return value !== null && value !== undefined && value !== '' && value !== 0;
}

function pickCountValue(primaryObj, fallbackObj, field) {
    if (hasValue(primaryObj?.[field])) return primaryObj[field];
    if (hasValue(fallbackObj?.[field])) return fallbackObj[field];
    return null;
}

/**
 * 直接读取原始字段获取豆瓣链接、验证状态（严格 === true）及同源评分数据，
 * 避免上游 Boolean("false") 将字符串 "false" 误转为 true。
 * 对 TV 而言，首季的链接/核验/评分与同一条记录顶层的 rating_count/rating_star_count 属于同一身份组。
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
        ratingCount: useSeason ? pickCountValue(firstSeason, item, 'rating_count') : (item.rating_count ?? null),
        ratingStarCount: useSeason ? pickCountValue(firstSeason, item, 'rating_star_count') : (item.rating_star_count ?? null),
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

/**
 * 严格整组同源合并豆瓣链接、验证状态、评分与评分数，
 * 严禁把未核验新分/新计数绑到已核验旧 subject，也严禁把旧 true 粘贴到另一条未核验链接。
 * 可选传入 primaryCountSource / secondaryCountSource（如 TV 的顶层记录），将首季身份与顶层计数绑定为同一整体。
 */
export function selectCoherentDoubanFields(
    primaryObj,
    secondaryObj,
    primaryCountSource = primaryObj,
    secondaryCountSource = secondaryObj
) {
    const pLink = String(primaryObj?.douban_link_google || '').trim();
    const pVerified = isStrictVerified(primaryObj?.douban_link_verified);
    const pSubjectId = extractVerifiedDoubanSubjectId(pLink, pVerified);

    const sLink = String(secondaryObj?.douban_link_google || '').trim();
    const sVerified = isStrictVerified(secondaryObj?.douban_link_verified);
    const sSubjectId = extractVerifiedDoubanSubjectId(sLink, sVerified);

    const pRatingCount = pickCountValue(primaryObj, primaryCountSource, 'rating_count');
    const pRatingStarCount = pickCountValue(primaryObj, primaryCountSource, 'rating_star_count');
    const sRatingCount = pickCountValue(secondaryObj, secondaryCountSource, 'rating_count');
    const sRatingStarCount = pickCountValue(secondaryObj, secondaryCountSource, 'rating_star_count');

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
            rating_count: hasValue(pRatingCount)
                ? pRatingCount
                : sameVerifiedSubject && hasValue(sRatingCount)
                    ? sRatingCount
                    : null,
            rating_star_count: hasValue(pRatingStarCount)
                ? pRatingStarCount
                : sameVerifiedSubject && hasValue(sRatingStarCount)
                    ? sRatingStarCount
                    : null
        };
    }

    if (sSubjectId) {
        return {
            douban_link_google: sLink,
            douban_link_verified: true,
            douban_rating: hasValue(secondaryObj?.douban_rating) ? secondaryObj.douban_rating : null,
            rating_count: hasValue(sRatingCount) ? sRatingCount : null,
            rating_star_count: hasValue(sRatingStarCount) ? sRatingStarCount : null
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
        rating_count: pLink
            ? (hasValue(pRatingCount) ? pRatingCount : null)
            : (hasValue(pRatingCount) ? pRatingCount : (hasValue(sRatingCount) ? sRatingCount : null)),
        rating_star_count: pLink
            ? (hasValue(pRatingStarCount) ? pRatingStarCount : null)
            : (hasValue(pRatingStarCount) ? pRatingStarCount : (hasValue(sRatingStarCount) ? sRatingStarCount : null))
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

function mergeSeasons(primary = [], secondary = [], primaryTop = null, secondaryTop = null) {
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
        const useTopCounts = targetIndex === 0;
        const coherent = selectCoherentDoubanFields(
            primarySeason,
            season,
            useTopCounts ? primaryTop : primarySeason,
            useTopCounts ? secondaryTop : season
        );
        const keepCountKeys =
            primarySeason.rating_count !== undefined || season.rating_count !== undefined;
        const keepStarKeys =
            primarySeason.rating_star_count !== undefined || season.rating_star_count !== undefined;
        result[targetIndex] = {
            ...season,
            ...primarySeason,
            douban_link_google: coherent.douban_link_google,
            douban_link_verified: coherent.douban_link_verified,
            douban_rating: coherent.douban_rating,
            ...(keepCountKeys ? { rating_count: coherent.rating_count } : {}),
            ...(keepStarKeys ? { rating_star_count: coherent.rating_star_count } : {})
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
        ...(kind === 'tv' ? { seasons: mergeSeasons(primary.seasons, secondary.seasons, primary, secondary) } : {})
    };

    if (kind === 'movie') {
        const coherent = selectCoherentDoubanFields(primary, secondary);
        merged.douban_link_google = coherent.douban_link_google;
        merged.douban_link_verified = coherent.douban_link_verified;
        merged.douban_rating = coherent.douban_rating;
        merged.rating_count = coherent.rating_count;
        merged.rating_star_count = coherent.rating_star_count;
    } else {
        // TV：将首季身份与顶层 rating_count/rating_star_count 绑定为同一整体同源选择。
        const pFirstSeason = Array.isArray(primary.seasons) && primary.seasons[0] ? primary.seasons[0] : null;
        const sFirstSeason = Array.isArray(secondary.seasons) && secondary.seasons[0] ? secondary.seasons[0] : null;
        const pHolder = pFirstSeason && String(pFirstSeason.douban_link_google || '').trim() !== '' ? pFirstSeason : primary;
        const sHolder = sFirstSeason && String(sFirstSeason.douban_link_google || '').trim() !== '' ? sFirstSeason : secondary;
        const coherentTv = selectCoherentDoubanFields(pHolder, sHolder, primary, secondary);
        if ('rating_count' in primary || 'rating_count' in secondary || coherentTv.rating_count !== null) {
            merged.rating_count = coherentTv.rating_count;
        }
        if ('rating_star_count' in primary || 'rating_star_count' in secondary || coherentTv.rating_star_count !== null) {
            merged.rating_star_count = coherentTv.rating_star_count;
        }
        if ('douban_link_google' in primary || 'douban_link_google' in secondary || 'douban_link_verified' in primary || 'douban_link_verified' in secondary) {
            const coherentTop = selectCoherentDoubanFields(primary, secondary);
            if ('douban_link_google' in primary || 'douban_link_google' in secondary) {
                merged.douban_link_google = coherentTop.douban_link_google;
            }
            merged.douban_link_verified = coherentTop.douban_link_verified;
            if ('douban_rating' in primary || 'douban_rating' in secondary) {
                merged.douban_rating = coherentTop.douban_rating;
            }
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
    const numericTmdb = Number(item?.tmdb_id);
    if (!Number.isSafeInteger(numericTmdb) || numericTmdb <= 0) {
        throw new Error(`Cannot allocate disjoint id without a valid real tmdb_id (got ${item?.tmdb_id})`);
    }
    let candidate = TMDB_COLLISION_ID_OFFSET + numericTmdb;
    while (usedIds.has(String(candidate))) {
        candidate += 1;
    }
    return candidate;
}

/**
 * 解决不同身份来源共享同一裸 ID 的冲突，确保输出数组绝无重复 ID 且绝不跨作品合并。
 * 优先级：保留已核验豆瓣主 ID 的条目原 ID（含首季 ID）；
 * 仅对确有真实 tmdb_id 且无已验证豆瓣主 ID 的冲突项重分配顶层 ID，并同步重写冲突首季 seasons[0].id；
 * 若双方均有不同已验证豆瓣 subject 或缺真实 tmdb_id 无法无损解冲，则直接抛错。
 */
export function resolveStableIdConflicts(kind, items) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const usedIds = new Set();
    const groups = new Map();

    items.forEach((item, index) => {
        const id = getItemId(item);
        if (id) usedIds.add(id);
        if (kind === 'tv' && Array.isArray(item?.seasons) && item.seasons[0]?.id != null) {
            usedIds.add(String(item.seasons[0].id));
        }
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
            if (contenderVerifiedId) {
                throw new Error(
                    `[${kind}] Unresolvable duplicate id=${id} involving verified Douban subject (${contenderVerifiedId})`
                );
            }
            const realTmdbId = Number(contender.item?.tmdb_id);
            if (!Number.isSafeInteger(realTmdbId) || realTmdbId <= 0) {
                throw new Error(
                    `[${kind}] Unresolvable duplicate id=${id}: contending item lacks a valid real tmdb_id`
                );
            }

            const newId = allocateDisjointTmdbId(usedIds, contender.item);
            usedIds.add(String(newId));
            const nextItem = { ...contender.item, id: newId };
            if (kind === 'tv' && Array.isArray(contender.item?.seasons) && contender.item.seasons.length > 0) {
                const ownerFirstSeasonId =
                    Array.isArray(owner.item?.seasons) && owner.item.seasons[0]?.id != null
                        ? String(owner.item.seasons[0].id)
                        : null;
                nextItem.seasons = contender.item.seasons.map((season, seasonIndex) => {
                    if (!season || typeof season !== 'object') return season;
                    if (
                        seasonIndex === 0 &&
                        (String(season.id) === id || (ownerFirstSeasonId && String(season.id) === ownerFirstSeasonId))
                    ) {
                        return { ...season, id: newId };
                    }
                    return season;
                });
            }
            resolved[contender.index] = nextItem;
        }
    }

    return resolved;
}
