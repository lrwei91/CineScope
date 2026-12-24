/**
 * 分享功能模块
 * 负责生成分享图片并处理系统分享与移动端预览。
 */

import { focusModal, syncBodyModalState, trapFocus } from './js/modules/modal-state.js?v=20261223a';
import { getModalHistory } from './js/modules/modal-history.js?v=20261223a';
import { HIDDEN_GENRES } from './js/modules/config.js?v=20261223a';
import { getGenreDisplayName, getVerifiedDoubanRating } from './js/modules/filters.js?v=20261223a';
import { resolvePosterUrl } from './js/modules/poster-url.js?v=20261223a';
import { showToast } from './js/modules/ui-controls.js?v=20261223a';
import { isMobileViewport } from './js/modules/viewport.js?v=20261223a';

const QR_CODE_SIZE = 132;
const QR_CODE_API_BASE_URL = 'https://api.qrserver.com/v1/create-qr-code/';
const BOTTOM_SECTION_GAP = 56;
const QR_CARD_PADDING = 16;
const QR_CARD_HEADER_HEIGHT = 28;
const QR_CONTENT_SHIFT_Y = 8;
const QR_CARD_FOOTER_PADDING = 14;
const REALTIME_CARD_HEIGHT = 104;
const REALTIME_CARD_GAP = 12;

// 测量与绘制必须共用同一字体栈，避免换行计算与实际渲染不一致。
const SHARE_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

/**
 * 规范化分享落地基础 URL（去除 query 与 hash）。
 * @param {Location|{ href?: string }} [locationLike]
 * @returns {string}
 */
export function getShareBaseUrl(locationLike = globalThis.location) { // exported for tests
    if (!locationLike?.href) {
        return '/';
    }

    try {
        const currentUrl = new URL(locationLike.href);
        currentUrl.search = '';
        currentUrl.hash = '';
        return currentUrl.toString();
    } catch {
        return '/';
    }
}

/**
 * 生成二维码服务 URL。
 * @param {string} text
 * @param {number} [size]
 * @returns {string}
 */
export function getQrCodeUrl(text, size = QR_CODE_SIZE) { // exported for tests
    const qrUrl = new URL(QR_CODE_API_BASE_URL);
    qrUrl.searchParams.set('size', `${size}x${size}`);
    qrUrl.searchParams.set('data', text);
    qrUrl.searchParams.set('margin', '0');
    return qrUrl.toString();
}

/**
 * 生成当前站点首页分享二维码 URL。
 * @param {Location|{ href?: string }} [locationLike]
 * @param {number} [size]
 * @returns {string}
 */
export function getShareQrCodeUrl(locationLike = globalThis.location, size = QR_CODE_SIZE) { // exported for tests
    return getQrCodeUrl(getShareBaseUrl(locationLike), size);
}

function loadShareImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        const finish = (error) => {
            clearTimeout(timer);
            img.onload = img.onerror = null;
            if (error) {
                img.removeAttribute('src');
                reject(error);
            } else {
                resolve(img);
            }
        };
        const timer = setTimeout(() => finish(new Error('Image load timed out')), 2000);
        img.crossOrigin = 'anonymous';
        img.onload = () => finish();
        img.onerror = () => finish(new Error('Image load failed'));
        img.src = src;
    });
}

function isNonProxyableImageUrl(src) {
    if (/^(?:data|blob):/i.test(src)) {
        return true;
    }
    try {
        return new URL(src, location.href).origin === location.origin;
    } catch {
        return true;
    }
}

async function loadImageForShare(src) {
    try {
        return await loadShareImage(src);
    } catch (error) {
        if (isNonProxyableImageUrl(src)) {
            throw error;
        }
        return loadShareImage(`https://images.weserv.nl/?url=${encodeURIComponent(src)}`);
    }
}

