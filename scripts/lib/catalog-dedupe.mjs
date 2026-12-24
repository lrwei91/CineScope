import { getItemDate, getItemId, getPosterPath, normalizeMatchTitle } from './catalog-fields.mjs';

const TMDB_COLLISION_ID_OFFSET = 1_000_000_000;

export function isStrictVerified(value) {
    return value === true;
}

function hasValue(value) {
    return value !== null && value !== undefined && value !== '' && value !== 0;
}

export function positiveId(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
    if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) && String(numeric) === value ? value : null;
}

function ratingCounts(holder, top) {
    const topLink = String(top?.douban_link_google || '').trim();
    const subject = extractVerifiedDoubanSubjectId(holder?.douban_link_google, true);
    const conflictingTop = topLink && top !== holder &&
        (!subject || subject !== extractVerifiedDoubanSubjectId(topLink, true));
    const source = conflictingTop || hasValue(holder?.rating_count) || hasValue(holder?.rating_star_count)
        ? holder : top;
    return {
        ratingCount: source?.rating_count ?? null,
        ratingStarCount: source?.rating_star_count ?? null
    };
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
        ...ratingCounts(holder, item),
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
            return match ? positiveId(match[1]) : null;
        }
        if (host === 'm.douban.com') {
            const match = parsed.pathname.match(/^\/movie\/subject\/(\d+)\/?$/);
            return match ? positiveId(match[1]) : null;
        }
        return null;
    } catch {
        return null;
    }
}

