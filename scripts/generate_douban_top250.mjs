#!/usr/bin/env node

/**
 * 豆瓣电影 Top 250 爬虫脚本
 * 抓取 https://movie.douban.com/top250 全部 10 页数据
 * 输出为项目标准的 movies JSON 格式
 *
 * 参考: https://github.com/chenzihao981-wq/douban-spider-refactor-demo
 */

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const OUTPUT_PATH = 'json/douban_top250.json';
const TOTAL_PAGES = 10;
const ITEMS_PER_PAGE = 25;
const EXPECTED_TOTAL_ITEMS = TOTAL_PAGES * ITEMS_PER_PAGE;
const REQUEST_DELAY_MS = 2000;
const REQUEST_TIMEOUT_MS = 15000;
const POSTER_TIMEOUT_MS = 10000;
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1500;
const MAX_POSTER_BYTES = 10 * 1024 * 1024;
const MIN_POSTER_BYTES = 12;
const MAX_POSTER_REDIRECTS = 3;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const HTTPS_DOUBAN_SUBJECT_PATTERN = /^https:\/\/movie\.douban\.com\/subject\/(\d+)\/$/;

const HEADERS = {
    Referer: 'https://movie.douban.com/',
    'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml'
};

function getOutputRoot(options = {}) {
    return path.resolve(options.outputRoot || process.env.CINESCOPE_OUTPUT_ROOT || ROOT_DIR);
}

function getRootDir(options = {}) {
    return path.resolve(options.rootDir || ROOT_DIR);
}

function sleep(ms) {
    if (!ms || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTimeoutSignal(timeoutMs) {
    if (!timeoutMs || timeoutMs <= 0 || typeof AbortSignal?.timeout !== 'function') {
        return undefined;
    }
    return AbortSignal.timeout(timeoutMs);
}

async function fetchWithRetry(
    url,
    {
        fetchImpl = fetch,
        headers = HEADERS,
        timeoutMs = REQUEST_TIMEOUT_MS,
        maxRetries = MAX_RETRIES,
        retryBaseDelayMs = RETRY_BASE_DELAY_MS,
        redirect = 'follow'
    } = {}
) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            const response = await fetchImpl(url, {
                headers,
                redirect,
                signal: createTimeoutSignal(timeoutMs)
            });
            if (redirect === 'manual' && REDIRECT_STATUS.has(response.status)) {
                return response;
            }
            if (!response.ok) {
                const error = new Error(`HTTP ${response.status}: ${url}`);
                error.status = response.status;
                throw error;
            }
            return response;
        } catch (error) {
            const retryable = !error?.status || RETRYABLE_STATUS.has(error.status);
            if (!retryable || attempt >= maxRetries) {
                throw error;
            }
            const delay = retryBaseDelayMs * 2 ** (attempt - 1);
            await sleep(delay);
        }
    }
}

export function isAllowedPosterUrl(remoteUrl) {
    try {
        const parsed = new URL(remoteUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        const hostname = parsed.hostname.toLowerCase();
        return hostname === 'doubanio.com' || hostname.endsWith('.doubanio.com');
    } catch {
        return false;
    }
}

export function isValidImageBuffer(buffer) {
    if (!buffer || buffer.length < MIN_POSTER_BYTES || buffer.length > MAX_POSTER_BYTES) {
        return false;
    }
    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return true;
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
    ) {
        return true;
    }
    // WebP: RIFF....WEBP
    if (
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return true;
    }
    return false;
}

async function readResponseBufferWithLimit(response, maxBytes) {
    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            await response.body?.cancel?.().catch(() => {});
            throw new Error(`Poster exceeds size limit (${declared} > ${maxBytes})`);
        }
    }

    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = Buffer.from(value);
                total += chunk.length;
                if (total > maxBytes) {
                    await reader.cancel().catch(() => {});
                    throw new Error(`Poster exceeds size limit (> ${maxBytes})`);
                }
                chunks.push(chunk);
            }
        } finally {
            reader.releaseLock?.();
        }
        return Buffer.concat(chunks, total);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
        throw new Error(`Poster exceeds size limit (${buffer.length} > ${maxBytes})`);
    }
    return buffer;
}