function wrapShareText(ctx, text, x, y, maxWidth, lineHeight, maxLines = Infinity, dryRun = false) {
    if (!text) {
        return 0;
    }
    const paragraphs = String(text).split(/\n/);
    const lines = [];

    for (const paragraph of paragraphs) {
        let currentLine = '';
        for (let i = 0; i < paragraph.length; i += 1) {
            const char = paragraph[i];
            const testLine = currentLine + char;
            const metrics = ctx.measureText(testLine);

            if (metrics.width > maxWidth && currentLine.length > 0) {
                lines.push(currentLine);
                currentLine = char;
            } else {
                currentLine = testLine;
            }
        }
        if (currentLine) {
            lines.push(currentLine);
        }
    }

    const linesToRender = lines.slice(0, maxLines);

    if (lines.length > maxLines) {
        const lastIdx = linesToRender.length - 1;
        let lastLine = linesToRender[lastIdx];
        const ellipsis = '…';

        while (lastLine.length > 0 && ctx.measureText(lastLine + ellipsis).width > maxWidth) {
            lastLine = lastLine.slice(0, -1);
        }
        linesToRender[lastIdx] = lastLine + ellipsis;
    }

    if (!dryRun) {
        linesToRender.forEach((line, index) => {
            ctx.fillText(line, x, y + index * lineHeight);
        });
    }

    return linesToRender.length;
}

function clampText(text, maxLength) {
    const value = String(text || '').trim();
    if (value.length <= maxLength) {
        return value;
    }
    return `${value.slice(0, maxLength - 1)}…`;
}

function getCoverImageLayout(imageWidth, imageHeight, targetWidth, targetHeight) {
    if (!imageWidth || !imageHeight || !targetWidth || !targetHeight) {
        return null;
    }

    const scale = Math.max(targetWidth / imageWidth, targetHeight / imageHeight);
    const drawWidth = imageWidth * scale;
    const drawHeight = imageHeight * scale;

    return {
        drawWidth,
        drawHeight,
        offsetX: (targetWidth - drawWidth) / 2,
        offsetY: (targetHeight - drawHeight) / 2
    };
}

function getVisibleGenresForShare(item) {
    return (item.genres || []).filter((genreName) => {
        const displayName = getGenreDisplayName(genreName);
        return !HIDDEN_GENRES.has(displayName) && !HIDDEN_GENRES.has(genreName);
    });
}

function compactMetricValue(value) {
    return String(value || '').trim() || '暂无';
}

function formatSnapshotLabel(metric) {
    if (!metric?.stale) {
        return '';
    }
    const match = String(metric.snapshotUpdatedAt || metric.updatedAt || '').match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? `快照 ${match[1]}` : '历史快照';
}

/**
 * 格式化分享图中的猫眼票房/网播热度实时指标。
 * @param {object} item
 * @returns {Array<{ label: string, value: string, detail: string }>}
 */
export function getShareRealtimeMetrics(item) { // exported for tests
    if (item?.kind === 'movie' && item.boxOffice) {
        const boxOffice = item.boxOffice;
        const rankLabel = boxOffice.rank ? `#${boxOffice.rank}` : (boxOffice.stale ? '快照' : '实时');
        const snapshotLabel = formatSnapshotLabel(boxOffice);
        return [
            {
                label: `票房 ${rankLabel}`,
                value: compactMetricValue(boxOffice.realTimeBoxOffice || boxOffice.cumulativeBoxOffice),
                detail: [
                    boxOffice.boxOfficeRate ? `占比 ${boxOffice.boxOfficeRate}` : '',
                    boxOffice.showCountRate ? `排片 ${boxOffice.showCountRate}` : '',
                    snapshotLabel
                ].filter(Boolean).join(' · ')
            }
        ];
    }

    if (item?.kind === 'tv' && item.tvHeat) {
        const tvHeat = item.tvHeat;
        const rankLabel = tvHeat.rank ? `#${tvHeat.rank}` : (tvHeat.stale ? '快照' : '实时');
        const snapshotLabel = formatSnapshotLabel(tvHeat);
        return [
            {
                label: `热度 ${rankLabel}`,
                value: compactMetricValue(tvHeat.currHeatDesc || tvHeat.currHeat),
                detail: [tvHeat.platformDesc, tvHeat.releaseInfo, snapshotLabel].filter(Boolean).join(' · ')
            }
        ];
    }

    return [];
}

