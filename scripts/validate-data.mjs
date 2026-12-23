#!/usr/bin/env node

import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    getDoubanLink,
    getDoubanRating,
    getItemId,
    isPlaceholderFutureDate,
    isValidIsoDate
} from './lib/catalog-fields.mjs';

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATEGORY_SPECS = [
    { id: 'tv_cn', kind: 'tv', key: 'shows' },
    { id: 'movie_cn', kind: 'movie', key: 'movies' },
    { id: 'tv_cn_variety', kind: 'tv', key: 'shows' },
    { id: 'tv_kr', kind: 'tv', key: 'shows' },
    { id: 'tv_jp', kind: 'tv', key: 'shows' },
    { id: 'tv_us', kind: 'tv', key: 'shows' }
];
const REQUIRED_AUXILIARY_FILES = [
    'json/douban_top250.json',
    'json/douban_statuses.json',
    'json/maoyan_box_office.json',
    'json/maoyan_tv_heat.json',
    'json/build_report.json'
];
const DROP_FAILURE_THRESHOLD = 0.2;
const QUALITY_WARNING_THRESHOLD = 0.1;
const FUTURE_DATE_WARNING_DAYS = 550;
const EXPECTED_TOP250_COUNT = 250;
const DOUBAN_SUBJECT_URL_PATTERN = /^https:\/\/(?:movie\.douban\.com|m\.douban\.com\/movie)\/subject\/(\d+)\/?(?:[?#].*)?$/;

function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isValidIsoTimestamp(value) {
    if (typeof value !== 'string' || !value.trim()) return false;
    return Number.isFinite(Date.parse(value));
}

function requireFlagValue(argv, index, flagName) {
    const value = argv[index];
    if (!value?.trim() || value.startsWith('-')) {
        throw new Error(`Expected a valid ${flagName}`);
    }
    return value;
}

function parseArguments(argv) {
    const options = {
        rootDir: DEFAULT_ROOT_DIR,
        posterRoot: null,
        baselineRoot: null,
        baselineRef: 'HEAD',
        allowLargeDrop: false
    };

    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === '--root') {
            options.rootDir = path.resolve(requireFlagValue(argv, ++index, '--root'));
        } else if (argument === '--poster-root') {
            options.posterRoot = path.resolve(requireFlagValue(argv, ++index, '--poster-root'));
        } else if (argument === '--baseline-root') {
            options.baselineRoot = path.resolve(requireFlagValue(argv, ++index, '--baseline-root'));
        } else if (argument === '--baseline-ref') {
            options.baselineRef = requireFlagValue(argv, ++index, '--baseline-ref');
        } else if (argument === '--allow-large-drop') {
            options.allowLargeDrop = true;
        } else {
            throw new Error(`Unknown argument: ${argument}`);
        }
    }

    return options;
}

async function readJsonFile(rootDir, relativePath) {
    const text = await readFile(path.join(rootDir, relativePath), 'utf8');
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(`${relativePath}: invalid JSON (${error.message})`);
    }
}

function readBaselineJson(rootDir, baselineRef, relativePath) {
    if (baselineRef === null) return null;
    if (typeof baselineRef !== 'string' || !baselineRef.trim() || baselineRef.startsWith('-')) {
        throw new Error('Invalid configured baseline reference');
    }
    // 默认 maxBuffer 只有 1MB，complete 体量大时 spawnSync 会返回 status=null，
    // 之前会让「数量大幅缩水」的保护静默失效（2026-10-31 tv_cn 989→365 就是这样漏过去的）。
    const result = spawnSync('git', ['show', `${baselineRef}:${relativePath}`], {
        cwd: rootDir,
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024
    });
    if (result.status !== 0 || result.error) {
        throw new Error(`${relativePath}: configured baseline could not be read`);
    }
    try {
        return JSON.parse(result.stdout);
    } catch {
        throw new Error(`${relativePath}: configured baseline JSON is invalid`);
    }
}

function formatItemReference(item) {
    return `${getItemId(item)} (${item?.title || item?.name || 'untitled'})`;
}