async function isValidCachedPosterFile(filePath) {
    let handle = null;
    try {
        const info = await lstat(filePath);
        if (!info.isFile() || info.isSymbolicLink()) return false;
        if (info.size < MIN_POSTER_BYTES || info.size > MAX_POSTER_BYTES) return false;
        handle = await open(filePath, 'r');
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header, 0, 12, 0);
        return bytesRead >= MIN_POSTER_BYTES && isValidImageBuffer(header.subarray(0, bytesRead));
    } catch {
        return false;
    } finally {
        await handle?.close().catch(() => {});
    }
}

async function findValidLocalPoster(relativePath, options = {}) {
    const outputRoot = getOutputRoot(options);
    const rootDir = getRootDir(options);
    for (const candidateRoot of [outputRoot, rootDir]) {
        const candidatePath = path.resolve(candidateRoot, relativePath);
        if (await isValidCachedPosterFile(candidatePath)) {
            return relativePath;
        }
    }
    return null;
}

async function writeFileAtomic(targetPath, content, options = {}) {
    await mkdir(path.dirname(targetPath), { recursive: true });
    const tempPath = path.join(
        path.dirname(targetPath),
        `.${path.basename(targetPath)}.tmp-${process.pid}-${randomUUID()}`
    );
    const renameImpl = options.renameImpl || rename;
    let handle = null;
    try {
        handle = await open(tempPath, 'wx', 0o644);
        await handle.writeFile(content, 'utf8');
        await handle.close();
        handle = null;
        await renameImpl(tempPath, targetPath);
    } catch (error) {
        await handle?.close().catch(() => {});
        await rm(tempPath, { force: true }).catch(() => {});
        throw error;
    }
}

export function validateTop250Movies(movies) {
    if (!Array.isArray(movies)) {
        throw new Error('Top 250 validation failed: movies must be an array');
    }
    if (movies.length !== EXPECTED_TOTAL_ITEMS) {
        throw new Error(
            `Top 250 validation failed: expected ${EXPECTED_TOTAL_ITEMS} movies, got ${movies.length}`
        );
    }

    const seenIds = new Set();
    const seenRanks = new Set();
    for (const movie of movies) {
        const id = movie?.id;
        if (!Number.isSafeInteger(id) || id <= 0) {
            throw new Error(`Top 250 validation failed: invalid id ${id} at rank ${movie?.top250_rank ?? 'unknown'}`);
        }
        const idKey = String(id);
        if (seenIds.has(idKey)) {
            throw new Error(`Top 250 validation failed: duplicate id ${idKey}`);
        }
        seenIds.add(idKey);

        const rank = Number(movie?.top250_rank);
        if (!Number.isInteger(rank) || rank < 1 || rank > EXPECTED_TOTAL_ITEMS) {
            throw new Error(`Top 250 validation failed: invalid rank ${movie?.top250_rank} for id ${idKey}`);
        }
        if (seenRanks.has(rank)) {
            throw new Error(`Top 250 validation failed: duplicate rank ${rank}`);
        }
        seenRanks.add(rank);
    }

    for (let rank = 1; rank <= EXPECTED_TOTAL_ITEMS; rank += 1) {
        if (!seenRanks.has(rank)) {
            throw new Error(`Top 250 validation failed: missing rank ${rank}`);
        }
    }
}

async function assertTop250ReadyForPersist(movies, options = {}) {
    validateTop250Movies(movies);
    for (const movie of movies) {
        const link = String(movie?.douban_link_google || '').trim();
        const match = link.match(HTTPS_DOUBAN_SUBJECT_PATTERN);
        if (!match || Number(match[1]) !== movie.id || movie.douban_link_verified !== true) {
            throw new Error(`Top 250 validation failed: invalid HTTPS Douban link for id ${movie.id}`);
        }
        const posterPath = String(movie?.poster_path || '').trim();
        if (!posterPath || !posterPath.startsWith('posters/douban/douban_top250/')) {
            throw new Error(`Top 250 validation failed: missing local poster for id ${movie.id}`);
        }
        const validLocal = await findValidLocalPoster(posterPath, options);
        if (!validLocal) {
            throw new Error(`Top 250 validation failed: invalid or missing local poster file for id ${movie.id}`);
        }
    }
}

// =====================================================
// HTML 解析
// =====================================================

/**
 * 抓取单页 Top 250 数据
 */
