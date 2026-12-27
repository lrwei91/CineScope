/**
 * 渲染系统模块
 * 负责片单卡片、月度分组与骨架屏的 DOM 渲染（统一使用 createElement 防 XSS）。
 */

import { DOUBAN_STATUS_LABELS } from './config.js?v=20261228a';
import { getGenreDisplayName, getVerifiedDoubanRating, sortGenresByPriority } from './filters.js?v=20261228a';
import { parseDateStringAsLocalDate } from './date-utils.js?v=20261228a';
import { applyPosterWithFallback } from './poster-url.js?v=20261228a';

function formatSnapshotDate(value) {
    const match = String(value || '').match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : '';
}

function getCardChipLabels(item) {
    const chips = [];
    const releaseWindows = Array.isArray(item.releaseWindows) ? item.releaseWindows : [];
    const visibleGenres = item.genres || [];

    releaseWindows.slice(0, 1).forEach((windowItem) => {
        chips.push({
            label: windowItem.label,
            variant: 'release-window'
        });
    });

    const sortedGenres = sortGenresByPriority(visibleGenres);
    if (sortedGenres.length > 0) {
        chips.push({
            label: getGenreDisplayName(sortedGenres[0]),
            variant: 'genre'
        });
    }

    return chips.slice(0, 2);
}

function appendRealtimeSnapshotNotice(sub, metric) {
    if (!metric?.stale) {
        return;
    }
    const snapshotDate = formatSnapshotDate(metric.snapshotUpdatedAt || metric.updatedAt);
    const staleSpan = document.createElement('span');
    staleSpan.className = 'realtime-stale-note';
    staleSpan.textContent = snapshotDate ? `快照 ${snapshotDate}` : '历史快照';
    if (metric.statusMessage) {
        staleSpan.title = metric.statusMessage;
    }
    sub.appendChild(staleSpan);
}

function createBoxOfficeElement(item) {
    const boxOffice = item.boxOffice;
    if (!boxOffice || item.kind !== 'movie') {
        return null;
    }

    const rankLabel = boxOffice.rank ? `#${boxOffice.rank}` : (boxOffice.stale ? '快照' : '实时');
    const totalLabel = boxOffice.realTimeBoxOffice || boxOffice.cumulativeBoxOffice || '暂无';
    const root = document.createElement('div');
    root.className = 'card-box-office';
    if (boxOffice.stale) {
        root.classList.add('is-stale');
    }

    const main = document.createElement('div');
    main.className = 'box-office-main';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = `票房 ${rankLabel}`;
    const totalStrong = document.createElement('strong');
    totalStrong.textContent = totalLabel;
    main.append(labelSpan, totalStrong);
    root.appendChild(main);

    const sub = document.createElement('div');
    sub.className = 'box-office-sub';
    if (boxOffice.boxOfficeRate) {
        const rateSpan = document.createElement('span');
        rateSpan.textContent = `占比 ${boxOffice.boxOfficeRate}`;
        sub.appendChild(rateSpan);
    }
    if (boxOffice.showCountRate) {
        const showRateSpan = document.createElement('span');
        showRateSpan.textContent = `排片 ${boxOffice.showCountRate}`;
        sub.appendChild(showRateSpan);
    }
    appendRealtimeSnapshotNotice(sub, boxOffice);
    if (sub.childElementCount > 0) {
        root.appendChild(sub);
    }

    return root;
}

function createTvHeatElement(item) {
    const tvHeat = item.tvHeat;
    if (!tvHeat || item.kind !== 'tv') {
        return null;
    }

    const rankLabel = tvHeat.rank ? `#${tvHeat.rank}` : (tvHeat.stale ? '快照' : '实时');
    const heatLabel = tvHeat.currHeatDesc || tvHeat.currHeat || '暂无';

    const root = document.createElement('div');
    root.className = 'card-box-office';
    if (tvHeat.stale) {
        root.classList.add('is-stale');
    }

    const main = document.createElement('div');
    main.className = 'box-office-main';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = `热度 ${rankLabel}`;
    const heatStrong = document.createElement('strong');
    heatStrong.textContent = heatLabel;
    main.append(labelSpan, heatStrong);
    root.appendChild(main);

    const sub = document.createElement('div');
    sub.className = 'box-office-sub';
    appendRealtimeSnapshotNotice(sub, tvHeat);
    if (sub.childElementCount > 0) {
        root.appendChild(sub);
    }

    return root;
}

function createTrailerButtonElement(item) {
    if (!item.primaryTrailer) {
        return null;
    }

    const button = document.createElement('button');
    button.className = 'poster-trailer-btn';
    button.type = 'button';
    button.setAttribute('aria-label', `播放 ${item.title || '作品'} 预告片`);
    button.title = '播放预告片';
    const iconSpan = document.createElement('span');
    iconSpan.className = 'poster-trailer-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    button.appendChild(iconSpan);
    return button;
}