function buildShareText(item) {
    const visibleGenres = getVisibleGenresForShare(item).map((genre) => getGenreDisplayName(genre));
    const realtimeMetrics = getShareRealtimeMetrics(item);
    const verifiedRating = getVerifiedDoubanRating(item);
    const lines = [
        item.title || '未命名',
        item.subtitle ? item.subtitle : '',
        verifiedRating !== null ? `评分：${item.doubanRating}` : '评分：暂无',
        item.date ? `上映：${item.date}` : '上映：待定',
        visibleGenres.length > 0 ? `类型：${visibleGenres.join(' / ')}` : '',
        ...realtimeMetrics.map((metric) =>
            `${metric.label}：${metric.value}${metric.detail ? `（${metric.detail}）` : ''}`
        )
    ].filter(Boolean);

    if (item.overview) {
        lines.push(`简介：${clampText(item.overview, 300)}`);
    }

    lines.push(getShareBaseUrl());
    return lines.join('\n');
}

function splitMetricSnapshotDetail(detail) {
    const parts = String(detail || '').split(' · ').filter(Boolean);
    const snapshotParts = [];
    const otherParts = [];
    for (const part of parts) {
        if (/^(?:快照 \d{4}-\d{2}-\d{2}|历史快照)$/.test(part)) {
            snapshotParts.push(part);
        } else {
            otherParts.push(part);
        }
    }
    return {
        snapshotLabel: snapshotParts[0] || '',
        secondaryDetail: otherParts.join(' · ')
    };
}

/**
 * 在画布上绘制实时/历史快照指标卡片。
 * 快照日期独占右上行完整渲染，禁止通过 clampText 截断日期。
 */
export function drawRealtimeMetrics(ctx, metrics, x, y, width) { // exported for tests
    const cardCount = Math.max(1, metrics.length);
    const cardWidth = (width - REALTIME_CARD_GAP * (cardCount - 1)) / cardCount;

    metrics.forEach((metric, index) => {
        const cardX = x + index * (cardWidth + REALTIME_CARD_GAP);
        const { snapshotLabel, secondaryDetail } = splitMetricSnapshotDetail(metric.detail);

        ctx.fillStyle = '#FAFAF9';
        ctx.beginPath();
        ctx.roundRect(cardX, y, cardWidth, REALTIME_CARD_HEIGHT, 10);
        ctx.fill();
        ctx.strokeStyle = '#141513';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.fillStyle = '#141513';
        ctx.font = `800 18px ${SHARE_FONT_FAMILY}`;
        ctx.textAlign = 'left';
        ctx.fillText(metric.label, cardX + 22, y + 32);

        if (snapshotLabel) {
            ctx.fillStyle = '#865A00';
            ctx.font = `700 15px ${SHARE_FONT_FAMILY}`;
            ctx.textAlign = 'right';
            ctx.fillText(snapshotLabel, cardX + cardWidth - 22, y + 32);
        }

        ctx.fillStyle = '#C62D33';
        ctx.font = `900 30px ${SHARE_FONT_FAMILY}`;
        ctx.textAlign = 'left';
        ctx.fillText(clampText(metric.value, 12), cardX + 22, y + 76);

        if (secondaryDetail) {
            ctx.fillStyle = '#50524F';
            ctx.font = `600 15px ${SHARE_FONT_FAMILY}`;
            ctx.textAlign = 'right';
            ctx.fillText(secondaryDetail, cardX + cardWidth - 22, y + 76);
        }
    });
}

