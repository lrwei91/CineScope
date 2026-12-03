/**
 * 渲染系统模块
 * 负责卡片、列表等 UI 渲染
 */

import { TMDB_IMAGE_BASE_URL, DOUBAN_STATUS_LABELS, GENRE_PRIORITY } from './config.js';
import { getGenreDisplayName } from './filters.js';
import { parseDateStringAsLocalDate } from './date-utils.js';

const POSTER_FALLBACK_SVG = encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" width="500" height="750" viewBox="0 0 500 750">
  <rect width="500" height="750" fill="#ffffff"/>
  <rect x="48" y="70" width="404" height="610" rx="20" fill="#fffaf0" stroke="#1a1a1a" stroke-width="3"/>
  <path d="M150 334h200v26H150zM150 386h138v16H150z" fill="#1a1a1a"/>
  <circle cx="250" cy="266" r="50" fill="#ffe28a" stroke="#1a1a1a" stroke-width="3"/>
  <text x="250" y="494" fill="#1a1a1a" font-family="Arial,sans-serif" font-size="28" font-weight="700" text-anchor="middle">暂无海报</text>
</svg>
`);

const POSTER_FALLBACK_URL = `data:image/svg+xml;charset=utf-8,${POSTER_FALLBACK_SVG}`;

/**
 * 解析海报 URL
 */
export function resolvePosterUrl(posterPath) {
    if (!posterPath) return POSTER_FALLBACK_URL;
    if (/^(?:https?:)?\/\//i.test(posterPath) || /^\/?posters\//.test(posterPath)) return posterPath;
    return posterPath.startsWith('/') ? `${TMDB_IMAGE_BASE_URL}${posterPath}` : posterPath;
}

export function resolvePosterThumbnail(posterPath) {
    const version = document.documentElement.dataset.posterThumbnails;
    if (!version || !/^\/?posters\/[^?#]+\.(?:jpe?g|png|webp)$/i.test(posterPath || '')) return null;
    return `/poster-thumbnails/${version}/${posterPath.replace(/^\/?posters\//, '')}.jpg`;
}

/**
 * 获取卡片芯片标签
 */
function getCardChipLabels(item) {
    const chips = [];
    const releaseWindows = Array.isArray(item.releaseWindows) ? item.releaseWindows : [];
    const visibleGenres = item.genres || [];

    releaseWindows.slice(0, 1).forEach((window) => {
        chips.push({
            label: window.label,
            variant: 'release-window'
        });
    });

    // 按优先级排序：优先级高的在前，优先级低的（如剧情、动画）在后
    const sortedGenres = sortGenresByPriority(visibleGenres);

    if (sortedGenres.length > 0) {
        chips.push({
            label: getGenreDisplayName(sortedGenres[0]),
            variant: 'genre'
        });
    }

    return chips.slice(0, 2);
}

/**
 * 按优先级排序类型标签
 * 优先级规则：
 * - 有 GENRE_PRIORITY 配置的按配置顺序（索引小的优先级高）
 * - 未配置的排在最后
 * - 剧情、动画等低优先级标签自动排在后面
 */
function sortGenresByPriority(genres) {
    return genres.slice().sort((a, b) => {
        const aDisplayName = getGenreDisplayName(a);
        const bDisplayName = getGenreDisplayName(b);
        const aIndex = GENRE_PRIORITY.indexOf(aDisplayName);
        const bIndex = GENRE_PRIORITY.indexOf(bDisplayName);

        // 都在优先级列表中，按索引排序
        if (aIndex !== -1 && bIndex !== -1) {
            return aIndex - bIndex;
        }
        // 只有 a 在列表中，a 优先
        if (aIndex !== -1) {
            return -1;
        }
        // 只有 b 在列表中，b 优先
        if (bIndex !== -1) {
            return 1;
        }
        // 都不在列表中，按字母顺序
        return aDisplayName.localeCompare(bDisplayName, 'zh-CN');
    });
}

function createBoxOfficeElement(item) {
    const boxOffice = item.boxOffice;
    if (!boxOffice || item.kind !== 'movie') {
        return null;
    }

    const rankLabel = boxOffice.rank ? `#${boxOffice.rank}` : '实时';
    const totalLabel = boxOffice.realTimeBoxOffice || boxOffice.cumulativeBoxOffice || '暂无';
    const root = document.createElement('div');
    root.className = 'card-box-office';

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

    const rankLabel = tvHeat.rank ? `#${tvHeat.rank}` : '实时';
    const heatLabel = tvHeat.currHeatDesc || tvHeat.currHeat || '暂无';

    const root = document.createElement('div');
    root.className = 'card-box-office';
    const main = document.createElement('div');
    main.className = 'box-office-main';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = `热度 ${rankLabel}`;
    const heatStrong = document.createElement('strong');
    heatStrong.textContent = heatLabel;
    main.append(labelSpan, heatStrong);
    root.appendChild(main);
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

/**
 * 创建目录卡片
 *
 * 全部用 createElement 拼装，避免 innerHTML 拼接未转义字段带来的 XSS 风险。
 * 数据来源（TMDB / 豆瓣 / 猫眼）虽基本可信，但下游 JSON 任何写入路径都可能被污染。
 */
export function createCatalogCard(item, animationDelayIdx = 0, onCardClick, onTrailerClick, prioritizePoster = false) {
    const titleText = item.title || '未命名';
    const chipLabels = getCardChipLabels(item);

    // 卡片保留作品内容语义；覆盖按钮提供键盘入口，预告片保持独立操作。
    const card = document.createElement('article');
    card.className = 'show-card';
    card.style.setProperty('--card-order', String(animationDelayIdx));

    const openButton = document.createElement('button');
    openButton.className = 'show-card__open';
    openButton.type = 'button';
    openButton.setAttribute('aria-label', `查看《${titleText}》详情`);
    openButton.textContent = '查看详情';

    // 海报容器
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
        img.loading = prioritizePoster ? 'eager' : 'lazy';
        if (prioritizePoster) img.fetchPriority = 'high';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        img.alt = '';

        const posterUrl = resolvePosterUrl(item.posterPath);
        const thumbnail = resolvePosterThumbnail(item.posterPath);
        img.addEventListener('load', () => {
            posterContainer.dataset.posterState = 'ready';
            placeholder.hidden = true;
        }, { once: true });
        img.onerror = () => {
            if (thumbnail && img.getAttribute('src') === thumbnail) {
                img.src = posterUrl;
                return;
            }
            img.remove();
            posterContainer.dataset.posterState = 'error';
            placeholder.textContent = '海报加载失败';
        };
        img.src = thumbnail || posterUrl;
        posterContainer.appendChild(img);
    }
    if (trailerButtonEl) posterContainer.appendChild(trailerButtonEl);

    // 内容区
    const content = document.createElement('div');
    content.className = 'card-content';

    // 评分
    const ratingEl = document.createElement('div');
    ratingEl.className = 'card-rating';
    const ratingStar = document.createElement('span');
    ratingStar.className = 'rating-star';
    ratingStar.textContent = '★';
    const ratingLabel = document.createElement('span');
    ratingLabel.className = 'rating-label';
    ratingLabel.textContent = '豆瓣';
    if (item.doubanVerified && item.doubanRating) {
        const ratingValue = document.createElement('span');
        ratingValue.className = 'rating-value';
        ratingValue.textContent = String(item.doubanRating);
        ratingValue.dataset.compact = Number(item.doubanRating).toFixed(1);
        ratingEl.append(ratingStar, ratingLabel, ratingValue);
    } else {
        ratingEl.classList.add('is-unrated');
        const ratingEmpty = document.createElement('span');
        ratingEmpty.className = 'rating-empty';
        ratingEmpty.textContent = '暂无评分';
        ratingEl.append(ratingStar, ratingLabel, ratingEmpty);
    }

    // 标题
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
    if (boxOfficeEl) content.appendChild(boxOfficeEl);

    const tvHeatEl = createTvHeatElement(item);
    if (tvHeatEl) content.appendChild(tvHeatEl);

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
 * 显示骨架屏加载器
 */
export function showSkeletonLoader(container, skeletonContainer) {
    if (!container) return;

    container.innerHTML = '';
    const noResultsMessage = document.getElementById('no-results');
    if (noResultsMessage) noResultsMessage.hidden = true;

    if (skeletonContainer) {
        skeletonContainer.style.display = 'block';
        container.appendChild(skeletonContainer);
    }

    const loader = document.getElementById('loader');
    if (loader) loader.style.display = 'none';
}

/**
 * 附加项目到容器
 */
export function appendItemsToContainer(itemsToRender, container, specialFilterMode, onCardClick, onTrailerClick) {
    let currentGrid = container.querySelector('.month-grid:last-of-type');
    const isFirstBatch = !currentGrid;
    let lastHeader = container.querySelector('.month-group-header:last-of-type');
    const fragment = document.createDocumentFragment();
    let cards = document.createDocumentFragment();
    const flushCards = () => {
        if (currentGrid && cards.childElementCount) {
            currentGrid.appendChild(cards);
            const count = lastHeader?.querySelector('.month-group-count');
            if (count) count.textContent = `${currentGrid.childElementCount} 部`;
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
            const monthKey = item.date.substring(0, 7);
            if (!lastHeader || lastHeader.id !== `month-${monthKey}`) {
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

        const card = createCatalogCard(item, Math.min(index, 6), onCardClick, onTrailerClick, isFirstBatch && index === 0);
        if (!currentGrid) {
            currentGrid = document.createElement('div');
            currentGrid.className = 'month-grid';
            fragment.appendChild(currentGrid);
        }
        cards.appendChild(card);
    });
    flushCards();
    container.appendChild(fragment);
}
