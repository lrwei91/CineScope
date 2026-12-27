#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { CATEGORY_CONFIG, DOUBAN_STATUS_URL } from '../js/modules/config.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESTINATION = path.resolve(ROOT_DIR, process.env.SITE_OUTPUT_DIR || '.site');
const PUBLIC_PATHS = [
    'index.html',
    'app.js',
    'share.js',
    'style.css',
    'share.css',
    'favicon.svg',
    'favicon.png',
    'manifest.webmanifest',
    'sw.js',
    'assets',
    'js'
];
// 与浏览入口共用数据清单，避免把本地副本、备份和旧分类打包上线。
const DATA_PATHS = [...new Set([
    DOUBAN_STATUS_URL,
    'json/build_report.json',
    ...Object.values(CATEGORY_CONFIG).flatMap((category) =>
        [category.latestUrl, category.completeUrl, category.boxOfficeUrl, category.tvHeatUrl].filter(Boolean))
])];
// 仅对常规分类片单执行字段精简；Top250、猫眼、状态和报告保持原结构。
const CATALOG_SLIM_KINDS = new Map();
for (const [categoryId, category] of Object.entries(CATEGORY_CONFIG)) {
    if (categoryId === 'douban_top250') continue;
    if (category.latestUrl) CATALOG_SLIM_KINDS.set(category.latestUrl, category.kind);
    if (category.completeUrl) CATALOG_SLIM_KINDS.set(category.completeUrl, category.kind);
}

const SHOW_FIELDS = new Set([
    'id', 'name', 'original_name', 'imdb_id', 'genres', 'networks',
    'directors', 'actors', 'countries', 'languages', 'aka',
    'number_of_episodes', 'first_air_date', 'last_air_date',
    'in_production', 'status', 'episodes_info', 'poster_path',
    'overview', 'rating_count', 'rating_star_count', 'seasons',
    'tmdb_id', 'trailers'
]);
const SEASON_FIELDS = new Set([
    'name', 'season_number', 'id', 'air_date', 'poster_path',
    'douban_rating', 'douban_link_google', 'overview', 'douban_link_verified'
]);
const MOVIE_FIELDS = new Set([
    'id', 'title', 'name', 'original_title', 'original_name',
    'release_date', 'air_date', 'first_air_date', 'genres',
    'directors', 'actors', 'countries', 'languages', 'aka',
    'imdb_id', 'poster_path', 'douban_rating', 'douban_link_google',
    'douban_link_verified', 'overview', 'durations', 'release_windows',
    'rating_count', 'rating_star_count', 'tmdb_id', 'trailers', 'box_office'
]);
const NAME_LIST_FIELDS = new Set(['genres', 'networks', 'directors', 'actors']);
const COMPRESSIBLE_EXTENSIONS = new Set(['.json', '.js', '.css', '.html', '.svg', '.webmanifest']);
const COPY_CONCURRENCY = 16;

// Build in isolation. A failed copy or validation must leave the last site available.
const defaultSite = path.join(ROOT_DIR, '.site');
const cache = path.join(ROOT_DIR, '.cache');
if (path.dirname(DESTINATION) !== ROOT_DIR || DESTINATION === cache) {
    throw new Error('SITE_OUTPUT_DIR must be a direct project child');
}

