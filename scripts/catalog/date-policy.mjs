import { getItemDate, isPlaceholderFutureDate, isValidIsoDate } from '../lib/catalog-fields.mjs';

export const DEFAULT_PLACEHOLDER_THRESHOLD_DAYS = 550;

function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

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

export function isItemAcceptedByDatePolicy(kind, item, options = {}) {
    if (!isPlainObject(item)) return false;
    const {
        minDate = null,
        now = new Date(),
        placeholderThresholdDays = DEFAULT_PLACEHOLDER_THRESHOLD_DAYS
    } = options;

    const primaryDate = getItemDate(kind, item);
    if (!isAcceptedCatalogDate(primaryDate, { minDate, now, placeholderThresholdDays })) {
        return false;
    }

    if (kind === 'tv') {
        if (item.last_air_date !== undefined && item.last_air_date !== null && String(item.last_air_date).trim() !== '') {
            const lastAirDate = String(item.last_air_date).trim();
            if (!isValidIsoDate(lastAirDate) || isPlaceholderFutureDate(lastAirDate, now, placeholderThresholdDays)) {
                return false;
            }
        }
        if (Array.isArray(item.seasons)) {
            for (const season of item.seasons) {
                if (!isPlainObject(season)) return false;
                if (season.air_date !== undefined && season.air_date !== null && String(season.air_date).trim() !== '') {
                    const airDate = String(season.air_date).trim();
                    if (!isValidIsoDate(airDate) || isPlaceholderFutureDate(airDate, now, placeholderThresholdDays)) {
                        return false;
                    }
                }
            }
        }
    }

    return true;
}

export function filterItemsByDatePolicy(kind, items, options = {}) {
    if (!Array.isArray(items)) return [];
    return items.filter((item) => isItemAcceptedByDatePolicy(kind, item, options));
}

export function areAllItemsAcceptedByDatePolicy(kind, items, options = {}) {
    if (!Array.isArray(items) || items.length === 0) return false;
    return items.every((item) => isItemAcceptedByDatePolicy(kind, item, options));
}