function validateSeasonsShape(scope, kind, items, errors) {
    if (kind !== 'tv') return;
    for (const item of items) {
        if (item?.seasons === undefined) continue;
        if (!Array.isArray(item.seasons)) {
            errors.push(`${scope}: seasons must be an array for ${formatItemReference(item)}`);
            continue;
        }
        item.seasons.forEach((season, index) => {
            if (!isPlainObject(season)) {
                errors.push(`${scope}: seasons[${index}] must be an object for ${formatItemReference(item)}`);
            }
        });
    }
}

function validateVerifiedDoubanLinks(scope, kind, items, errors) {
    for (const item of items) {
        if (item?.douban_link_verified) {
            const link = String(item?.douban_link_google || '').trim();
            if (!DOUBAN_SUBJECT_URL_PATTERN.test(link)) {
                errors.push(`${scope}: verified Douban link is invalid for ${formatItemReference(item)} (douban_link_google)`);
            }
        }
        if (kind === 'tv' && Array.isArray(item?.seasons)) {
            item.seasons.forEach((season, index) => {
                if (!isPlainObject(season) || !season.douban_link_verified) return;
                const link = String(season.douban_link_google || '').trim();
                if (!DOUBAN_SUBJECT_URL_PATTERN.test(link)) {
                    errors.push(
                        `${scope}: verified Douban link is invalid for ${formatItemReference(item)} (seasons[${index}].douban_link_google)`
                    );
                }
            });
        }
    }
}

function collectItemDates(kind, item) {
    const entries = [];
    if (kind === 'tv') {
        if (item?.first_air_date !== undefined && item?.first_air_date !== null && String(item.first_air_date).trim() !== '') {
            entries.push({ field: 'first_air_date', value: String(item.first_air_date).trim() });
        }
        if (item?.last_air_date !== undefined && item?.last_air_date !== null && String(item.last_air_date).trim() !== '') {
            entries.push({ field: 'last_air_date', value: String(item.last_air_date).trim() });
        }
        if (Array.isArray(item?.seasons)) {
            item.seasons.forEach((season, index) => {
                if (!isPlainObject(season)) return;
                if (season.air_date !== undefined && season.air_date !== null && String(season.air_date).trim() !== '') {
                    entries.push({ field: `seasons[${index}].air_date`, value: String(season.air_date).trim() });
                }
            });
        }
    } else if (item?.release_date !== undefined && item?.release_date !== null && String(item.release_date).trim() !== '') {
        entries.push({ field: 'release_date', value: String(item.release_date).trim() });
    }
    return entries;
}

function validateDates(scope, kind, items, errors, warnings, now) {
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    for (const item of items) {
        for (const { field, value } of collectItemDates(kind, item)) {
            if (!isValidIsoDate(value)) {
                errors.push(`${scope}: invalid calendar date for ${formatItemReference(item)} (${field}): ${value}`);
                continue;
            }
            const [year, month, day] = value.split('-').map(Number);
            const releaseUtc = Date.UTC(year, month - 1, day);
            const daysAhead = Math.floor((releaseUtc - todayUtc) / 86_400_000);
            if (isPlaceholderFutureDate(value, now, FUTURE_DATE_WARNING_DAYS)) {
                errors.push(
                    `${scope}: placeholder future date for ${formatItemReference(item)} (${field}): ${value} (${daysAhead} days ahead)`
                );
            } else if (daysAhead > FUTURE_DATE_WARNING_DAYS) {
                warnings.push(
                    `${scope}: unusually distant release date for ${formatItemReference(item)} (${field}): ${value} (${daysAhead} days ahead)`
                );
            }
        }
    }
}

function computeQuality(kind, items) {
    const total = items.length || 1;
    const missingRating = items.filter((item) => !getDoubanRating(kind, item)).length;
    const missingDoubanLink = items.filter((item) => !getDoubanLink(kind, item)).length;
    return {
        rating: missingRating / total,
        douban_link: missingDoubanLink / total
    };
}

