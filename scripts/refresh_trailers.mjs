#!/usr/bin/env node

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCategorySpecs } from './catalog/category-specs.mjs';
import { applyCatalogTrailers } from './catalog/trailers.mjs';
import {
    loadBilibiliTrailerDataset,
    searchTrailerRowsForCatalogWithCache
} from './lib/bilibili-trailers.mjs';
import { finalizeBuildReport } from './lib/build-report.mjs';
import { readJson, writeJson } from './lib/write-json.mjs';

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TRAILER_CATEGORIES = ['movie_cn', 'tv_cn'];

function getBooleanEnv(name, fallback = false) {
    const raw = process.env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function getNumberEnv(name, fallback) {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

export function buildTrailerRuntimeConfig(overrides = {}) {
    return {
        forceBootstrap: getBooleanEnv('BILIBILI_TRAILER_FORCE_BOOTSTRAP', false),
        bootstrapPageLimit: getNumberEnv('BILIBILI_TRAILER_BOOTSTRAP_PAGE_LIMIT', 8),
        incrementalPageLimit: getNumberEnv('BILIBILI_TRAILER_INCREMENTAL_PAGE_LIMIT', 4),
        requestDelayMs: getNumberEnv('BILIBILI_TRAILER_REQUEST_DELAY_MS', 1200),
        requestJitterMs: getNumberEnv('BILIBILI_TRAILER_REQUEST_JITTER_MS', 400),
        maxRetries: getNumberEnv('BILIBILI_TRAILER_MAX_RETRIES', 3),
        retryBaseDelayMs: getNumberEnv('BILIBILI_TRAILER_RETRY_BASE_DELAY_MS', 3000),
        enableSearchFallback: getBooleanEnv('BILIBILI_TRAILER_ENABLE_SEARCH_FALLBACK', false),
        requestTimeoutMs: getNumberEnv('BILIBILI_TRAILER_REQUEST_TIMEOUT_MS', 15000),
        ...overrides
    };
}

function requireFlagValue(argv, index, flagName) {
    const value = argv[index];
    if (!value?.trim() || value.startsWith('-')) {
        throw new Error(`Expected a valid value for ${flagName}`);
    }
    return value;
}

export function parseArguments(argv = []) {
    const options = {
        categories: null,
        outputRoot: null,
        projectRoot: null,
        dryRun: false
    };

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--categories') {
            options.categories = requireFlagValue(argv, ++index, '--categories')
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean);
        } else if (arg === '--output-root') {
            options.outputRoot = path.resolve(requireFlagValue(argv, ++index, '--output-root'));
        } else if (arg === '--project-root') {
            options.projectRoot = path.resolve(requireFlagValue(argv, ++index, '--project-root'));
        } else if (arg === '--dry-run') {
            options.dryRun = true;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    return options;
}

function resolveRequestedCategoryIds(categories) {
    if (Array.isArray(categories) && categories.length > 0) {
        return [...new Set(categories.map((id) => String(id).trim()).filter(Boolean))];
    }
    const envRaw = process.env.TRAILER_CATEGORIES || process.env.CATEGORY_IDS || '';
    const fromEnv = envRaw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    return fromEnv.length > 0 ? [...new Set(fromEnv)] : [...DEFAULT_TRAILER_CATEGORIES];
}

function itemsTrailersChanged(beforeItems, afterItems) {
    if (!Array.isArray(beforeItems) || !Array.isArray(afterItems) || beforeItems.length !== afterItems.length) {
        return true;
    }
    for (let index = 0; index < beforeItems.length; index += 1) {
        const before = JSON.stringify(beforeItems[index]?.trailers ?? null);
        const after = JSON.stringify(afterItems[index]?.trailers ?? null);
        if (before !== after) return true;
    }
    return false;
}

function updatePayloadWithTrailers(payload, payloadKey, nextItems, timestampIso) {
    const metadata = payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {};
    return {
        ...payload,
        metadata: {
            ...metadata,
            last_updated: timestampIso,
            total_items: nextItems.length
        },
        [payloadKey]: nextItems
    };
}

function updateBuildReportForTrailers(previousReport, categorySummaries, startedAt, completedAt) {
    const base = previousReport && typeof previousReport === 'object' ? { ...previousReport } : {};
    const existingCategories = Array.isArray(base.categories) ? base.categories.map((entry) => ({ ...entry })) : [];
    const refreshedIds = categorySummaries.map((entry) => entry.id);

    for (const summary of categorySummaries) {
        const existingIndex = existingCategories.findIndex((entry) => entry?.id === summary.id);
        if (existingIndex >= 0) {
            const current = existingCategories[existingIndex];
            existingCategories[existingIndex] = {
                ...current,
                counts: {
                    ...(current.counts || {}),
                    complete: summary.completeCount,
                    latest: summary.latestCount
                },
                quality: {
                    ...(current.quality || {}),
                    total_items: summary.completeCount
                },
                trailers: {
                    status: summary.status,
                    degraded: summary.degraded,
                    complete_changed: summary.completeChanged,
                    latest_changed: summary.latestChanged,
                    updated_at: completedAt.toISOString()
                }
            };
        }
    }

    const anyDegraded = categorySummaries.some((entry) => entry.degraded);
    const preservedLastFullBuild =
        base.last_full_build ||
        (base.metadata?.mode === 'full'
            ? {
                  started_at: base.metadata.started_at || null,
                  completed_at: base.completed_at || null,
                  category_ids: base.metadata.category_ids || []
              }
            : null);
    const previousTrailersStatus =
        base.task_statuses && typeof base.task_statuses === 'object' && base.task_statuses.trailers && typeof base.task_statuses.trailers === 'object'
            ? { ...base.task_statuses.trailers }
            : null;
    const report = {
        ...base,
        schema_version: 2,
        metadata: {
            ...(base.metadata && typeof base.metadata === 'object' ? base.metadata : {}),
            mode: 'partial'
        },
        latest_run: {
            task: 'trailers',
            status: 'running',
            started_at: startedAt.toISOString(),
            completed_at: null,
            category_ids: refreshedIds,
            tmdb_enabled: false
        },
        last_full_build: preservedLastFullBuild,
        task_statuses: base.task_statuses && typeof base.task_statuses === 'object' ? { ...base.task_statuses } : {},
        categories: existingCategories,
        trailers_refresh: {
            status: anyDegraded ? 'degraded' : 'success',
            updated_at: completedAt.toISOString(),
            categories: Object.fromEntries(
                categorySummaries.map((summary) => [
                    summary.id,
                    {
                        status: summary.status,
                        degraded: summary.degraded,
                        complete_count: summary.completeCount,
                        latest_count: summary.latestCount,
                        complete_changed: summary.completeChanged,
                        latest_changed: summary.latestChanged
                    }
                ])
            )
        }
    };

    const finalStatus = anyDegraded ? 'degraded' : 'success';
    const finalized = finalizeBuildReport(report, { status: finalStatus, now: completedAt });
    finalized.last_full_build = preservedLastFullBuild;
    if (anyDegraded && previousTrailersStatus?.last_success_at) {
        finalized.task_statuses.trailers = {
            ...finalized.task_statuses.trailers,
            last_success_at: previousTrailersStatus.last_success_at
        };
    }
    return finalized;
}

export async function refreshTrailers({
    categories = null,
    outputRoot = null,
    projectRoot = null,
    dryRun = false,
    config = {},
    now = new Date(),
    applyCatalogTrailersImpl = applyCatalogTrailers,
    loadDatasetImpl,
    searchWithCacheImpl,
    searchFallbackImpl
} = {}) {
    const startedAt = now instanceof Date ? now : new Date(now);
    const resolvedProjectRoot = path.resolve(projectRoot || process.env.CINESCOPE_PROJECT_ROOT || DEFAULT_ROOT_DIR);
    const resolvedOutputRoot = path.resolve(outputRoot || process.env.CINESCOPE_OUTPUT_ROOT || resolvedProjectRoot);
    const requestedIds = resolveRequestedCategoryIds(categories);
    const allSpecs = createCategorySpecs({ endOfCurrentYear: `${startedAt.getUTCFullYear()}-12-31` });
    const specById = new Map(allSpecs.map((spec) => [spec.id, spec]));

    const activeSpecs = requestedIds.map((categoryId) => {
        const spec = specById.get(categoryId);
        if (!spec || !spec.trailerSource) {
            throw new Error(`Unsupported trailer refresh category: ${categoryId}`);
        }
        return spec;
    });

    const runtimeConfig = buildTrailerRuntimeConfig(config);
    const categorySummaries = [];

    for (const spec of activeSpecs) {
        const payloadKey = spec.kind === 'tv' ? 'shows' : 'movies';
        const completePayload = await readJson(spec.completePath, null, {
            outputRoot: resolvedOutputRoot,
            rootDir: resolvedProjectRoot
        });
        const latestPayload = await readJson(spec.latestPath, null, {
            outputRoot: resolvedOutputRoot,
            rootDir: resolvedProjectRoot
        });

        if (!completePayload || !Array.isArray(completePayload[payloadKey])) {
            throw new Error(`${spec.completePath}: missing ${payloadKey} array`);
        }
        if (!latestPayload || !Array.isArray(latestPayload[payloadKey])) {
            throw new Error(`${spec.latestPath}: missing ${payloadKey} array`);
        }

        const existingCompleteItems = completePayload[payloadKey];
        const existingLatestItems = latestPayload[payloadKey];

        const effectiveLoadDatasetImpl = loadDatasetImpl || ((args) => loadBilibiliTrailerDataset({
            ...args,
            cacheRootDir: resolvedOutputRoot,
            writeCache: !dryRun
        }));
        const effectiveSearchWithCacheImpl = searchWithCacheImpl || ((args) => searchTrailerRowsForCatalogWithCache({
            ...args,
            cacheRootDir: resolvedOutputRoot,
            writeCache: !dryRun
        }));

        const trailerResult = await applyCatalogTrailersImpl({
            spec,
            completeItems: existingCompleteItems,
            latestItems: existingLatestItems,
            existingItems: existingCompleteItems,
            existingLatestItems,
            rootDir: resolvedProjectRoot,
            config: runtimeConfig,
            loadDatasetImpl: effectiveLoadDatasetImpl,
            searchWithCacheImpl: effectiveSearchWithCacheImpl,
            ...(searchFallbackImpl ? { searchFallbackImpl } : {})
        });

        const nextCompleteItems = trailerResult.completeItems;
        const nextLatestItems = trailerResult.latestItems;
        const completeChanged = itemsTrailersChanged(existingCompleteItems, nextCompleteItems);
        const latestChanged = itemsTrailersChanged(existingLatestItems, nextLatestItems);
        const timestampIso = new Date().toISOString();

        if (!dryRun) {
            if (completeChanged) {
                await writeJson(
                    spec.completePath,
                    updatePayloadWithTrailers(completePayload, payloadKey, nextCompleteItems, timestampIso),
                    { outputRoot: resolvedOutputRoot }
                );
            }
            if (latestChanged) {
                await writeJson(
                    spec.latestPath,
                    updatePayloadWithTrailers(latestPayload, payloadKey, nextLatestItems, timestampIso),
                    { outputRoot: resolvedOutputRoot }
                );
            }
        }

        categorySummaries.push({
            id: spec.id,
            status: trailerResult.status,
            degraded: Boolean(trailerResult.degraded),
            completeCount: nextCompleteItems.length,
            latestCount: nextLatestItems.length,
            completeChanged,
            latestChanged
        });
    }

    const completedAt = new Date();
    const previousReport = await readJson('json/build_report.json', null, {
        outputRoot: resolvedOutputRoot,
        rootDir: resolvedProjectRoot
    });
    const nextReport = updateBuildReportForTrailers(previousReport, categorySummaries, startedAt, completedAt);
    const allDegraded = categorySummaries.length > 0 && categorySummaries.every((entry) => entry.degraded);
    const anyChanged = categorySummaries.some((entry) => entry.completeChanged || entry.latestChanged);
    const reportWritten = !dryRun && !(allDegraded && !anyChanged);

    if (reportWritten) {
        await writeJson('json/build_report.json', nextReport, { outputRoot: resolvedOutputRoot });
    }

    return {
        status: categorySummaries.some((entry) => entry.degraded) ? 'degraded' : 'success',
        dryRun,
        reportWritten,
        outputRoot: resolvedOutputRoot,
        projectRoot: resolvedProjectRoot,
        categories: categorySummaries,
        report: nextReport
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const options = parseArguments(process.argv.slice(2));
        const result = await refreshTrailers(options);
        console.log(
            JSON.stringify({
                status: result.status,
                dry_run: result.dryRun,
                categories: result.categories
            })
        );
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}
