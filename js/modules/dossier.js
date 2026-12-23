/**
 * 详情面板模块 (Intel Dossier)
 * 负责滑动详情面板的展示、关闭、分享与预告片触发。
 */

import { DOUBAN_STATUS_LABELS } from './config.js?v=20261223a';
import { applyPosterWithFallback } from './poster-url.js?v=20261223a';
import { getGenreDisplayName, getVerifiedDoubanRating, sortGenresByPriority } from './filters.js?v=20261223a';
import { focusModal, restoreModalFocus, syncBodyModalState, trapFocus } from './modal-state.js?v=20261223a';
import { getModalHistory } from './modal-history.js?v=20261223a';
import { attachEdgeReturn } from './edge-return.js?v=20261223a';
import { isMobileViewport } from './viewport.js?v=20261223a';

let currentDossierItem = null;
let dossierVisit = 0;
let shareRequestId = 0;
let onOpenTrailerCallback = null;
let dossierReturnFocus = null;

function setDossierField(rowId, valueId, values) {
    const row = document.getElementById(rowId);
    const valueNode = document.getElementById(valueId);
    if (!row || !valueNode) {
        return;
    }

    const normalizedValues = Array.isArray(values)
        ? values.map((value) => String(value || '').trim()).filter(Boolean)
        : [String(values || '').trim()].filter(Boolean);

    if (normalizedValues.length === 0) {
        row.hidden = true;
        valueNode.textContent = '';
        return;
    }

    valueNode.textContent = normalizedValues.join(' / ');
    row.hidden = false;
}

function createExternalLink({ href, label, title }) {
    const link = document.createElement('a');
    link.className = 'dossier-external-btn';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', title);
    link.title = title;
    link.href = href;

    const labelSpan = document.createElement('span');
    labelSpan.className = 'dossier-external-label';
    labelSpan.textContent = label;
    link.appendChild(labelSpan);

    return link;
}

/**
 * 打开详情面板。
 * @param {object} item
 */