function createCatalogCard(item, animationDelayIdx = 0, onCardClick, onTrailerClick, posterPriority = 'lazy', onPrioritySettled = null) {
    const titleText = item.title || '未命名';
    const chipLabels = getCardChipLabels(item);

    const card = document.createElement('article');
    card.className = 'show-card';
    card.style.setProperty('--card-order', String(animationDelayIdx));

    const openButton = document.createElement('button');
    openButton.className = 'show-card__open';
    openButton.type = 'button';
    openButton.setAttribute('aria-label', `查看《${titleText}》详情`);
    openButton.textContent = '查看详情';

    const posterContainer = document.createElement('div');
    posterContainer.className = 'card-poster-container';

    if (item.categoryId === 'tv_cn' && item.posterStatusLabel) {
        const ribbon = document.createElement('span');
        ribbon.className = 'poster-airing-ribbon';
        ribbon.textContent = item.posterStatusLabel;
        posterContainer.appendChild(ribbon);
    }
    if (item.doubanCollectionStatus) {
        const badge = document.createElement('span');
        badge.className = `poster-status-badge ${item.doubanCollectionStatus}`;
        badge.textContent = DOUBAN_STATUS_LABELS[item.doubanCollectionStatus] || item.doubanCollectionStatus;
        posterContainer.appendChild(badge);
    }
    const trailerButtonEl = createTrailerButtonElement(item);

    const placeholder = document.createElement('span');
    placeholder.className = 'card-poster-placeholder';
    placeholder.textContent = item.posterPath ? '海报加载中' : '暂无海报';
    posterContainer.dataset.posterState = item.posterPath ? 'loading' : 'missing';
    posterContainer.appendChild(placeholder);

    if (item.posterPath) {
        const img = document.createElement('img');
        img.className = 'poster';
        const isPriorityPoster = posterPriority === 'high' || posterPriority === 'eager';
        img.loading = isPriorityPoster ? 'eager' : 'lazy';
        if (posterPriority === 'high') {
            img.fetchPriority = 'high';
        }
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        img.alt = '';

        let posterSettled = false;
        const settlePoster = (state) => {
            if (posterSettled) {
                return;
            }
            posterSettled = true;
            if (state === 'ready') {
                posterContainer.dataset.posterState = 'ready';
                placeholder.hidden = true;
            } else {
                img.remove();
                posterContainer.dataset.posterState = 'error';
                placeholder.textContent = '海报加载失败';
            }
            if (isPriorityPoster && typeof onPrioritySettled === 'function') {
                onPrioritySettled();
            }
        };

        applyPosterWithFallback(img, item.posterPath, {
            onLoad: () => settlePoster('ready'),
            onError: () => settlePoster('error')
        });
        // 命中 Service Worker / 内存缓存时可能同步完成，直接进入 ready 跳过等待。
        if (img.complete && img.naturalWidth > 0) {
            settlePoster('ready');
        }
        posterContainer.appendChild(img);
    }
    if (trailerButtonEl) {
        posterContainer.appendChild(trailerButtonEl);
    }

    const content = document.createElement('div');
    content.className = 'card-content';

    const ratingEl = document.createElement('div');
    ratingEl.className = 'card-rating';
    const ratingStar = document.createElement('span');
    ratingStar.className = 'rating-star';
    ratingStar.textContent = '★';
    const ratingLabel = document.createElement('span');
    ratingLabel.className = 'rating-label';
    ratingLabel.textContent = '豆瓣';
    const verifiedRating = getVerifiedDoubanRating(item);
    if (verifiedRating !== null) {
        const ratingValue = document.createElement('span');
        ratingValue.className = 'rating-value';
        ratingValue.textContent = String(item.doubanRating);
        ratingValue.dataset.compact = verifiedRating.toFixed(1);
        ratingEl.append(ratingStar, ratingLabel, ratingValue);
    } else {
        ratingEl.classList.add('is-unrated');
        const ratingEmpty = document.createElement('span');
        ratingEmpty.className = 'rating-empty';
        ratingEmpty.textContent = '暂无评分';
        ratingEl.append(ratingStar, ratingLabel, ratingEmpty);
    }

    const titleEl = document.createElement('h3');
    titleEl.className = 'card-title';
    titleEl.title = titleText;
    titleEl.textContent = titleText;
    content.append(titleEl, ratingEl);

    if (item.date) {
        const airDate = document.createElement('p');
        airDate.className = 'card-meta-info';
        const dateLabel = document.createElement('span');
        dateLabel.className = 'card-date-label';
        dateLabel.textContent = '上映 ';
        airDate.append(dateLabel, document.createTextNode(item.date));
        content.appendChild(airDate);
    }

    const boxOfficeEl = createBoxOfficeElement(item);
    if (boxOfficeEl) {
        content.appendChild(boxOfficeEl);
    }

    const tvHeatEl = createTvHeatElement(item);
    if (tvHeatEl) {
        content.appendChild(tvHeatEl);
    }

    if (chipLabels.length > 0) {
        const chipRow = document.createElement('div');
        chipRow.className = 'card-chip-row';
        chipLabels.forEach((chip) => {
            const chipSpan = document.createElement('span');
            chipSpan.className = `card-chip ${chip.variant || ''}`;
            chipSpan.textContent = chip.label;
            chipRow.appendChild(chipSpan);
        });
        content.appendChild(chipRow);
    }

    card.append(posterContainer, content, openButton);

    if (onCardClick) {
        posterContainer.classList.add('card-poster-container--interactive');
        posterContainer.addEventListener('click', () => openButton.click());
        openButton.addEventListener('click', () => {
            openButton.focus();
            onCardClick(item);
        });
    } else {
        openButton.disabled = true;
    }

    if (trailerButtonEl && onTrailerClick) {
        trailerButtonEl.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            trailerButtonEl.focus();
            onTrailerClick(item, 0);
        });
    }

    return card;
}

