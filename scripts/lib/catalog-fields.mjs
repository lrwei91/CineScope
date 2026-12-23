export function getItemId(item) {
    if (item?.id === undefined || item?.id === null || String(item.id).trim() === '') return '';
    return String(item.id);
}

export function getItemDate(kind, item) {
    return kind === 'tv' ? item?.first_air_date || item?.seasons?.[0]?.air_date || '' : item?.release_date || '';
}

export function getPosterPath(kind, item) {
    return kind === 'tv' ? item?.seasons?.[0]?.poster_path || item?.poster_path || '' : item?.poster_path || '';
}

export function getDoubanRating(kind, item) {
    return kind === 'tv' ? item?.seasons?.[0]?.douban_rating || item?.douban_rating || '' : item?.douban_rating || '';
}

export function getDoubanLink(kind, item) {
    return kind === 'tv'
        ? item?.seasons?.[0]?.douban_link_google || item?.douban_link_google || ''
        : item?.douban_link_google || '';
}

export function getDoubanLinkVerified(kind, item) {
    if (kind === 'tv') {
        const seasonLink = String(item?.seasons?.[0]?.douban_link_google || '').trim();
        if (seasonLink) {
            return Boolean(item?.seasons?.[0]?.douban_link_verified);
        }
    }
    return Boolean(item?.douban_link_verified);
}

export function normalizeMatchTitle(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200d\ufeff]/g, '')
        .replace(/[\s:：·•'"’“”.,，、!！?？\-—–_()（）\[\]【】《》]/g, '')
        .trim();
}

function parseStrictIsoDateUtc(dateText) {
    const value = String(dateText || '').trim();
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const utcMs = Date.UTC(year, month - 1, day);
    const check = new Date(utcMs);
    if (
        check.getUTCFullYear() !== year ||
        check.getUTCMonth() !== month - 1 ||
        check.getUTCDate() !== day
    ) {
        return null;
    }
    return { year, month, day, utcMs };
}

export function isValidIsoDate(dateText) {
    return parseStrictIsoDateUtc(dateText) !== null;
}

export function isPlaceholderFutureDate(dateText, now = new Date(), thresholdDays = 550) {
    const parsed = parseStrictIsoDateUtc(dateText);
    if (!parsed || parsed.month !== 1 || parsed.day !== 1) return false;
    const reference = now instanceof Date ? now : new Date(now);
    const todayUtc = Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth(), reference.getUTCDate());
    const daysAhead = Math.floor((parsed.utcMs - todayUtc) / 86_400_000);
    return daysAhead > thresholdDays;
}