export function openIntelDossier(item) {
    const dossierOverlay = document.getElementById('intel-dossier-overlay');
    const dossierDrawer = document.getElementById('intel-dossier');
    if (!dossierOverlay || !dossierDrawer || !item) {
        return;
    }

    if (!dossierDrawer.classList.contains('active')) {
        dossierReturnFocus = document.activeElement;
    }

    dossierDrawer.scrollTop = 0;
    currentDossierItem = item;
    dossierVisit += 1;

    // 切换详情时复位分享按钮状态，避免上一条异步请求残留禁用状态。
    const shareBtn = document.getElementById('share-dossier-btn');
    if (shareBtn) {
        shareRequestId += 1;
        shareBtn.disabled = false;
        shareBtn.removeAttribute('aria-busy');
    }

    const posterEl = document.getElementById('dossier-poster');
    if (posterEl) {
        posterEl.alt = item.title || '作品海报';
        applyPosterWithFallback(posterEl, item.posterPath, { fallbackToPlaceholder: true });
    }

    const dossierStatusBadge = document.getElementById('dossier-status-badge');
    if (dossierStatusBadge) {
        const statusKey = item.doubanCollectionStatus;
        const statusLabel = statusKey && DOUBAN_STATUS_LABELS[statusKey];
        if (statusLabel) {
            const badge = document.createElement('span');
            badge.className = `poster-status-badge ${statusKey}`;
            badge.textContent = statusLabel;
            dossierStatusBadge.replaceChildren(badge);
            dossierStatusBadge.hidden = false;
        } else {
            dossierStatusBadge.replaceChildren();
            dossierStatusBadge.hidden = true;
        }
    }

    const titleSpan = document.getElementById('dossier-title');
    if (titleSpan) {
        titleSpan.textContent = item.dossierTitle || item.title || '未命名';
    }

    const subtitleSpan = document.getElementById('dossier-subtitle');
    if (subtitleSpan) {
        subtitleSpan.textContent = item.dossierSubtitle || item.subtitle || '';
    }

    const ratingSpan = document.getElementById('dossier-rating');
    if (ratingSpan) {
        const verifiedRating = getVerifiedDoubanRating(item);
        ratingSpan.textContent = verifiedRating !== null ? String(item.doubanRating) : '暂无';
    }

    const dateSpan = document.getElementById('dossier-date');
    if (dateSpan) {
        dateSpan.textContent = item.date || '未知';
    }

    setDossierField('dossier-directors-row', 'dossier-directors', item.directors);
    setDossierField('dossier-actors-row', 'dossier-actors', (item.actors || []).slice(0, 5));

    const overviewSection = document.getElementById('dossier-overview-section');
    const overviewElement = document.getElementById('dossier-overview');
    if (overviewSection && overviewElement) {
        const dossierOverview = item.dossierOverview || item.overview;
        if (dossierOverview) {
            overviewElement.textContent = dossierOverview;
            overviewSection.hidden = false;
        } else {
            overviewElement.textContent = '';
            overviewSection.hidden = true;
        }
    }

    const tagsContainer = document.getElementById('dossier-tags');
    if (tagsContainer) {
        tagsContainer.replaceChildren();
        const releaseWindows = Array.isArray(item.releaseWindows) ? item.releaseWindows : [];
        const sortedGenres = sortGenresByPriority(item.genres || []);
        if (releaseWindows.length > 0 || sortedGenres.length > 0) {
            releaseWindows.forEach((windowItem) => {
                const tag = document.createElement('span');
                tag.className = 'dossier-tag-item release-window';
                tag.textContent = windowItem.label;
                tagsContainer.appendChild(tag);
            });
            sortedGenres.forEach((genre) => {
                const tag = document.createElement('span');
                tag.className = 'dossier-tag-item';
                tag.textContent = getGenreDisplayName(genre);
                tagsContainer.appendChild(tag);
            });
        } else {
            const emptyTag = document.createElement('span');
            emptyTag.className = 'dossier-tag-item';
            emptyTag.textContent = '暂无数据';
            tagsContainer.appendChild(emptyTag);
        }
    }

    const networksContainer = document.getElementById('dossier-networks');
    if (networksContainer) {
        networksContainer.replaceChildren();
        const dossierNetworks = item.dossierNetworks || item.networks;
        if (dossierNetworks && dossierNetworks.length > 0) {
            dossierNetworks.forEach((network) => {
                const tag = document.createElement('span');
                tag.className = 'dossier-tag-item';
                tag.textContent = network;
                networksContainer.appendChild(tag);
            });
        } else {
            const emptyTag = document.createElement('span');
            emptyTag.className = 'dossier-tag-item';
            emptyTag.textContent = '暂无数据';
            networksContainer.appendChild(emptyTag);
        }
    }

    const trailersSection = document.getElementById('dossier-trailers-section');
    const trailersContainer = document.getElementById('dossier-trailers');
    if (trailersSection && trailersContainer) {
        trailersContainer.replaceChildren();
        const trailers = Array.isArray(item.trailers) ? item.trailers : [];
        if (trailers.length > 0) {
            trailers.forEach((trailer, index) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'dossier-trailer-btn';
                button.textContent = trailers.length > 1 ? `预告片 ${index + 1}` : '播放预告片';
                button.title = trailer.title || '播放预告片';
                button.addEventListener('click', () => {
                    if (typeof onOpenTrailerCallback === 'function') {
                        onOpenTrailerCallback(item, index);
                    }
                });
                trailersContainer.appendChild(button);
            });
            trailersSection.hidden = false;
        } else {
            trailersSection.hidden = true;
        }
    }

    const linksContainer = document.getElementById('dossier-links-container');
    if (linksContainer) {
        linksContainer.replaceChildren();
        const linkBuilders = [];
        if (item.doubanVerified === true && item.doubanLink) {
            linkBuilders.push(() => createExternalLink({
                href: item.doubanLink,
                label: '豆瓣',
                title: '打开豆瓣详情'
            }));
        }
        if (item.tmdbUrl) {
            linkBuilders.push(() => createExternalLink({
                href: item.tmdbUrl,
                label: 'TMDB',
                title: '打开 TMDB 详情'
            }));
        } else if (item.tmdbSearchUrl) {
            linkBuilders.push(() => createExternalLink({
                href: item.tmdbSearchUrl,
                label: '搜索',
                title: '在 TMDB 搜索'
            }));
        }
        if (item.imdbUrl) {
            linkBuilders.push(() => createExternalLink({
                href: item.imdbUrl,
                label: 'IMDb',
                title: '打开 IMDb 详情'
            }));
        }
        if (linkBuilders.length > 0) {
            linkBuilders.forEach((build) => linksContainer.appendChild(build()));
        } else {
            const empty = document.createElement('span');
            empty.className = 'dossier-subtext';
            empty.textContent = '暂无外部链接';
            linksContainer.appendChild(empty);
        }
    }

    dossierOverlay.setAttribute('aria-hidden', 'false');
    dossierDrawer.removeAttribute('inert');
    dossierDrawer.setAttribute('aria-hidden', 'false');
    dossierOverlay.classList.add('active');
    dossierDrawer.classList.add('active');
    syncBodyModalState();
    getModalHistory().open('dossier', () => closeIntelDossier({ fromHistory: true }), () => openIntelDossier(item));
    focusModal(dossierDrawer, isMobileViewport() ? '#close-dossier-btn' : '#share-dossier-btn');
}