async function fetchPage(pageIndex, options = {}) {
    const start = pageIndex * ITEMS_PER_PAGE;
    const url = `https://movie.douban.com/top250?start=${start}&filter=`;
    if (!options.silent) {
        console.log(`正在爬取第 ${pageIndex + 1} 页 (start=${start})...`);
    }

    const response = await fetchWithRetry(url, {
        fetchImpl: options.fetchImpl,
        headers: HEADERS,
        timeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
        maxRetries: options.maxRetries ?? MAX_RETRIES,
        retryBaseDelayMs: options.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS
    });

    const html = await response.text();
    return parsePageItems(html, pageIndex, options);
}

/**
 * 从 HTML 中解析电影列表；任一条缺少真实排名或 subject ID 直接失败。
 */
export function parsePageItems(html, pageIndex, options = {}) {
    const movies = [];

    // 匹配每个 <div class="item"> 块（包含 pic + info）
    const itemPattern = /<div class="item">[\s\S]*?<\/li>/g;
    const items = html.match(itemPattern) || [];

    items.forEach((block, index) => {
        const position = pageIndex * ITEMS_PER_PAGE + index + 1;
        const movie = parseMovieBlock(block, position, options);
        movies.push(movie);
    });

    return movies;
}

/**
 * 解析单个电影块（禁止合成 ID 或推算排名）
 */
function parseMovieBlock(block, position, options = {}) {
    // 真实排名（必须存在且为 1..250）
    const rankMatch = block.match(/<em[^>]*>(\d+)<\/em>/);
    const rank = rankMatch ? Number(rankMatch[1]) : NaN;
    if (!Number.isInteger(rank) || rank < 1 || rank > EXPECTED_TOTAL_ITEMS) {
        throw new Error(`Top 250 parse error at position ${position}: missing or invalid rank`);
    }

    // 豆瓣链接和真实 subject ID（必须存在，统一规范为 HTTPS）
    const linkMatch = block.match(/href="(https?:\/\/movie\.douban\.com\/subject\/(\d+)\/?)"/);
    if (!linkMatch) {
        throw new Error(`Top 250 parse error at rank ${rank}: missing valid Douban subject link/id`);
    }
    const subjectId = Number(linkMatch[2]);
    if (!Number.isSafeInteger(subjectId) || subjectId <= 0) {
        throw new Error(`Top 250 parse error at rank ${rank}: invalid Douban subject id`);
    }
    const doubanLink = `https://movie.douban.com/subject/${subjectId}/`;

    // 标题（中文，第一个 title span）
    const titleMatch = block.match(/<span class="title">([^<]+)<\/span>/);
    const title = titleMatch ? decodeHtmlEntities(titleMatch[1].trim()) : '未命名';

    // 原标题（第二个 title span，以 &nbsp;/&nbsp; 开头）
    const allTitleMatches = [...block.matchAll(/<span class="title">([^<]+)<\/span>/g)];
    let originalTitle = title;
    if (allTitleMatches.length >= 2) {
        const rawOriginal = allTitleMatches[1][1].trim();
        originalTitle = decodeHtmlEntities(
            rawOriginal.replace(/^\s*&nbsp;\s*\/\s*&nbsp;\s*/, '').replace(/^\/\s*/, '').trim()
        ) || title;
    }

    // 别名
    const otherMatch = block.match(/<span class="other">([^<]+)<\/span>/);
    const aka = otherMatch
        ? otherMatch[1]
              .split(/\s*\/\s*/)
              .map((name) => decodeHtmlEntities(name.replace(/&nbsp;/g, ' ').trim()))
              .filter(Boolean)
        : [];

    // 评分
    const ratingMatch = block.match(/<span class="rating_num"[^>]*>([\d.]+)<\/span>/);
    const rating = ratingMatch ? ratingMatch[1] : null;

    // 评价人数
    const peopleMatch = block.match(/<span>(\d+)人评价<\/span>/);
    const ratingCount = peopleMatch ? Number(peopleMatch[1]) : null;

    // 一句话评价（在 <p class="quote"><span> 中）
    const quoteMatch = block.match(/<p class="quote">\s*<span[^>]*>([^<]+)<\/span>/) ||
        block.match(/<span class="inq">([^<]+)<\/span>/);
    const quote = quoteMatch ? decodeHtmlEntities(quoteMatch[1].trim()) : '';

    // 海报图（非允许域名不得原样发布）
    const posterMatch = block.match(/<img[^>]+src="([^"]+)"/);
    const rawPosterUrl = posterMatch ? posterMatch[1] : null;
    const posterUrl = rawPosterUrl && isAllowedPosterUrl(rawPosterUrl) ? rawPosterUrl : null;

    // 详情文本 (导演 / 主演 / 年份 / 国家 / 类型)
    const infoMatch = block.match(/<div class="bd">\s*<p[^>]*>\s*([\s\S]*?)\s*<\/p>/);
    const infoText = infoMatch ? infoMatch[1].replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').trim() : '';

    const { directors, actors, year, countries, genres } = parseInfoText(infoText);

    // 构建标准日期（Top250 只有年份，补为 01-01）
    const releaseDate = year ? `${year}-01-01` : '1900-01-01';

    if (!options.silent) {
        console.log(`  #${rank} ${title} (${year || '?'}) ★${rating || '?'}`);
    }

    return {
        id: subjectId,
        title,
        original_title: originalTitle,
        release_date: releaseDate,
        genres: genres.map((name, idx) => ({ id: idx + 1, name })),
        directors: directors.map((name, idx) => ({ id: idx + 1, name })),
        actors: actors.map((name, idx) => ({ id: idx + 1, name })),
        countries,
        languages: [],
        aka,
        imdb_id: null,
        poster_path: posterUrl,
        douban_rating: rating,
        douban_link_google: doubanLink,
        douban_link_verified: true,
        overview: quote,
        durations: [],
        release_windows: [],
        rating_count: ratingCount,
        rating_star_count: null,
        type: 'movie',
        // Top 250 专属字段
        top250_rank: rank,
        top250_quote: quote
    };
}