async function createShareImageFile(item) {
    const width = 840;
    const ticketMargin = 40;
    const ticketW = width - ticketMargin * 2;
    const ticketX = ticketMargin;
    const ticketY = ticketMargin;
    const metaX = ticketX + 40;
    const metaW = ticketW - 80;
    const hasDoubanLink = item.doubanVerified === true && Boolean(item.doubanLink);
    const qrBlockHeight = QR_CARD_HEADER_HEIGHT + QR_CARD_PADDING + QR_CODE_SIZE + QR_CONTENT_SHIFT_Y + QR_CARD_FOOTER_PADDING;

    const images = await Promise.allSettled([
        loadImageForShare(getShareQrCodeUrl()),
        hasDoubanLink ? loadImageForShare(getQrCodeUrl(item.doubanLink)) : Promise.resolve(null),
        item.posterPath ? loadImageForShare(resolvePosterUrl(item.posterPath)) : Promise.resolve(null)
    ]);
    const shareQrCodeImage = images[0].status === 'fulfilled' ? images[0].value : null;
    const doubanQrCodeImage = images[1].status === 'fulfilled' ? images[1].value : null;
    let posterImage = images[2].status === 'fulfilled' ? images[2].value : null;
    let includePoster = Boolean(posterImage);

    for (let attempt = 0; attempt < 2; attempt += 1) {
        const typeStr = getVisibleGenresForShare(item).map(getGenreDisplayName).slice(0, 4).join(' / ');
        let heroH = 480;
        const dctx = document.createElement('canvas').getContext('2d');
        if (!dctx) {
            throw new Error('无法创建分享画布');
        }

        if (!includePoster) {
            let textH = 60;
            dctx.font = `800 46px ${SHARE_FONT_FAMILY}`;
            textH += wrapShareText(dctx, item.title || '未命名', 0, 0, metaW, 60, 3, true) * 60 + 10;
            if (item.subtitle) {
                dctx.font = `600 22px ${SHARE_FONT_FAMILY}`;
                textH += wrapShareText(dctx, item.subtitle, 0, 0, metaW, 34, 2, true) * 34 + 20;
            } else {
                textH += 20;
            }
            textH += 120;
            heroH = textH + 60;
        }

        const punchY = ticketY + heroH;
        let cursorY = punchY + 40;

        const realtimeMetrics = getShareRealtimeMetrics(item);
        if (realtimeMetrics.length > 0) {
            cursorY += REALTIME_CARD_HEIGHT + 34;
        }

        dctx.font = `500 22px ${SHARE_FONT_FAMILY}`;
        let hasCrew = false;
        if (item.directors && item.directors.length > 0) {
            hasCrew = true;
            cursorY += wrapShareText(dctx, `导演：${item.directors.join(' / ')}`, 0, 0, metaW, 34, Infinity, true) * 34;
        }
        if (item.actors && item.actors.length > 0) {
            hasCrew = true;
            cursorY += wrapShareText(dctx, `主演：${item.actors.slice(0, 8).join(' / ')}`, 0, 0, metaW, 34, Infinity, true) * 34;
        }

        if (hasCrew) {
            cursorY += 24;
        }

        dctx.font = `400 22px ${SHARE_FONT_FAMILY}`;
        if (item.overview) {
            cursorY += wrapShareText(dctx, item.overview, 0, 0, metaW, 40, Infinity, true) * 40;
        }

        cursorY += BOTTOM_SECTION_GAP + qrBlockHeight + 50;
        const height = Math.ceil(cursorY + ticketMargin);
        const ticketH = height - ticketMargin * 2;

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            throw new Error('无法创建分享画布');
        }

        ctx.fillStyle = '#FAFAF9';
        ctx.fillRect(0, 0, width, height);

        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.roundRect(ticketX, ticketY, ticketW, ticketH, 20);
        ctx.fill();
        ctx.strokeStyle = '#141513';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(ticketX, ticketY, ticketW, heroH, [20, 20, 0, 0]);
        ctx.clip();

        ctx.fillStyle = '#F4DEDF';
        ctx.fillRect(ticketX, ticketY, ticketW, heroH);

        if (includePoster && posterImage) {
            const posterW = 240;
            const posterH = 426;
            const posterX = ticketX + 40;
            const posterY = ticketY + (heroH - posterH) / 2;

            ctx.save();
            ctx.beginPath();
            ctx.roundRect(posterX, posterY, posterW, posterH, 12);
            ctx.clip();

            const fgLayout = getCoverImageLayout(posterImage.width, posterImage.height, posterW, posterH);
            if (fgLayout) {
                ctx.drawImage(
                    posterImage,
                    posterX + fgLayout.offsetX,
                    posterY + fgLayout.offsetY,
                    fgLayout.drawWidth,
                    fgLayout.drawHeight
                );
            }
            ctx.restore();
        }
        ctx.restore();

        const holeRadius = 24;
        ctx.fillStyle = '#FAFAF9';
        ctx.beginPath();
        ctx.arc(ticketX, punchY, holeRadius, 0, Math.PI * 2);
        ctx.arc(ticketX + ticketW, punchY, holeRadius, 0, Math.PI * 2);
        ctx.fill();

        ctx.beginPath();
        ctx.setLineDash([8, 12]);
        ctx.strokeStyle = '#141513';
        ctx.lineWidth = 2;
        ctx.moveTo(ticketX + holeRadius + 10, punchY);
        ctx.lineTo(ticketX + ticketW - holeRadius - 10, punchY);
        ctx.stroke();
        ctx.setLineDash([]);

        const textX = includePoster ? ticketX + 316 : metaX;
        const textW = includePoster ? ticketW - 356 : metaW;
        let heroCursorY = includePoster ? ticketY + 95 : ticketY + 60;

        ctx.textAlign = 'left';
        ctx.fillStyle = '#141513';
        ctx.font = `800 46px ${SHARE_FONT_FAMILY}`;
        heroCursorY += wrapShareText(ctx, item.title || '未命名', textX, heroCursorY, textW, 60, 3) * 60 + 10;

        if (item.subtitle) {
            ctx.fillStyle = '#50524F';
            ctx.font = `600 22px ${SHARE_FONT_FAMILY}`;
            heroCursorY += wrapShareText(ctx, item.subtitle, textX, heroCursorY, textW, 34, 2) * 34 + 20;
        } else {
            heroCursorY += 20;
        }

        const drawMetaLine = (label, value, valueColor = '#141513') => {
            ctx.fillStyle = '#50524F';
            ctx.font = `500 20px ${SHARE_FONT_FAMILY}`;
            ctx.fillText(label, textX, heroCursorY);

            ctx.fillStyle = valueColor;
            ctx.font = `700 22px ${SHARE_FONT_FAMILY}`;
            ctx.fillText(value, textX + 100, heroCursorY);

            heroCursorY += 40;
        };

        const verifiedRating = getVerifiedDoubanRating(item);
        drawMetaLine('豆瓣评分', verifiedRating !== null ? String(item.doubanRating) : '暂无', verifiedRating !== null ? '#C62D33' : '#141513');
        drawMetaLine('上映时间', item.date || '待定');
        if (typeStr) {
            drawMetaLine('作品分类', typeStr);
        }

        cursorY = punchY + 40;

        if (realtimeMetrics.length > 0) {
            drawRealtimeMetrics(ctx, realtimeMetrics, metaX, cursorY, metaW);
            cursorY += REALTIME_CARD_HEIGHT + 34;
        }

        ctx.textAlign = 'left';
        ctx.fillStyle = '#141513';
        ctx.font = `500 22px ${SHARE_FONT_FAMILY}`;
        if (item.directors && item.directors.length > 0) {
            cursorY += wrapShareText(ctx, `导演：${item.directors.join(' / ')}`, metaX, cursorY, metaW, 34, Infinity) * 34;
        }
        if (item.actors && item.actors.length > 0) {
            cursorY += wrapShareText(ctx, `主演：${item.actors.slice(0, 8).join(' / ')}`, metaX, cursorY + 4, metaW, 34, Infinity) * 34;
        }

        if (hasCrew) {
            cursorY += 24;
        }

        ctx.fillStyle = '#50524F';
        ctx.font = `400 22px ${SHARE_FONT_FAMILY}`;
        if (item.overview) {
            cursorY += wrapShareText(ctx, item.overview, metaX, cursorY + 10, metaW, 40, Infinity) * 40;
        }

        cursorY += BOTTOM_SECTION_GAP;
        const qrGap = hasDoubanLink ? 24 : 0;
        const qrCardWidth = QR_CODE_SIZE + QR_CARD_PADDING * 2;
        const qrY = cursorY;
        const qrInnerY = QR_CARD_HEADER_HEIGHT + QR_CARD_PADDING + QR_CONTENT_SHIFT_Y;

        const drawQrBlock = (image, x, headerLabel, fallbackText) => {
            ctx.fillStyle = '#FFFFFF';
            ctx.beginPath();
            ctx.roundRect(x, qrY, qrCardWidth, qrBlockHeight, 14);
            ctx.fill();
            ctx.strokeStyle = '#DEDFDC';
            ctx.lineWidth = 1.5;
            ctx.stroke();

            ctx.fillStyle = '#141513';
            ctx.beginPath();
            ctx.roundRect(x + 10, qrY + 10, qrCardWidth - 20, QR_CARD_HEADER_HEIGHT, 8);
            ctx.fill();

            ctx.fillStyle = '#FFFFFF';
            ctx.font = `700 14px ${SHARE_FONT_FAMILY}`;
            ctx.textAlign = 'center';
            ctx.fillText(headerLabel, x + (qrCardWidth / 2), qrY + 29);

            const imageX = x + QR_CARD_PADDING;
            const imageY = qrY + qrInnerY;
            if (image) {
                ctx.drawImage(image, imageX, imageY, QR_CODE_SIZE, QR_CODE_SIZE);
                ctx.strokeStyle = '#DEDFDC';
                ctx.lineWidth = 1;
                ctx.strokeRect(imageX - 1, imageY - 1, QR_CODE_SIZE + 2, QR_CODE_SIZE + 2);
            } else {
                ctx.fillStyle = '#FAFAF9';
                ctx.fillRect(imageX, imageY, QR_CODE_SIZE, QR_CODE_SIZE);
                ctx.strokeStyle = '#DEDFDC';
                ctx.lineWidth = 1;
                ctx.strokeRect(imageX, imageY, QR_CODE_SIZE, QR_CODE_SIZE);
                ctx.fillStyle = '#50524F';
                ctx.font = `600 14px ${SHARE_FONT_FAMILY}`;
                ctx.textAlign = 'center';
                wrapShareText(ctx, fallbackText, imageX + (QR_CODE_SIZE / 2), imageY + 60, QR_CODE_SIZE - 20, 20, 3);
            }
        };

        drawQrBlock(shareQrCodeImage, metaX, '最新片单', '请访问片单查看');
        if (hasDoubanLink) {
            drawQrBlock(doubanQrCodeImage, metaX + qrCardWidth + qrGap, '豆瓣详情', '请访问片单查看');
        }

        ctx.textAlign = 'right';
        ctx.fillStyle = '#141513';
        ctx.font = `800 24px ${SHARE_FONT_FAMILY}`;
        ctx.fillText('CineScope', ticketX + ticketW - 40, qrY + qrBlockHeight);

        try {
            const blob = await new Promise((resolve, reject) => {
                canvas.toBlob((result) => {
                    if (!result) {
                        reject(new Error('生成图片失败'));
                        return;
                    }
                    resolve(result);
                }, 'image/jpeg', 0.92);
            });
            const file = new File([blob], `share_${item.id}.jpg`, { type: 'image/jpeg' });
            return { blob, file };
        } catch (error) {
            if (attempt === 0 && includePoster) {
                console.warn('Canvas toBlob failed (likely CORS). Retrying without poster image.');
                includePoster = false;
                posterImage = null;
                continue;
            }
            throw error;
        }
    }

    throw new Error('无法生成分享图片');
}

