import test from 'node:test';
import assert from 'node:assert/strict';

import {
    filterItemsByDatePolicy,
    isAcceptedCatalogDate,
    isPlaceholderFutureYear
} from '../scripts/catalog/date-policy.mjs';

const NOW = new Date('2026-12-24T00:00:00Z');

test('date policy rejects invalid calendar dates and placeholder future dates while accepting near and exact dates', () => {
    assert.equal(isAcceptedCatalogDate('2026-02-30', { minDate: '2020-01-01', now: NOW }), false);
    assert.equal(isAcceptedCatalogDate('2030-01-01', { minDate: '2020-01-01', now: NOW }), false);
    assert.equal(isAcceptedCatalogDate('2029-01-01', { minDate: '2020-01-01', now: NOW }), false);
    assert.equal(isAcceptedCatalogDate('2019-12-31', { minDate: '2020-01-01', now: NOW }), false);
    assert.equal(isAcceptedCatalogDate('2020-05-01', { minDate: '2020-01-01', now: NOW }), true);
    assert.equal(isAcceptedCatalogDate('2027-02-06', { minDate: '2025-01-01', now: NOW }), true);
    assert.equal(isAcceptedCatalogDate('2029-05-15', { minDate: '2020-01-01', now: NOW }), true);
    assert.equal(isPlaceholderFutureYear('2030', { now: NOW }), true);
    assert.equal(isPlaceholderFutureYear('2027', { now: NOW }), false);
});

test('filterItemsByDatePolicy filters TV and movie items using spec minDate', () => {
    const shows = [
        { id: 1, first_air_date: '2020-06-01' },
        { id: 2, first_air_date: '2030-01-01' },
        { id: 3, first_air_date: '2019-01-01' },
        { id: 4, first_air_date: '2026-02-30' },
        { id: 5, first_air_date: '2027-02-06' }
    ];
    assert.deepEqual(
        filterItemsByDatePolicy('tv', shows, { minDate: '2020-01-01', now: NOW }).map((item) => item.id),
        [1, 5]
    );
});