/**
 * 解析详情文本行
 */
function parseInfoText(infoText) {
    const cleanText = infoText.replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
    const lines = cleanText.split('\n').map((line) => line.trim()).filter(Boolean);
    const rawLines = infoText.replace(/&nbsp;/g, ' ').split(/\n/).map((line) => line.trim()).filter(Boolean);

    let directors = [];
    let actors = [];
    let year = '';
    let countries = [];
    let genres = [];

    const allLines = rawLines.length >= 2 ? rawLines : lines;

    if (allLines[0]) {
        const line1 = allLines[0];
        const directorMatch = line1.match(/导演:\s*([^主]+)/);
        if (directorMatch) {
            directors = directorMatch[1]
                .split(/\s*\/\s*/)
                .map((name) => name.replace(/\.\.\.$/, '').trim())
                .filter(Boolean);
        }

        const actorMatch = line1.match(/主演:\s*(.*)/);
        if (actorMatch) {
            actors = actorMatch[1]
                .split(/\s*\/\s*/)
                .map((name) => name.replace(/\.\.\.$/, '').trim())
                .filter(Boolean);
        }
    }

    const yearLine = allLines.length >= 2 ? allLines[1] : allLines[0];
    if (yearLine) {
        const yearLineMatch = yearLine.match(/(\d{4})/);
        if (yearLineMatch) {
            year = yearLineMatch[1];
            const afterYear = yearLine.substring(yearLine.indexOf(year) + 4);
            const segments = afterYear.split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean);
            if (segments[0]) {
                countries = segments[0].split(/\s+/).filter(Boolean);
            }
            if (segments[1]) {
                genres = segments[1].split(/\s+/).filter(Boolean);
            }
        }
    }

    return { directors, actors, year, countries, genres };
}

/**
 * 解码 HTML 实体
 */