function closeIntelDossier(options = {}) {
    const dossierOverlay = document.getElementById('intel-dossier-overlay');
    const dossierDrawer = document.getElementById('intel-dossier');
    if (!dossierOverlay || !dossierDrawer) {
        return;
    }
    if (!options.fromHistory && dossierDrawer.classList.contains('active') && getModalHistory().close('dossier')) {
        return;
    }

    dossierOverlay.setAttribute('aria-hidden', 'true');
    dossierDrawer.setAttribute('aria-hidden', 'true');
    dossierDrawer.setAttribute('inert', '');
    dossierOverlay.classList.remove('active');
    dossierDrawer.classList.remove('active');
    currentDossierItem = null;
    shareRequestId += 1;
    const shareBtn = document.getElementById('share-dossier-btn');
    if (shareBtn) {
        shareBtn.disabled = false;
        shareBtn.removeAttribute('aria-busy');
    }
    syncBodyModalState();
    restoreModalFocus(dossierReturnFocus);
    dossierReturnFocus = null;
}

/**
 * 初始化详情面板事件。
 * @param {(item: object, options: { isCurrent: () => boolean }) => Promise<void>} onShare
 * @param {(item: object, index: number) => void} onOpenTrailer
 */
export function initDossierEvents(onShare, onOpenTrailer) {
    const shareDossierBtn = document.getElementById('share-dossier-btn');
    const dossierOverlay = document.getElementById('intel-dossier-overlay');
    const dossierDrawer = document.getElementById('intel-dossier');
    onOpenTrailerCallback = typeof onOpenTrailer === 'function' ? onOpenTrailer : null;

    if (dossierOverlay) {
        dossierOverlay.addEventListener('click', () => closeIntelDossier());
    }
    document.getElementById('close-dossier-btn')?.addEventListener('click', () => closeIntelDossier());

    if (shareDossierBtn && onShare) {
        shareDossierBtn.addEventListener('click', async () => {
            const item = currentDossierItem;
            if (!item) {
                return;
            }
            const visit = dossierVisit;
            const requestId = ++shareRequestId;
            shareDossierBtn.disabled = true;
            shareDossierBtn.setAttribute('aria-busy', 'true');
            try {
                await onShare(item, {
                    isCurrent: () => currentDossierItem === item && dossierVisit === visit && shareRequestId === requestId
                });
            } catch (error) {
                console.error('Share failed:', error);
            } finally {
                if (shareRequestId === requestId) {
                    shareDossierBtn.disabled = false;
                    shareDossierBtn.removeAttribute('aria-busy');
                }
            }
        });
    }

    attachEdgeReturn(dossierDrawer, () => closeIntelDossier());

    document.addEventListener('keydown', (event) => {
        if (!dossierDrawer?.classList.contains('active') || document.getElementById('share-preview')) {
            return;
        }
        if (document.getElementById('trailer-modal')?.classList.contains('active')) {
            return;
        }
        if (event.key === 'Escape') {
            closeIntelDossier();
            return;
        }
        trapFocus(event, dossierDrawer);
    });
}