function triggerDownload(file) {
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
}

let activePreview = null;
let previewVisit = 0;

/**
 * 创建分享预览控制器（可注入 Blob 生成器与 URL/history API 供单测验证 ObjectURL 释放与历史恢复）。
 * @param {object} [deps]
 */
export function createSharePreviewController(deps = {}) { // exported for tests
    const getHistory = deps.getHistory || getModalHistory;
    const createObjectUrl = deps.createObjectUrl || ((blob) => URL.createObjectURL(blob));
    const revokeObjectUrl = deps.revokeObjectUrl || ((url) => URL.revokeObjectURL(url));
    const renderBlob = deps.renderBlob || (async (item) => (await createShareImageFile(item)).blob);
    const syncState = deps.syncState || syncBodyModalState;
    const focus = deps.focus || focusModal;
    const trap = deps.trap || trapFocus;
    const notifyError = deps.onError || showToast;
    let lastItem = null;

    function disposeActivePreview() {
        if (!activePreview) {
            return;
        }
        const { overlay, img, objectUrl, handleKeydown } = activePreview;
        activePreview = null;
        document.removeEventListener('keydown', handleKeydown);
        if (img) {
            img.removeAttribute('src');
        }
        if (objectUrl) {
            revokeObjectUrl(objectUrl);
        }
        overlay?.remove();
    }

    function closeFromHistory() {
        previewVisit += 1;
        lastItem = null;
        const focusTarget = activePreview?.returnFocus;
        disposeActivePreview();
        syncState();
        if (focusTarget instanceof HTMLElement && document.contains(focusTarget)) {
            focusTarget.focus({ preventScroll: true });
        }
    }

    function mountOverlay({ objectUrl, isLoading, returnFocus }) {
        disposeActivePreview();

        const overlay = document.createElement('div');
        overlay.id = 'share-preview';
        overlay.className = 'share-preview-overlay active';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', isLoading ? '正在恢复分享图片' : '分享图片预览');
        if (isLoading) {
            overlay.setAttribute('aria-busy', 'true');
        }

        const hint = document.createElement('div');
        hint.textContent = isLoading ? '正在恢复分享图…' : '↓ 长按图片，选择「保存图片」或「发送给朋友」';
        hint.className = 'share-preview-hint';

        const img = document.createElement('img');
        img.className = 'share-preview-image';
        img.alt = 'CineScope 分享图';
        if (objectUrl) {
            img.src = objectUrl;
        } else {
            img.hidden = true;
        }
        img.addEventListener('touchstart', (event) => event.stopPropagation(), { passive: true });

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = isLoading ? '取消' : '关闭';
        closeBtn.className = 'share-preview-close';

        const requestClose = () => {
            previewVisit += 1;
            if (getHistory().close('share')) {
                return;
            }
            closeFromHistory();
        };

        const handleKeydown = (event) => {
            if (event.key === 'Escape') {
                requestClose();
            } else {
                trap(event, overlay);
            }
        };

        closeBtn.addEventListener('click', requestClose);
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay) {
                requestClose();
            }
        });
        document.addEventListener('keydown', handleKeydown);

        overlay.append(hint, img, closeBtn);
        document.body.appendChild(overlay);
        activePreview = { overlay, img, objectUrl, returnFocus, handleKeydown, isLoading };
        syncState();
        focus(overlay, '.share-preview-close');
    }

    function resolveReturnFocus() {
        const previousReturnFocus = activePreview?.returnFocus;
        if (previousReturnFocus && document.contains(previousReturnFocus)) {
            return previousReturnFocus;
        }
        return document.activeElement === document.body
            ? document.getElementById('share-dossier-btn')
            : document.activeElement;
    }

    function createHistoryRestore(item) {
        return () => {
            const restoreToken = ++previewVisit;
            // 前进恢复期间同步记录 lastItem，确保加载中或恢复后经历 bfcache pagehide/pageshow 仍能正常恢复预览。
            lastItem = item;
            const returnFocus = resolveReturnFocus();
            // 同步挂载可取消的加载预览层，立即隔离底层详情弹层并接管焦点。
            mountOverlay({ objectUrl: null, isLoading: true, returnFocus });

            Promise.resolve()
                .then(() => renderBlob(item))
                .then((restoredBlob) => {
                    if (previewVisit !== restoreToken || !activePreview?.isLoading) {
                        return;
                    }
                    if (!restoredBlob) {
                        throw new Error('Empty share blob');
                    }
                    const nextUrl = createObjectUrl(restoredBlob);
                    if (previewVisit !== restoreToken || !activePreview?.isLoading) {
                        revokeObjectUrl(nextUrl);
                        return;
                    }
                    mountOverlay({ objectUrl: nextUrl, isLoading: false, returnFocus });
                })
                .catch((error) => {
                    if (previewVisit !== restoreToken) {
                        return;
                    }
                    console.warn('恢复分享预览失败:', error);
                    notifyError('分享图恢复失败');
                    // 生成失败时若历史栈顶仍属本次 share 条目，回退历史并关闭加载层。
                    if (!getHistory().close('share')) {
                        closeFromHistory();
                    }
                });
        };
    }

    function open(blob, item, { registerHistory = true } = {}) {
        const returnFocus = resolveReturnFocus();
        lastItem = item;
        const objectUrl = createObjectUrl(blob);
        mountOverlay({ objectUrl, isLoading: false, returnFocus });

        if (registerHistory) {
            previewVisit += 1;
            // onClose 与 onRestore 均在 open 作用域外创建，确保 visits Map 不捕获 blob/objectUrl/img/overlay。
            getHistory().open('share', closeFromHistory, createHistoryRestore(item));
        }
    }

    function dispose({ preserveForBfcache = false } = {}) {
        previewVisit += 1;
        disposeActivePreview();
        syncState();
        // pagehide 后标记 share 历史项失效，避免 bfcache 未恢复时 close('dossier') 卡死返回 false。
        getHistory().invalidate?.('share');
        if (!preserveForBfcache) {
            lastItem = null;
        }
    }

    function handlePageShow(event) {
        if (!event?.persisted || !lastItem) {
            return;
        }
        const history = getHistory();
        if (typeof history.isTop === 'function' && !history.isTop('share')) {
            return;
        }
        history.revalidate?.('share');
        createHistoryRestore(lastItem)();
    }

    return {
        open,
        dispose,
        handlePageShow
    };
}