function decodeHtmlEntities(text) {
    return text
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

// =====================================================
// 海报下载
// =====================================================

async function fetchPosterWithSafeRedirects(remoteUrl, options = {}) {
    let currentUrl = remoteUrl;
    for (let hop = 0; hop <= MAX_POSTER_REDIRECTS; hop += 1) {
        if (!isAllowedPosterUrl(currentUrl)) {
            throw new Error('Disallowed poster URL host');
        }
        const response = await fetchWithRetry(currentUrl, {
            fetchImpl: options.fetchImpl,
            headers: {
                Referer: 'https://movie.douban.com/',
                'User-Agent': HEADERS['User-Agent']
            },
            timeoutMs: options.posterTimeoutMs ?? POSTER_TIMEOUT_MS,
            maxRetries: options.maxRetries ?? MAX_RETRIES,
            retryBaseDelayMs: options.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS,
            redirect: 'manual'
        });

        if (REDIRECT_STATUS.has(response.status)) {
            const location = response.headers?.get?.('location');
            await response.body?.cancel?.().catch(() => {});
            if (!location) {
                throw new Error(`Poster redirect missing Location header (${response.status})`);
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }

        return response;
    }

    throw new Error(`Poster exceeded redirect limit (${MAX_POSTER_REDIRECTS})`);
}

/**
 * 解析海报：优先复用本地有效缓存（即便远端 URL 缺失或非允许域名），否则安全下载到本地。
 */
async function resolvePoster(subjectId, remoteUrl, options = {}) {
    const relativePath = `posters/douban/douban_top250/${subjectId}.jpg`;
    const cached = await findValidLocalPoster(relativePath, options);
    if (cached) {
        return cached;
    }

    if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl) || !isAllowedPosterUrl(remoteUrl)) {
        return null;
    }

    const outputRoot = getOutputRoot(options);
    try {
        const response = await fetchPosterWithSafeRedirects(remoteUrl, options);
        const buffer = await readResponseBufferWithLimit(response, MAX_POSTER_BYTES);

        if (!isValidImageBuffer(buffer)) {
            console.warn(`  海报跳过（格式或大小异常）: ${subjectId} (${buffer.length} bytes)`);
            return null;
        }

        const targetPath = path.resolve(outputRoot, relativePath);
        await mkdir(path.dirname(targetPath), { recursive: true });
        await writeFileAtomic(targetPath, buffer, options);
        return relativePath;
    } catch (error) {
        console.warn(`  海报下载跳过 ${subjectId}: ${error.message}`);
        return null;
    }
}

// =====================================================
// 主流程
// =====================================================

async function main(options = {}) {
    const outputRoot = getOutputRoot(options);
    const requestDelayMs = options.requestDelayMs ?? REQUEST_DELAY_MS;
    const posterDelayMs = options.posterDelayMs ?? 500;

    if (!options.silent) {
        console.log('=== 豆瓣电影 Top 250 爬虫 ===\n');
    }

    const allMovies = [];

    for (let page = 0; page < TOTAL_PAGES; page += 1) {
        const movies = await fetchPage(page, options);
        if (movies.length !== ITEMS_PER_PAGE) {
            throw new Error(
                `Top 250 page ${page + 1} returned ${movies.length} movies (expected ${ITEMS_PER_PAGE})`
            );
        }
        allMovies.push(...movies);

        if (page < TOTAL_PAGES - 1) {
            await sleep(requestDelayMs);
        }
    }

    validateTop250Movies(allMovies);

    if (!options.silent) {
        console.log(`\n爬取完成！共 ${allMovies.length} 部电影`);
    }

    // 始终优先按条目 ID 复用本地有效海报；未跳过时缺失项再安全下载。
    for (let i = 0; i < allMovies.length; i += 1) {
        const movie = allMovies[i];
        const relativePath = `posters/douban/douban_top250/${movie.id}.jpg`;
        const cached = await findValidLocalPoster(relativePath, options);
        if (cached) {
            movie.poster_path = cached;
            continue;
        }
        if (!options.skipPosters) {
            movie.poster_path = await resolvePoster(movie.id, movie.poster_path, options);
            if ((i + 1) % 5 === 0) {
                await sleep(posterDelayMs);
            }
        }
    }

    await assertTop250ReadyForPersist(allMovies, options);

    const nowIso = new Date().toISOString();
    const payload = {
        metadata: {
            last_updated: nowIso,
            version: '2.0.0',
            update_log: [
                {
                    time: nowIso,
                    summary: `已同步豆瓣Top250数据：${allMovies.length} 条`
                }
            ],
            source: 'douban-top250',
            source_collections: [
                {
                    slug: 'douban_top250',
                    source: 'douban',
                    count: allMovies.length,
                    fetch_error: null
                }
            ],
            total_items: allMovies.length
        },
        movies: allMovies
    };

    const targetPath = path.resolve(outputRoot, OUTPUT_PATH);
    await writeFileAtomic(targetPath, `${JSON.stringify(payload, null, 2)}\n`, options);

    if (!options.silent) {
        console.log(`\n数据已保存到 ${OUTPUT_PATH}`);
        console.log(`共 ${allMovies.length} 部电影`);
    }

    return {
        total_items: allMovies.length,
        last_updated: payload.metadata.last_updated
    };
}

export async function generateDoubanTop250(options = {}) {
    return main(options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error('爬虫执行失败:', error);
        process.exitCode = 1;
    });
}