function validateUniqueIds(scope, items, errors) {
    const seen = new Set();
    for (const item of items) {
        const id = getItemId(item);
        if (!id) {
            errors.push(`${scope}: item is missing id`);
            continue;
        }
        if (seen.has(id)) errors.push(`${scope}: duplicate id ${id}`);
        seen.add(id);
    }
    return seen;
}

function validateRequiredTotalItems(relativePath, payload, actualCount, errors) {
    if (!isPlainObject(payload?.metadata)) {
        errors.push(`${relativePath}: missing metadata object`);
        return;
    }
    const totalItems = payload.metadata.total_items;
    if (!Number.isInteger(totalItems)) {
        errors.push(`${relativePath}: metadata.total_items is required and must be an integer`);
        return;
    }
    if (totalItems !== actualCount) {
        errors.push(
            `${relativePath}: metadata.total_items (${totalItems}) does not match item count (${actualCount})`
        );
    }
}

function collectItemPosterPaths(kind, item) {
    const candidates = [];
    if (item?.poster_path !== undefined && item?.poster_path !== null) {
        candidates.push({ field: 'poster_path', value: item.poster_path });
    }
    if (kind === 'tv' && Array.isArray(item?.seasons)) {
        item.seasons.forEach((season, index) => {
            if (!isPlainObject(season)) return;
            if (season.poster_path !== undefined && season.poster_path !== null) {
                candidates.push({ field: `seasons[${index}].poster_path`, value: season.poster_path });
            }
        });
    }
    return candidates;
}

async function resolveSafeLocalPosterFile(candidateRoot, posterPath) {
    const postersRoot = path.resolve(candidateRoot, 'posters');
    const absolutePath = path.resolve(candidateRoot, posterPath);
    if (!absolutePath.startsWith(`${postersRoot}${path.sep}`)) {
        return { valid: false, reason: 'escapes' };
    }
    try {
        const linkInfo = await lstat(absolutePath);
        if (!linkInfo.isFile() && !linkInfo.isSymbolicLink()) {
            return { valid: false, reason: 'not_file' };
        }
        const realPostersRoot = await realpath(postersRoot);
        const realTarget = await realpath(absolutePath);
        if (!realTarget.startsWith(`${realPostersRoot}${path.sep}`)) {
            return { valid: false, reason: 'escapes' };
        }
        const targetInfo = await stat(realTarget);
        if (!targetInfo.isFile()) {
            return { valid: false, reason: 'not_file' };
        }
        return { valid: true };
    } catch {
        return { valid: false, reason: 'missing' };
    }
}