let defaultPreviewController = null;
function getPreviewController() {
    if (!defaultPreviewController) {
        defaultPreviewController = createSharePreviewController();
        globalThis.addEventListener?.('pagehide', (event) => {
            defaultPreviewController.dispose({ preserveForBfcache: Boolean(event?.persisted) });
        });
        globalThis.addEventListener?.('pageshow', (event) => {
            defaultPreviewController.handlePageShow(event);
        });
    }
    return defaultPreviewController;
}

async function shareItem(currentDossierItem, options = {}) {
    showToast('正在生成分享图…');
    try {
        const result = await createShareImageFile(currentDossierItem);
        if (options.isCurrent && !options.isCurrent()) {
            return;
        }
        const { blob, file } = result;

        const isWeChat = /MicroMessenger/i.test(navigator.userAgent);
        const isMobileDevice = /Android|webOS|iPhone|iPad|iPod/i.test(navigator.userAgent);
        const isMobile = isMobileViewport() || isMobileDevice;

        if (isWeChat) {
            getPreviewController().open(blob, currentDossierItem);
            showToast('已生成分享图，长按保存或转发');
            return;
        }

        const canShareFiles = typeof navigator.canShare === 'function' ? navigator.canShare({ files: [file] }) : false;
        if (navigator.share && canShareFiles && (!isMobile || isMobileDevice)) {
            const shareText = buildShareText(currentDossierItem);
            await navigator.share({ title: currentDossierItem.title || 'CineScope', text: shareText, files: [file] });
            showToast('已打开系统分享');
            return;
        }

        if (isMobile) {
            getPreviewController().open(blob, currentDossierItem);
            showToast('已生成分享图，长按保存');
            return;
        }

        triggerDownload(file);
        showToast('大图已开始下载');
    } catch (error) {
        console.error('分享失败:', error);
        showToast('分享未完成');
    }
}

export const ShareModule = {
    shareItem
};
