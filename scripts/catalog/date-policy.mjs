import { getItemDate, isPlaceholderFutureDate, isValidIsoDate } from '../lib/catalog-fields.mjs';

export const DEFAULT_PLACEHOLDER_THRESHOLD_DAYS = 550;

export function isAcceptedCatalogDate(
    dateText,
    {
        minDate = null,
        now = new Date(),
        placeholderThresholdDays = DEFAULT_PLACEHOLDER_THRESHOLD_DAYS
    } = {}
) {
    const value = String(dateText || '').trim();
    if (!isValidIsoDate(value)) return false;
    if (minDate && value < minDate) return false;
    if (isPlaceholderFutureDate(value, now, placeholderThresholdDays)) return false;
    return true;
}

export function isPlaceholderFutureYear(
    year,
    {
        now = new Date(),
        placeholderThresholdDays = DEFAULT_PLACEHOLDER_THRESHOLD_DAYS
    } = {}
) {
    const text = String(year || '').trim();
    if (!/^\d{4}$/.test(text)) return false;
    return isPlaceholderFutureDate(`${text}-01-01`, now, placeholderThresholdDays);
}

export function filterItemsByDatePolicy(kind, items, options = {}) {
    if (!Array.isArray(items)) return [];
    return items.filter((item) => isAcceptedCatalogDate(getItemDate(kind, item), options));
}