export function normalizeSeasonNumber(value) {
    if (typeof value === 'string' && /^[0-9]+$/.test(value)) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function stripHtmlTags(title) {
    return typeof title === 'string' ? title.replace(/<[^>]+>/g, '') : '';
}

function seasonFromTitle(title) {
    if (typeof title !== 'string') return null;
    const cleaned = stripHtmlTags(title);
    const digits = cleaned.match(
        /第\s*([0-9]+)\s*季|(?:season\s*|\bs)0*([0-9]{1,2})(?:e[0-9]+|\b)|([0-9]+)(?:st|nd|rd|th)?\s*season\b/i
    );
    if (digits) return normalizeSeasonNumber(digits[1] || digits[2] || digits[3]);
    const chinese = cleaned.match(/第\s*([一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])\s*季/);
    if (!chinese) return null;
    const [tens, ones] = chinese[1].split('十');
    const numbers = '零一二三四五六七八九';
    if (ones === undefined) return numbers.indexOf(tens);
    return 10 * numbers.indexOf(tens || '一') + numbers.indexOf(ones || '零');
}

export function getResolvedSeasonNumber(item) {
    const explicit = normalizeSeasonNumber(item?.seasons?.[0]?.season_number);
    return seasonFromTitle(item?.name || item?.title) ?? seasonFromTitle(item?.original_name) ?? explicit;
}

export function hasSeasonConflict(left, right) {
    const a = normalizeSeasonNumber(left?.seasons?.[0]?.season_number);
    const b = normalizeSeasonNumber(right?.seasons?.[0]?.season_number);
    if (a !== null && b !== null && a !== b) return true;
    // 有些上游把每个独立条目都标为第一季，标题中的明确季号也需核实。
    const leftSeason = getResolvedSeasonNumber(left);
    const rightSeason = getResolvedSeasonNumber(right);
    return leftSeason !== null && rightSeason !== null && leftSeason !== rightSeason;
}

export function hasConflictingCatalogIdentity(kind, left, right) {
    if (kind === 'tv' && hasSeasonConflict(left, right)) return true;
    const leftMeta = getRawDoubanMeta(kind, left);
    const rightMeta = getRawDoubanMeta(kind, right);
    const leftDoubanId = leftMeta.verifiedSubjectId;
    const rightDoubanId = rightMeta.verifiedSubjectId;

    if (leftDoubanId && rightDoubanId && leftDoubanId !== rightDoubanId) {
        return true;
    }
    const leftTmdb = positiveId(left?.tmdb_id);
    const rightTmdb = positiveId(right?.tmdb_id);
    if (leftTmdb && rightTmdb && leftTmdb !== rightTmdb) {
        return true;
    }
    if (left?.imdb_id && right?.imdb_id && String(left.imdb_id) !== String(right.imdb_id)) {
        return true;
    }
    // 仅一侧有豆瓣身份时，缺少共同 TMDB 身份的异源同号记录不可直接合并。
    if ((leftDoubanId && !rightDoubanId && rightTmdb && !leftTmdb) ||
        (rightDoubanId && !leftDoubanId && leftTmdb && !rightTmdb)) {
        return true;
    }
    return false;
}

export function titleYearKey(kind, item) {
    const title = kind === 'tv' ? item?.name : item?.title;
    const key = typeof title === 'string' ? normalizeMatchTitle(title) : '';
    const year = String(getItemDate(kind, item)).slice(0, 4);
    return key && /^[0-9]{4}$/.test(year) ? year + '::' + key : null;
}

export function sharesCatalogIdentity(kind, left, right) {
    if (hasConflictingCatalogIdentity(kind, left, right)) return false;
    const subject = getRawDoubanMeta(kind, left).verifiedSubjectId;
    if (subject && subject === getRawDoubanMeta(kind, right).verifiedSubjectId) return true;
    const tmdb = positiveId(left?.tmdb_id);
    if (tmdb && tmdb === positiveId(right?.tmdb_id)) return true;
    const key = titleYearKey(kind, left);
    return Boolean(key && key === titleYearKey(kind, right));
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
    const primaryId = extractVerifiedDoubanSubjectId(primaryObj?.douban_link_google, primaryObj?.douban_link_verified);
    const secondaryId = extractVerifiedDoubanSubjectId(secondaryObj?.douban_link_google, secondaryObj?.douban_link_verified);
    const preferSecondary = primaryId
        ? secondaryId === primaryId && !hasValue(primaryObj.douban_rating) && hasValue(secondaryObj.douban_rating)
        : secondaryId || (!primaryObj?.douban_link_google && !hasValue(primaryObj?.douban_rating));
    const holder = preferSecondary ? secondaryObj : primaryObj;
    const top = preferSecondary ? secondaryCountSource : primaryCountSource;
    const counts = ratingCounts(holder, top);
    return {
        douban_link_google: String(holder?.douban_link_google || '').trim() || null,
        douban_link_verified: Boolean(preferSecondary ? secondaryId : primaryId),
        douban_rating: hasValue(holder?.douban_rating) ? holder.douban_rating : null,
        rating_count: counts.ratingCount,
        rating_star_count: counts.ratingStarCount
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
        const seasonNumber = normalizeSeasonNumber(season?.season_number) ?? index + 1;
        const targetIndex = result.findIndex((candidate, candidateIndex) =>
            (normalizeSeasonNumber(candidate?.season_number) ?? candidateIndex + 1) === seasonNumber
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
            season_number: seasonNumber,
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
            (idx) => sharesCatalogIdentity(kind, result[idx], normalizedItem)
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
    const numericTmdb = Number(positiveId(item?.tmdb_id));
    if (!Number.isSafeInteger(numericTmdb) || numericTmdb <= 0) {
        throw new Error(`Cannot allocate disjoint id without a valid real tmdb_id (got ${item?.tmdb_id})`);
    }
    let candidate = TMDB_COLLISION_ID_OFFSET + numericTmdb;
    if (!Number.isSafeInteger(candidate)) candidate = TMDB_COLLISION_ID_OFFSET;
    while (usedIds.has(String(candidate))) {
        candidate = candidate === Number.MAX_SAFE_INTEGER ? TMDB_COLLISION_ID_OFFSET : candidate + 1;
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

    const resolved = [...items];
    for (const [id, group] of groups.entries()) {
        if (!id || group.length <= 1) continue;

        const sorted = [...group].sort((a, b) => {
            const aVerified = getRawDoubanMeta(kind, a.item).verifiedSubjectId ? 1 : 0;
            const bVerified = getRawDoubanMeta(kind, b.item).verifiedSubjectId ? 1 : 0;
            if (aVerified !== bVerified) return bVerified - aVerified;
            // 同为无豆瓣身份时，优先让不能重新分配 ID 的作品保有原 ID。
            const movableDiff = Number(Boolean(positiveId(a.item.tmdb_id))) - Number(Boolean(positiveId(b.item.tmdb_id)));
            if (movableDiff) return movableDiff;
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
            if (!positiveId(contender.item.tmdb_id)) {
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

    if (kind !== 'tv') return resolved;

    // 首季 ID 有独立的命名空间。同一 TMDB 剧的重复首季合并，其余冲突只能移动无豆瓣身份的剧。
    const owners = new Map();
    const removed = new Set();
    for (const [index, item] of resolved.entries()) {
        const seasonId = getItemId(item.seasons?.[0]);
        if (!seasonId) continue;
        if (!owners.has(seasonId)) {
            owners.set(seasonId, index);
            continue;
        }
        const prior = owners.get(seasonId);
        const previous = resolved[prior];
        const verified = getRawDoubanMeta(kind, item).verifiedSubjectId;
        const previousVerified = getRawDoubanMeta(kind, previous).verifiedSubjectId;
        const sameVerified = Boolean(verified && verified === previousVerified);
        const tmdbId = positiveId(item.tmdb_id);
        const sameTmdb = Boolean(tmdbId && tmdbId === positiveId(previous.tmdb_id));
        const prevRawSeason = normalizeSeasonNumber(previous?.seasons?.[0]?.season_number);
        const currRawSeason = normalizeSeasonNumber(item?.seasons?.[0]?.season_number);
        const hasMissingVsExplicitSeason = (prevRawSeason === null) !== (currRawSeason === null);
        const sharedId = sameVerified || sameTmdb;
        const canMergeFirstSeason = !hasMissingVsExplicitSeason &&
            sharedId &&
            sharesCatalogIdentity(kind, previous, item);
        if (canMergeFirstSeason) {
            const merged = mergeDuplicate(kind, previous, item);
            if (verified || previousVerified) merged.id = previousVerified ? previous.id : item.id;
            resolved[prior] = merged;
            removed.add(index);
            continue;
        }
        const movePrior = verified || (!previousVerified && !positiveId(item.tmdb_id));
        const moveIndex = movePrior ? prior : index;
        const moving = resolved[moveIndex];
        if (getRawDoubanMeta(kind, moving).verifiedSubjectId || !positiveId(moving.tmdb_id)) {
            throw new Error('[tv] Unresolvable duplicate first season id=' + seasonId);
        }
        const newId = allocateDisjointTmdbId(usedIds, moving);
        usedIds.add(String(newId));
        const [first, ...rest] = moving.seasons;
        resolved[moveIndex] = { ...moving, seasons: [{ ...first, id: newId }, ...rest] };
        if (movePrior) owners.set(seasonId, index);
    }
    return resolved.filter((_, index) => !removed.has(index));
}