/**
 * 显示骨架屏加载器。
 * @param {HTMLElement|null} container
 * @param {HTMLElement|null} skeletonContainer
 */
export function showSkeletonLoader(container, skeletonContainer) {
    if (!container) {
        return;
    }

    container.innerHTML = '';
    const noResultsMessage = document.getElementById('no-results');
    if (noResultsMessage) {
        noResultsMessage.hidden = true;
    }

    if (skeletonContainer) {
        skeletonContainer.hidden = false;
        container.appendChild(skeletonContainer);
    }

    const loader = document.getElementById('loader');
    if (loader) {
        loader.hidden = true;
    }
}

/**
 * 按月份分组将卡片附加到结果容器。
 * @param {Array<object>} itemsToRender
 * @param {HTMLElement} container
 * @param {string|null} specialFilterMode
 * @param {(item: object) => void} onCardClick
 * @param {(item: object, index: number) => void} onTrailerClick
 */
export function appendItemsToContainer(itemsToRender, container, specialFilterMode, onCardClick, onTrailerClick, options = {}) {
    let currentGrid = container.querySelector('.month-grid:last-of-type');
    const isFirstBatch = !currentGrid;
    const isMobile = options.isMobile === true;
    const eagerLimit = isMobile ? 6 : 12;
    const highPriorityLimit = 4;
    let priorityPending = 0;
    let loopDone = false;
    let priorityNotified = false;
    const maybeNotifyPrioritySettled = () => {
        if (!isFirstBatch || priorityNotified || !loopDone || priorityPending > 0) {
            return;
        }
        priorityNotified = true;
        if (typeof options.onPriorityPostersSettled === 'function') {
            options.onPriorityPostersSettled();
        }
    };
    const trackPriorityPoster = () => {
        priorityPending += 1;
        let settled = false;
        return () => {
            if (settled) {
                return;
            }
            settled = true;
            priorityPending -= 1;
            maybeNotifyPrioritySettled();
        };
    };
    let lastHeader = container.querySelector('.month-group-header:last-of-type');
    const fragment = document.createDocumentFragment();
    let cards = document.createDocumentFragment();
    const flushCards = () => {
        if (currentGrid && cards.childElementCount) {
            currentGrid.appendChild(cards);
            const count = lastHeader?.querySelector('.month-group-count');
            if (count) {
                count.textContent = `${currentGrid.childElementCount} 部`;
            }
        }
        cards = document.createDocumentFragment();
    };

    if (specialFilterMode === 'recent_high_score' && !currentGrid) {
        currentGrid = document.createElement('div');
        currentGrid.className = 'month-grid';
        fragment.appendChild(currentGrid);
    }

    itemsToRender.forEach((item, index) => {
        if (specialFilterMode !== 'recent_high_score') {
            const monthKey = String(item.date || '').substring(0, 7);
            if (monthKey && (!lastHeader || lastHeader.id !== `month-${monthKey}`)) {
                flushCards();
                const header = document.createElement('h2');
                header.className = 'month-group-header';
                header.id = `month-${monthKey}`;
                const date = parseDateStringAsLocalDate(`${monthKey}-01`);
                header.textContent = `${date.getFullYear()}年 ${date.getMonth() + 1}月`;
                const count = document.createElement('span');
                count.className = 'month-group-count';
                header.appendChild(count);
                fragment.appendChild(header);
                lastHeader = header;

                currentGrid = document.createElement('div');
                currentGrid.className = 'month-grid';
                fragment.appendChild(currentGrid);
            }
        }

        let posterPriority = 'lazy';
        let onPrioritySettled = null;
        if (isFirstBatch) {
            if (index < highPriorityLimit) {
                posterPriority = 'high';
            } else if (index < eagerLimit) {
                posterPriority = 'eager';
            }
            if (posterPriority !== 'lazy' && item.posterPath) {
                onPrioritySettled = trackPriorityPoster();
            }
        }
        const card = createCatalogCard(
            item,
            Math.min(index, 6),
            onCardClick,
            onTrailerClick,
            posterPriority,
            onPrioritySettled
        );
        if (!currentGrid) {
            currentGrid = document.createElement('div');
            currentGrid.className = 'month-grid';
            fragment.appendChild(currentGrid);
        }
        cards.appendChild(card);
    });
    flushCards();
    container.appendChild(fragment);
    loopDone = true;
    maybeNotifyPrioritySettled();
}
