/**
 * 海报地址与回退加载辅助模块
 * resolvePosterUrl / resolvePosterThumbnail 为纯地址计算，applyPosterWithFallback 供 DOM 组件复用
 */

import { TMDB_IMAGE_BASE_URL } from './config.js?v=20261228a';

const POSTER_FALLBACK_SVG = encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" width="500" height="750" viewBox="0 0 500 750">
  <rect width="500" height="750" fill="#ffffff"/>
  <rect x="48" y="70" width="404" height="610" rx="20" fill="#fafaf9" stroke="#141513" stroke-width="3"/>
  <path d="M150 334h200v26H150zM150 386h138v16H150z" fill="#141513"/>
  <circle cx="250" cy="266" r="50" fill="#f4dedf" stroke="#141513" stroke-width="3"/>
  <text x="250" y="494" fill="#141513" font-family="Arial,sans-serif" font-size="28" font-weight="700" text-anchor="middle">暂无海报</text>
</svg>
`);

const POSTER_FALLBACK_URL = `data:image/svg+xml;charset=utf-8,${POSTER_FALLBACK_SVG}`;

/**
 * 解析海报原始 URL，缺失时返回内联 SVG 占位图。
 * @param {string|null|undefined} posterPath
 * @returns {string}
 */
export function resolvePosterUrl(posterPath) {
    if (!posterPath) {
        return POSTER_FALLBACK_URL;
    }
    if (/^(?:https?:)?\/\//i.test(posterPath) || /^\/?posters\//.test(posterPath)) {
        return posterPath;
    }
    return posterPath.startsWith('/') ? `${TMDB_IMAGE_BASE_URL}${posterPath}` : posterPath;
}

/**
 * 若当前构建启用了缩略图版本，返回本地缩略图路径，否则返回 null。
 * @param {string|null|undefined} posterPath
 * @param {string|null|undefined} [versionOverride]
 * @returns {string|null}
 */
export function resolvePosterThumbnail(posterPath, versionOverride) {
    const version = versionOverride ?? globalThis.document?.documentElement?.dataset?.posterThumbnails;
    if (!version || !/^\/?posters\/[^?#]+\.(?:jpe?g|png|webp)$/i.test(posterPath || '')) {
        return null;
    }
    return `/poster-thumbnails/${version}/${posterPath.replace(/^\/?posters\//, '')}.jpg`;
}

/**
 * 若当前构建启用了 AVIF 缩略图版本，返回本地 AVIF 缩略图路径，否则返回 null。
 * @param {string|null|undefined} posterPath
 * @param {string|null|undefined} [versionOverride]
 * @returns {string|null}
 */
export function resolvePosterAvifThumbnail(posterPath, versionOverride) {
    const version = versionOverride ?? globalThis.document?.documentElement?.dataset?.posterAvif;
    if (!version || !/^\/?posters\/[^?#]+\.(?:jpe?g|png|webp)$/i.test(posterPath || '')) {
        return null;
    }
    return `/poster-thumbnails/${version}/${posterPath.replace(/^\/?posters\//, '')}.avif`;
}

/**
 * 为海报 img 元素绑定 AVIF 缩略图 → JPEG 缩略图 → 原图 → 可选占位图的回退链。
 * @param {HTMLImageElement} img
 * @param {string|null|undefined} posterPath
 * @param {{ onLoad?: () => void, onError?: () => void, fallbackToPlaceholder?: boolean }} [options]
 */
export function applyPosterWithFallback(img, posterPath, options = {}) {
    const { onLoad, onError, fallbackToPlaceholder = false } = options;
    const originalUrl = resolvePosterUrl(posterPath);
    const candidates = [];
    if (posterPath) {
        const avifUrl = resolvePosterAvifThumbnail(posterPath);
        const thumbnailUrl = resolvePosterThumbnail(posterPath);
        if (avifUrl) {
            candidates.push(avifUrl);
        }
        if (thumbnailUrl) {
            candidates.push(thumbnailUrl);
        }
    }
    candidates.push(originalUrl);
    const uniqueCandidates = [...new Set(candidates)];
    let attemptIndex = 0;

    if (typeof onLoad === 'function') {
        img.addEventListener('load', onLoad, { once: true });
    }

    img.onerror = () => {
        attemptIndex += 1;
        if (attemptIndex < uniqueCandidates.length) {
            img.src = uniqueCandidates[attemptIndex];
            return;
        }
        img.onerror = null;
        if (typeof onLoad === 'function') {
            img.removeEventListener?.('load', onLoad);
        }
        if (fallbackToPlaceholder) {
            img.src = POSTER_FALLBACK_URL;
        }
        if (typeof onError === 'function') {
            onError();
        }
    };

    img.src = uniqueCandidates[0];
}