async function validatePosterPaths(rootDir, posterRoot, scope, kind, items, errors) {
    const postersRoot = path.resolve(rootDir, 'posters');
    const seen = new Set();

    for (const item of items) {
        for (const { field, value } of collectItemPosterPaths(kind, item)) {
            const posterPath = String(value || '').trim();
            if (!posterPath || /^https?:\/\//.test(posterPath)) continue;
            if (posterPath.startsWith('/posters/')) {
                errors.push(`${scope}: poster path must not start with leading slash (${field}): ${posterPath}`);
                continue;
            }
            if (posterPath.startsWith('/')) continue;
            if (posterPath !== 'posters' && !posterPath.startsWith('posters/')) continue;

            if (seen.has(posterPath)) continue;
            seen.add(posterPath);

            const absolutePath = path.resolve(rootDir, posterPath);
            if (!absolutePath.startsWith(`${postersRoot}${path.sep}`)) {
                errors.push(`${scope}: poster path escapes posters/ (${field}): ${posterPath}`);
                continue;
            }

            let found = false;
            let escaped = false;
            let notFile = false;
            for (const candidateRoot of [rootDir, posterRoot].filter(Boolean)) {
                const check = await resolveSafeLocalPosterFile(candidateRoot, posterPath);
                if (check.valid) {
                    found = true;
                    break;
                }
                if (check.reason === 'escapes') escaped = true;
                else if (check.reason === 'not_file') notFile = true;
            }
            if (escaped) {
                errors.push(`${scope}: poster path escapes posters/ (${field}): ${posterPath}`);
            } else if (notFile) {
                errors.push(`${scope}: poster path is not a regular file (${field}): ${posterPath}`);
            } else if (!found) {
                errors.push(`${scope}: missing local poster (${field}) ${posterPath}`);
            }
        }
    }
}

async function validateTop250Payload(rootDir, posterRoot, top250, errors) {
    if (!Array.isArray(top250.movies) || top250.movies.length === 0) {
        errors.push('douban_top250: movies collection is empty');
        return;
    }

    validateRequiredTotalItems('json/douban_top250.json', top250, top250.movies.length, errors);
    if (top250.movies.length !== EXPECTED_TOP250_COUNT) {
        errors.push(`douban_top250: expected ${EXPECTED_TOP250_COUNT} movies, got ${top250.movies.length}`);
    }

    validateUniqueIds('douban_top250', top250.movies, errors);
    const seenRanks = new Set();
    for (const movie of top250.movies) {
        const isSafePositiveId = Number.isSafeInteger(movie?.id) && movie.id > 0;
        if (!isSafePositiveId) {
            errors.push(`douban_top250: id must be a positive safe integer for ${formatItemReference(movie)}`);
        }

        const rank = Number(movie?.top250_rank);
        if (!Number.isInteger(rank) || rank < 1 || rank > EXPECTED_TOP250_COUNT) {
            errors.push(`douban_top250: invalid top250_rank for ${formatItemReference(movie)}: ${movie?.top250_rank}`);
        } else if (seenRanks.has(rank)) {
            errors.push(`douban_top250: duplicate top250_rank ${rank}`);
        } else {
            seenRanks.add(rank);
        }

        const link = String(movie?.douban_link_google || '').trim();
        const linkMatch = link.match(DOUBAN_SUBJECT_URL_PATTERN);
        if (!linkMatch || movie?.douban_link_verified !== true || (isSafePositiveId && Number(linkMatch[1]) !== movie.id)) {
            errors.push(`douban_top250: invalid or mismatched verified Douban link for ${formatItemReference(movie)}`);
        }

        const posterPath = String(movie?.poster_path || '').trim();
        if (!posterPath || !posterPath.startsWith('posters/') || posterPath === 'posters/') {
            errors.push(`douban_top250: missing local poster path for ${formatItemReference(movie)}`);
        }
    }
    for (let rank = 1; rank <= EXPECTED_TOP250_COUNT; rank += 1) {
        if (!seenRanks.has(rank)) {
            errors.push(`douban_top250: missing top250_rank ${rank}`);
        }
    }
    await validatePosterPaths(rootDir, posterRoot, 'douban_top250', 'movie', top250.movies, errors);
}

export async function validateData(options = {}) {
    const rootDir = path.resolve(options.rootDir || DEFAULT_ROOT_DIR);
    const baselineRef = options.baselineRef === undefined ? 'HEAD' : options.baselineRef;
    const posterRoot = options.posterRoot ? path.resolve(options.posterRoot) : null;
    const baselineRoot = options.baselineRoot ? path.resolve(options.baselineRoot) : posterRoot || rootDir;
    const allowLargeDrop = Boolean(options.allowLargeDrop);
    const now = options.now ? new Date(options.now) : new Date();
    const errors = [];
    const warnings = [];
    const categories = [];
    const categoryCounts = new Map();

    for (const spec of CATEGORY_SPECS) {
        const latestPath = `json/${spec.id}_latest.json`;
        const completePath = `json/${spec.id}_complete.json`;
        const latestPayload = await readJsonFile(rootDir, latestPath);
        const completePayload = await readJsonFile(rootDir, completePath);
        const latestItems = latestPayload?.[spec.key];
        const completeItems = completePayload?.[spec.key];

        if (!Array.isArray(latestItems)) errors.push(`${latestPath}: missing ${spec.key} array`);
        if (!Array.isArray(completeItems)) errors.push(`${completePath}: missing ${spec.key} array`);
        if (!Array.isArray(latestItems) || !Array.isArray(completeItems)) continue;
        if (latestItems.length === 0) errors.push(`${latestPath}: collection is empty`);
        if (completeItems.length === 0) errors.push(`${completePath}: collection is empty`);

        validateRequiredTotalItems(latestPath, latestPayload, latestItems.length, errors);
        validateRequiredTotalItems(completePath, completePayload, completeItems.length, errors);

        const latestIds = validateUniqueIds(`${spec.id}/latest`, latestItems, errors);
        const completeIds = validateUniqueIds(`${spec.id}/complete`, completeItems, errors);
        for (const id of latestIds) {
            if (!completeIds.has(id)) errors.push(`${spec.id}: latest id ${id} is missing from complete`);
        }

        validateSeasonsShape(`${spec.id}/latest`, spec.kind, latestItems, errors);
        validateSeasonsShape(`${spec.id}/complete`, spec.kind, completeItems, errors);
        await validatePosterPaths(rootDir, posterRoot, `${spec.id}/latest`, spec.kind, latestItems, errors);
        await validatePosterPaths(rootDir, posterRoot, `${spec.id}/complete`, spec.kind, completeItems, errors);
        validateVerifiedDoubanLinks(`${spec.id}/latest`, spec.kind, latestItems, errors);
        validateVerifiedDoubanLinks(`${spec.id}/complete`, spec.kind, completeItems, errors);
        validateDates(`${spec.id}/latest`, spec.kind, latestItems, errors, warnings, now);
        validateDates(`${spec.id}/complete`, spec.kind, completeItems, errors, warnings, now);

        let baselineItems;
        if (baselineRef !== null) {
            try {
                const payload = readBaselineJson(baselineRoot, baselineRef, completePath);
                baselineItems = payload?.[spec.key];
                if (!Array.isArray(baselineItems) || !baselineItems.length) {
                    errors.push(`${completePath}: baseline requires a non-empty ${spec.key} array`);
                    baselineItems = undefined;
                } else {
                    validateUniqueIds(`${spec.id}/baseline`, baselineItems, errors);
                }
            } catch (error) {
                errors.push(error.message);
            }
        }
        if (baselineItems?.length) {
            const dropRate = (baselineItems.length - completeItems.length) / baselineItems.length;
            if (dropRate > DROP_FAILURE_THRESHOLD && !allowLargeDrop) {
                errors.push(
                    `${spec.id}: complete count dropped ${(dropRate * 100).toFixed(1)}% ` +
                        `(${baselineItems.length} -> ${completeItems.length})`
                );
            }

            const currentQuality = computeQuality(spec.kind, completeItems);
            const baselineQuality = computeQuality(spec.kind, baselineItems);
            for (const field of ['rating', 'douban_link']) {
                const increase = currentQuality[field] - baselineQuality[field];
                if (increase > QUALITY_WARNING_THRESHOLD) {
                    warnings.push(`${spec.id}: missing ${field} increased ${(increase * 100).toFixed(1)} percentage points`);
                }
            }
        }

        categories.push({ id: spec.id, latest: latestItems.length, complete: completeItems.length });
        categoryCounts.set(spec.id, { latest: latestItems.length, complete: completeItems.length });
    }

    const auxiliaryPayloads = new Map();
    for (const relativePath of REQUIRED_AUXILIARY_FILES) {
        const payload = await readJsonFile(rootDir, relativePath);
        if (!isPlainObject(payload)) {
            errors.push(`${relativePath}: expected an object payload`);
        } else {
            auxiliaryPayloads.set(relativePath, payload);
        }
    }

    const top250 = auxiliaryPayloads.get('json/douban_top250.json');
    if (top250) {
        await validateTop250Payload(rootDir, posterRoot, top250, errors);
    }

    const statuses = auxiliaryPayloads.get('json/douban_statuses.json');
    if (statuses) {
        if (!isPlainObject(statuses.statuses)) {
            errors.push('douban_statuses: missing statuses object');
        } else {
            validateRequiredTotalItems(
                'json/douban_statuses.json',
                statuses,
                Object.keys(statuses.statuses).length,
                errors
            );
        }
    }

    const boxOffice = auxiliaryPayloads.get('json/maoyan_box_office.json');
    if (boxOffice) {
        if (!Array.isArray(boxOffice.movies)) {
            errors.push('maoyan_box_office: missing movies array');
        } else {
            validateRequiredTotalItems('json/maoyan_box_office.json', boxOffice, boxOffice.movies.length, errors);
            if (boxOffice.metadata?.status === 'stale_upstream' && !isValidIsoTimestamp(boxOffice.metadata.last_updated)) {
                errors.push('maoyan_box_office: stale_upstream requires a valid metadata.last_updated timestamp');
            }
            if (boxOffice.movies.length === 0) {
                errors.push('maoyan_box_office: movies collection is empty');
            }
            boxOffice.movies.forEach((movie, index) => {
                if (typeof movie?.movie_name !== 'string' || !movie.movie_name.trim()) {
                    errors.push(`maoyan_box_office: row ${index} is missing valid movie_name`);
                }
            });
        }
    }

    const tvHeat = auxiliaryPayloads.get('json/maoyan_tv_heat.json');
    if (tvHeat) {
        if (!Array.isArray(tvHeat.series)) {
            errors.push('maoyan_tv_heat: missing series array');
        } else {
            validateRequiredTotalItems('json/maoyan_tv_heat.json', tvHeat, tvHeat.series.length, errors);
            if (tvHeat.metadata?.status === 'stale_upstream' && !isValidIsoTimestamp(tvHeat.metadata.last_updated)) {
                errors.push('maoyan_tv_heat: stale_upstream requires a valid metadata.last_updated timestamp');
            }
            if (tvHeat.series.length === 0) {
                errors.push('maoyan_tv_heat: series collection is empty');
            }
            tvHeat.series.forEach((item, index) => {
                if (typeof item?.series_name !== 'string' || !item.series_name.trim()) {
                    errors.push(`maoyan_tv_heat: row ${index} is missing valid series_name`);
                }
            });
        }
    }

    const buildReport = auxiliaryPayloads.get('json/build_report.json');
    if (buildReport) {
        const reportCategories = Array.isArray(buildReport.categories) ? buildReport.categories : [];
        if (!Array.isArray(buildReport.categories)) {
            errors.push('build_report: categories must be an array');
        }
        if (buildReport.schema_version !== 2) errors.push('build_report: schema_version must be 2');
        if (!isPlainObject(buildReport.latest_run)) {
            errors.push('build_report: missing latest_run object');
        }
        if (!isPlainObject(buildReport.task_statuses)) {
            errors.push('build_report: missing task_statuses object');
        }
        const reportCategoryIds = new Set(reportCategories.map((entry) => entry?.id));
        for (const spec of CATEGORY_SPECS) {
            if (!reportCategoryIds.has(spec.id)) errors.push(`build_report: missing category ${spec.id}`);
            const reportEntry = reportCategories.find((entry) => entry?.id === spec.id);
            const expectedCounts = categoryCounts.get(spec.id);
            if (!reportEntry || !expectedCounts) continue;
            if (reportEntry.counts?.latest !== expectedCounts.latest) {
                errors.push(`build_report: ${spec.id} latest count is stale`);
            }
            if (reportEntry.counts?.complete !== expectedCounts.complete) {
                errors.push(`build_report: ${spec.id} complete count is stale`);
            }
            if (reportEntry.quality?.total_items !== expectedCounts.complete) {
                errors.push(`build_report: ${spec.id} quality total is stale`);
            }
        }
    }

    return { errors, warnings, categories };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const options = parseArguments(process.argv.slice(2));
    const result = await validateData(options);
    for (const warning of result.warnings) console.warn(`WARNING: ${warning}`);
    for (const error of result.errors) console.error(`ERROR: ${error}`);
    for (const category of result.categories) {
        console.log(`${category.id}: latest=${category.latest} complete=${category.complete}`);
    }
    if (result.errors.length > 0) process.exitCode = 1;
    else console.log(`Data validation passed (${result.warnings.length} warnings).`);
}
