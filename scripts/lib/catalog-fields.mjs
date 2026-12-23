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
    return kind === 'tv'
        ? Boolean(item?.seasons?.[0]?.douban_link_verified || item?.douban_link_verified)
        : Boolean(item?.douban_link_verified);
}

export function normalizeMatchTitle(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200d\ufeff]/g, '')
        .replace(/[\s:：·•'"’“”.,，、!！?？\-—–_()（）\[\]【】《》]/g, '')
        .trim();
}

export function isPlaceholderFutureDate(dateText, now = new Date(), thresholdDays = 550) {
    const value = String(dateText || '').trim();
    const match = value.match(/^(\d{4})-01-01$/);
    if (!match) return false;
    const reference = now instanceof Date ? now : new Date(now);
    const todayUtc = Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth(), reference.getUTCDate());
    const releaseUtc = Date.UTC(Number(match[1]), 0, 1);
    const daysAhead = Math.floor((releaseUtc - todayUtc) / 86_400_000);
    return daysAhead > thresholdDays;
}
