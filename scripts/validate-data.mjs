#!/usr/bin/env node

import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    getDoubanLink,
    getDoubanLinkVerified,
    getDoubanRating,
    getItemDate,
    getItemId,
    isPlaceholderFutureDate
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
const DOUBAN_SUBJECT_URL_PATTERN = /^https:\/\/(?:movie\.douban\.com|m\.douban\.com\/movie)\/subject\/\d+\/?(?:[?#].*)?$/;

function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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

function validateVerifiedDoubanLinks(spec, items, errors) {
    for (const item of items) {
        if (!getDoubanLinkVerified(spec.kind, item)) continue;
        const link = String(getDoubanLink(spec.kind, item) || '').trim();
        if (!DOUBAN_SUBJECT_URL_PATTERN.test(link)) {
            errors.push(`${spec.id}: verified Douban link is invalid for ${formatItemReference(item)}`);
        }
    }
}

function validateFutureDates(spec, items, errors, warnings, now) {
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    for (const item of items) {
        const value = String(getItemDate(spec.kind, item) || '');
        const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!match) continue;
        const releaseUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
        const daysAhead = Math.floor((releaseUtc - todayUtc) / 86_400_000);
        if (isPlaceholderFutureDate(value, now, FUTURE_DATE_WARNING_DAYS)) {
            errors.push(
                `${spec.id}: placeholder future date for ${formatItemReference(item)}: ${value} (${daysAhead} days ahead)`
            );
        } else if (daysAhead > FUTURE_DATE_WARNING_DAYS) {
            warnings.push(
                `${spec.id}: unusually distant release date for ${formatItemReference(item)}: ${value} (${daysAhead} days ahead)`
            );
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

function validateMetadataTotalItems(relativePath, payload, items, errors) {
    if (!isPlainObject(payload?.metadata) || payload.metadata.total_items === undefined) return;
    if (payload.metadata.total_items !== items.length) {
        errors.push(
            `${relativePath}: metadata.total_items (${payload.metadata.total_items}) does not match item count (${items.length})`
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
            if (season?.poster_path !== undefined && season?.poster_path !== null) {
                candidates.push({ field: `seasons[${index}].poster_path`, value: season.poster_path });
            }
        });
    }
    return candidates;
}

async function validatePosterPaths(rootDir, posterRoot, spec, level, items, errors) {
    const postersRoot = path.resolve(rootDir, 'posters');
    const seen = new Set();

    for (const item of items) {
        for (const { field, value } of collectItemPosterPaths(spec.kind, item)) {
            const posterPath = String(value || '').trim();
            if (!posterPath || /^https?:\/\//.test(posterPath)) continue;
            if (posterPath.startsWith('/posters/')) {
                errors.push(`${spec.id}/${level}: poster path must not start with leading slash (${field}): ${posterPath}`);
                continue;
            }
            if (posterPath.startsWith('/')) continue;
            if (!posterPath.startsWith('posters/')) continue;

            const dedupeKey = `${posterPath}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);

            const absolutePath = path.resolve(rootDir, posterPath);
            if (absolutePath !== postersRoot && !absolutePath.startsWith(`${postersRoot}${path.sep}`)) {
                errors.push(`${spec.id}/${level}: poster path escapes posters/ (${field}): ${posterPath}`);
                continue;
            }

            let found = false;
            for (const candidateRoot of [rootDir, posterRoot].filter(Boolean)) {
                try {
                    await access(path.resolve(candidateRoot, posterPath));
                    found = true;
                    break;
                } catch {
                    // Try the next root.
                }
            }
            if (!found) {
                errors.push(`${spec.id}/${level}: missing local poster (${field}) ${posterPath}`);
            }
        }
    }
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

        validateMetadataTotalItems(latestPath, latestPayload, latestItems, errors);
        validateMetadataTotalItems(completePath, completePayload, completeItems, errors);

        const latestIds = validateUniqueIds(`${spec.id}/latest`, latestItems, errors);
        const completeIds = validateUniqueIds(`${spec.id}/complete`, completeItems, errors);
        for (const id of latestIds) {
            if (!completeIds.has(id)) errors.push(`${spec.id}: latest id ${id} is missing from complete`);
        }

        await validatePosterPaths(rootDir, posterRoot, spec, 'latest', latestItems, errors);
        await validatePosterPaths(rootDir, posterRoot, spec, 'complete', completeItems, errors);
        validateVerifiedDoubanLinks(spec, completeItems, errors);
        validateFutureDates(spec, completeItems, errors, warnings, now);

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
        if (!Array.isArray(top250.movies) || top250.movies.length === 0) {
            errors.push('douban_top250: movies collection is empty');
        } else {
            validateUniqueIds('douban_top250', top250.movies, errors);
            validateMetadataTotalItems('json/douban_top250.json', top250, top250.movies, errors);
        }
    }

    const statuses = auxiliaryPayloads.get('json/douban_statuses.json');
    if (statuses && !isPlainObject(statuses.statuses)) {
        errors.push('douban_statuses: missing statuses object');
    }

    const boxOffice = auxiliaryPayloads.get('json/maoyan_box_office.json');
    if (boxOffice) {
        if (!isPlainObject(boxOffice.metadata)) errors.push('maoyan_box_office: missing metadata object');
        if (!Array.isArray(boxOffice.movies)) errors.push('maoyan_box_office: missing movies array');
        else validateMetadataTotalItems('json/maoyan_box_office.json', boxOffice, boxOffice.movies, errors);
    }

    const tvHeat = auxiliaryPayloads.get('json/maoyan_tv_heat.json');
    if (tvHeat) {
        if (!isPlainObject(tvHeat.metadata)) errors.push('maoyan_tv_heat: missing metadata object');
        if (!Array.isArray(tvHeat.series)) errors.push('maoyan_tv_heat: missing series array');
        else validateMetadataTotalItems('json/maoyan_tv_heat.json', tvHeat, tvHeat.series, errors);
    }

    const buildReport = auxiliaryPayloads.get('json/build_report.json');
    if (buildReport) {
        if (!Array.isArray(buildReport.categories)) errors.push('build_report: categories must be an array');
        if (buildReport.schema_version !== 2) errors.push('build_report: schema_version must be 2');
        if (!isPlainObject(buildReport.latest_run)) {
            errors.push('build_report: missing latest_run object');
        }
        if (!isPlainObject(buildReport.task_statuses)) {
            errors.push('build_report: missing task_statuses object');
        }
        const reportCategoryIds = new Set((buildReport.categories || []).map((entry) => entry?.id));
        for (const spec of CATEGORY_SPECS) {
            if (!reportCategoryIds.has(spec.id)) errors.push(`build_report: missing category ${spec.id}`);
            const reportEntry = (buildReport.categories || []).find((entry) => entry?.id === spec.id);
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