async function outputState() {
    try {
        const info = await lstat(DESTINATION);
        if (DESTINATION !== defaultSite || !info.isDirectory()) {
            throw new Error('Refusing an existing custom output, non-directory or symlink');
        }
        return info;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

const BACKUP_MARKER_FILE = '.cinescope-build-site-backup.json';
const BACKUP_MARKER_KIND = 'cinescope-build-site-backup';

function currentTimestampMs() {
    return Number((performance.timeOrigin + performance.now()).toFixed(3));
}

async function writeBackupMarker(workDir, target, completedAtMs) {
    const markerPath = path.join(workDir, BACKUP_MARKER_FILE);
    const payload = {
        schema_version: 1,
        kind: BACKUP_MARKER_KIND,
        target,
        state: 'completed',
        completed_at: new Date(completedAtMs).toISOString(),
        completed_at_ms: completedAtMs
    };
    await writeFile(markerPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function isStrictlyCleanOwnedOldBackup(candidateDir, target, currentCompletedAtMs) {
    let entries;
    try {
        entries = await readdir(candidateDir, { withFileTypes: true });
    } catch {
        return false;
    }

    // 严格只允许恰好包含 previous 目录与归属标记文件，拒绝任何多余文件/目录或缺失 previous。
    if (entries.length !== 2) return false;
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    const previousEntry = byName.get('previous');
    const markerEntry = byName.get(BACKUP_MARKER_FILE);
    if (!previousEntry || !markerEntry) return false;
    if (!previousEntry.isDirectory() || previousEntry.isSymbolicLink()) return false;
    if (!markerEntry.isFile() || markerEntry.isSymbolicLink()) return false;

    try {
        const parsed = JSON.parse(await readFile(path.join(candidateDir, BACKUP_MARKER_FILE), 'utf8'));
        return (
            parsed?.kind === BACKUP_MARKER_KIND &&
            parsed?.state === 'completed' &&
            parsed?.target === target &&
            typeof parsed?.completed_at_ms === 'number' &&
            Number.isFinite(parsed.completed_at_ms) &&
            parsed.completed_at_ms < currentCompletedAtMs
        );
    } catch {
        return false;
    }
}

async function pruneOldBackups(currentWorkDir, target, currentCompletedAtMs) {
    // 未生成新的上一版备份时，绝不删除任何已有备份。
    if (!Number.isFinite(currentCompletedAtMs)) return;
    const entries = await readdir(cache, { withFileTypes: true });
    const currentName = path.basename(currentWorkDir);
    for (const entry of entries) {
        if (entry.name === currentName || !entry.name.startsWith('build-site-')) continue;
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const candidateDir = path.join(cache, entry.name);
        if (!(await isStrictlyCleanOwnedOldBackup(candidateDir, target, currentCompletedAtMs))) continue;
        await rm(path.join(candidateDir, 'previous'), { recursive: true, force: false });
        await rm(path.join(candidateDir, BACKUP_MARKER_FILE), { force: false });
        await rmdir(candidateDir).catch(() => {});
    }
}

function isEmptyField(value) {
    if (value === null || value === undefined || value === '') return true;
    if (Array.isArray(value) && value.length === 0) return true;
    return false;
}

function slimNameList(list) {
    if (!Array.isArray(list)) return list;
    return list
        .map((item) => {
            if (typeof item === 'string') return item.trim() || null;
            if (item && typeof item === 'object' && typeof item.name === 'string') {
                const name = item.name.trim();
                return name ? { name } : null;
            }
            return null;
        })
        .filter(Boolean);
}

function slimRecord(record, allowedFields) {
    const out = {};
    for (const [key, value] of Object.entries(record)) {
        if (!allowedFields.has(key) || isEmptyField(value)) continue;
        if (key === 'douban_link_verified' && value === false) continue;
        if (key === 'in_production' && value === false) continue;
        if (NAME_LIST_FIELDS.has(key)) {
            const slimmed = slimNameList(value);
            if (slimmed.length > 0) out[key] = slimmed;
            continue;
        }
        out[key] = value;
    }
    return out;
}

function slimPublishedPayload(payload, relativePath) {
    const kind = CATALOG_SLIM_KINDS.get(relativePath);
    if (!kind || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return payload;
    }
    if (kind === 'tv' && Array.isArray(payload.shows)) {
        const result = {};
        if (payload.metadata !== undefined) result.metadata = payload.metadata;
        result.shows = payload.shows.map((show) => {
            const slimShow = slimRecord(show, SHOW_FIELDS);
            if (Array.isArray(show.seasons)) {
                slimShow.seasons = show.seasons.map((season) => {
                    const slimSeason = slimRecord(season, SEASON_FIELDS);
                    if (slimSeason.overview && slimSeason.overview === slimShow.overview) {
                        delete slimSeason.overview;
                    }
                    if (slimSeason.poster_path && slimSeason.poster_path === slimShow.poster_path) {
                        delete slimSeason.poster_path;
                    }
                    return slimSeason;
                });
            }
            return slimShow;
        });
        return result;
    }
    if (kind === 'movie' && Array.isArray(payload.movies)) {
        const result = {};
        if (payload.metadata !== undefined) result.metadata = payload.metadata;
        result.movies = payload.movies.map((movie) => slimRecord(movie, MOVIE_FIELDS));
        return result;
    }
    return payload;
}

async function runWithConcurrency(items, limit, worker) {
    const list = [...items];
    let index = 0;
    const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
        while (index < list.length) {
            const current = list[index++];
            await worker(current);
        }
    });
    await Promise.all(runners);
}

async function precompressStaticAssets(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    let count = 0;
    let rawBytes = 0;
    let gzBytes = 0;
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            const sub = await precompressStaticAssets(fullPath);
            count += sub.count;
            rawBytes += sub.rawBytes;
            gzBytes += sub.gzBytes;
            continue;
        }
        if (!entry.isFile()) continue;
        if (!COMPRESSIBLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
        const content = await readFile(fullPath);
        if (content.length < 256) continue;
        const compressed = gzipSync(content, { level: 9 });
        if (compressed.length < content.length) {
            await writeFile(`${fullPath}.gz`, compressed);
            count += 1;
            rawBytes += content.length;
            gzBytes += compressed.length;
        }
    }
    return { count, rawBytes, gzBytes };
}

async function build(outputDir) {
    for (const relativePath of PUBLIC_PATHS) {
        await cp(path.join(ROOT_DIR, relativePath), path.join(outputDir, relativePath), {
            recursive: true,
            force: true
        });
    }

    const posters = new Set();
    function collectPosters(value) {
        if (Array.isArray(value)) {
            value.forEach(collectPosters);
        } else if (value && typeof value === 'object') {
            Object.values(value).forEach(collectPosters);
        } else if (typeof value === 'string' && /^\/?posters\//.test(value)) {
            const relativePath = value.replace(/^\//, '');
            const absolutePath = path.resolve(ROOT_DIR, relativePath);
            if (!absolutePath.startsWith(`${path.join(ROOT_DIR, 'posters')}${path.sep}`)) {
                throw new Error(`Poster path escapes posters/: ${value}`);
            }
            posters.add(path.relative(ROOT_DIR, absolutePath));
        }
    }

    // 仅压缩并精简发布副本，不改源数据；只复制当前数据中实际引用的本地海报。
    await mkdir(path.join(outputDir, 'json'), { recursive: true });
    for (const relativePath of DATA_PATHS) {
        const payload = JSON.parse(await readFile(path.join(ROOT_DIR, relativePath), 'utf8'));
        collectPosters(payload);
        const published = slimPublishedPayload(payload, relativePath);
        await writeFile(path.join(outputDir, relativePath), JSON.stringify(published), 'utf8');
    }
    await runWithConcurrency(posters, COPY_CONCURRENCY, async (relativePath) => {
        const destination = path.join(outputDir, relativePath);
        await mkdir(path.dirname(destination), { recursive: true });
        await cp(path.join(ROOT_DIR, relativePath), destination);
    });

    // Raw source previews and environments without Pillow keep serving the originals.
    const python = process.env.SITE_PYTHON || 'python3';
    const pillowAvailable = spawnSync(python, ['-c', 'from PIL import Image; Image.Resampling'], {
        stdio: 'ignore'
    }).status === 0;
    if (pillowAvailable && posters.size) {
        const thumbnails = spawnSync(python, [
            path.join(ROOT_DIR, 'scripts/build-poster-thumbnails.py'),
            '--source', path.join(outputDir, 'posters'),
            '--output', path.join(outputDir, 'poster-thumbnails', 'v1')
        ], { encoding: 'utf8' });
        if (thumbnails.error || thumbnails.status !== 0) {
            throw new Error('Cannot build poster thumbnails', {
                cause: thumbnails.error || thumbnails.stderr.trim()
            });
        }
        const {
            count,
            original_bytes,
            thumbnail_bytes,
            avif_count = 0,
            avif_bytes = 0,
            avif_supported = false
        } = JSON.parse(thumbnails.stdout);
        if (count > 0) {
            const page = path.join(outputDir, 'index.html');
            const html = await readFile(page, 'utf8');
            const attributes = ['data-poster-thumbnails="v1"'];
            const enableAvif = Boolean(
                avif_supported && avif_count === count && avif_bytes < thumbnail_bytes
            );
            if (enableAvif) {
                attributes.push('data-poster-avif="v1"');
            }
            await writeFile(
                page,
                html.replace('<html lang="zh-CN">', `<html lang="zh-CN" ${attributes.join(' ')}>`)
            );
            const avifSummary = enableAvif
                ? `, AVIF ${avif_count}/${count} images (${avif_bytes} bytes)`
                : `, AVIF disabled (supported=${avif_supported}, count=${avif_count}/${count}, bytes=${avif_bytes}/${thumbnail_bytes})`;
            console.log(`Poster thumbnails: ${count} images, ${original_bytes} → ${thumbnail_bytes} bytes${avifSummary}.`);
        }
    } else if (posters.size) {
        console.warn('Pillow unavailable. The site will use original posters. Install scripts/requirements-thumbnails.txt to generate thumbnails.');
    }

    const compressed = await precompressStaticAssets(outputDir);
    console.log(`Pre-compressed ${compressed.count} assets: ${compressed.rawBytes} → ${compressed.gzBytes} bytes (gzip-9).`);
}

const previous = await outputState();
await mkdir(cache, { recursive: true });
if (!(await lstat(cache)).isDirectory()) throw new Error('Expected a real .cache directory');
const work = await mkdtemp(path.join(cache, 'build-site-'));
const OUTPUT_DIR = path.join(work, 'pending');
const backup = path.join(work, 'previous');
await mkdir(OUTPUT_DIR);
try {
    await build(OUTPUT_DIR);
    const current = await outputState();
    if (previous?.dev !== current?.dev || previous?.ino !== current?.ino) {
        throw new Error('Site changed during build; refusing replacement');
    }
    if (previous) await rename(DESTINATION, backup);
    try {
        await rename(OUTPUT_DIR, DESTINATION);
    } catch (error) {
        if (previous) {
            if (await outputState()) {
                throw new Error(`Site changed; previous output retained at ${backup}`, { cause: error });
            }
            await rename(backup, DESTINATION);
        }
        throw error;
    }
    let completedAtMs = null;
    if (previous) {
        completedAtMs = currentTimestampMs();
        await writeBackupMarker(work, DESTINATION, completedAtMs);
    }
    await pruneOldBackups(work, DESTINATION, completedAtMs);
    if (previous) console.log(`Previous output retained at ${path.relative(ROOT_DIR, backup)}`);
    console.log(`Static site prepared at ${path.relative(ROOT_DIR, DESTINATION)}`);
} finally {
    await rm(OUTPUT_DIR, { recursive: true, force: true });
    await rmdir(work).catch(() => {}); // Nonempty only when retaining the previous output.
}
