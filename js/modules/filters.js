/**
 * 筛选器系统模块（纯逻辑部分无 DOM 依赖）
 * 负责评分、类型筛选、排序以及标签按钮创建。
 */

import {
    CATEGORY_RATING_CONFIG,
    DEFAULT_RATING_CONFIG,
    GENRE_DISPLAY_MAP,
    GENRE_PRIORITY
} from './config.js?v=20261223a';
import { parseDateStringAsLocalDate } from './date-utils.js?v=20261223a';

/**
 * 统一格式化评分筛选显示文案（桌面与手机共用，内部筛选值仍保留 option.label）。
 * @param {{ label: string, value: number|string }} option
 * @param {{ special?: { minRating?: number } }} ratingConfig
 * @returns {string}
 */
export function formatRatingLabel(option, ratingConfig) {
    if (!option) {
        return '';
    }
    if (option.value === 'recent_high_score') {
        return ratingConfig?.special?.minRating ? option.label : '近 2 年作品';
    }
    if (typeof option.value === 'number' && option.value > 0) {
        return `${option.value} 分以上`;
    }
    return option.label;
}

/**
 * 获取当前分类的评分配置。
 * @param {string} categoryId
 * @returns {{ thresholds: Array<{label: string, value: number}>, special: object }}
 */
export function getCurrentRatingConfig(categoryId) {
    return CATEGORY_RATING_CONFIG[categoryId] || DEFAULT_RATING_CONFIG;
}

/**
 * 获取类型显示名称。
 * @param {string} genreName
 * @returns {string}
 */
export function getGenreDisplayName(genreName) {
    return GENRE_DISPLAY_MAP[genreName] || genreName;
}

/**
 * 按全局类型优先级排序（供渲染器与详情面板共用）。
 * @param {Array<string>} genres
 * @returns {Array<string>}
 */
export function sortGenresByPriority(genres) {
    return (Array.isArray(genres) ? genres : []).slice().sort((left, right) => {
        const leftDisplayName = getGenreDisplayName(left);
        const rightDisplayName = getGenreDisplayName(right);
        const leftPriority = GENRE_PRIORITY.indexOf(leftDisplayName);
        const rightPriority = GENRE_PRIORITY.indexOf(rightDisplayName);

        if (leftPriority !== -1 && rightPriority !== -1) {
            return leftPriority - rightPriority;
        }
        if (leftPriority !== -1) {
            return -1;
        }
        if (rightPriority !== -1) {
            return 1;
        }
        return leftDisplayName.localeCompare(rightDisplayName, 'zh-CN');
    });
}

/**
 * 获取排序后的去重类型列表。
 * @param {Array<object>} items
 * @returns {Array<string>}
 */
export function getSortedGenres(items) {
    const uniqueGenres = [...new Set(items.flatMap((item) => item.genres || []))];
    return sortGenresByPriority(uniqueGenres);
}

/**
 * 获取已验证的豆瓣评分数值；未核验或无效评分返回 null。
 * @param {object} item
 * @returns {number|null}
 */
export function getVerifiedDoubanRating(item) {
    if (item?.doubanVerified !== true) {
        return null;
    }
    const rating = Number(item.doubanRating);
    return Number.isFinite(rating) && rating > 0 ? rating : null;
}

/**
 * 检查项目是否包含某类型。
 * @param {object} item
 * @param {string} genreName
 * @returns {boolean}
 */
function itemHasGenre(item, genreName) {
    return (item.genres || []).some((genre) => getGenreDisplayName(genre) === genreName || genre === genreName);
}

function isAnimationItem(item) {
    return itemHasGenre(item, '动画');
}

/**
 * 应用搜索、评分与类型筛选并排序。
 * 桌面与手机端共用同一套口径（含 alias 搜索、>= 阈值与已核验动画保护）。
 * @param {Array<object>} allItems
 * @param {object} filters
 * @param {string} categoryId
 * @returns {{ filteredPastAndPresentItems: Array<object> }}
 */
export function applyFilters(allItems, filters, categoryId) {
    const {
        searchQuery = '',
        specialFilterMode = null,
        selectedRating = '全部',
        selectedGenres = [],
        selectedYear = '',
        selectedKind = ''
    } = filters || {};

    const query = String(searchQuery || '').trim().toLowerCase();
    const recentHighScore = specialFilterMode === 'recent_high_score';
    const ratingConfig = getCurrentRatingConfig(categoryId);
    const threshold = ratingConfig.thresholds.find(({ label }) => label === selectedRating)?.value || 0;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const sinceDate = new Date(today.getTime());
    if (recentHighScore) {
        sinceDate.setFullYear(sinceDate.getFullYear() - ratingConfig.special.years);
    }

    const filteredItems = [];

    // 所有上映日期共用片单，未来上映作品也参与排序、筛选和分页。
    for (const item of allItems) {
        if (query && ![item.title, item.subtitle, ...(item.aka || []), item.overview]
            .some((value) => String(value || '').toLowerCase().includes(query))) {
            continue;
        }

        const verifiedRating = getVerifiedDoubanRating(item);
        const rating = verifiedRating ?? 0;
        if (!recentHighScore && selectedRating !== '全部' && rating < threshold) {
            continue;
        }
        if (selectedGenres.length && !(item.genres || []).some((genre) =>
            selectedGenres.includes(genre) || selectedGenres.includes(getGenreDisplayName(genre))
        )) {
            continue;
        }
        if (selectedYear && String(item.date || '').slice(0, 4) !== selectedYear) {
            continue;
        }
        if (selectedKind && item.kind !== selectedKind) {
            continue;
        }
        if (isAnimationItem(item) && !(verifiedRating > 0)) {
            continue;
        }

        const itemDate = parseDateStringAsLocalDate(item.date);
        if (recentHighScore) {
            if (!(itemDate >= sinceDate) || rating < ratingConfig.special.minRating) {
                continue;
            }
        }
        filteredItems.push(item);
    }

    const sortedItems = filteredItems.sort((left, right) => {
        if (specialFilterMode === 'recent_high_score') {
            const leftRating = getVerifiedDoubanRating(left) ?? 0;
            const rightRating = getVerifiedDoubanRating(right) ?? 0;
            if (leftRating !== rightRating) {
                return rightRating - leftRating;
            }
            return String(right.date || '').localeCompare(String(left.date || ''));
        }

        const leftDate = String(left.date || '');
        const rightDate = String(right.date || '');
        if (leftDate !== rightDate) {
            return rightDate.localeCompare(leftDate);
        }

        const leftRating = getVerifiedDoubanRating(left) ?? 0;
        const rightRating = getVerifiedDoubanRating(right) ?? 0;
        return rightRating - leftRating;
    });

    return {
        filteredPastAndPresentItems: sortedItems
    };
}

/**
 * 创建评分筛选标签按钮。
 * @param {string} label
 * @param {string|number} value
 * @param {boolean} isActive
 * @param {() => void} onClick
 * @returns {HTMLButtonElement}
 */
export function createRatingTag(label, value, isActive, onClick) {
    const tag = document.createElement('button');
    tag.type = 'button';
    tag.className = 'genre-tag';
    tag.textContent = label;
    tag.dataset.rating = String(value);
    tag.setAttribute('aria-pressed', String(isActive));

    if (isActive) {
        tag.classList.add('active');
    }

    tag.addEventListener('click', onClick);
    return tag;
}

/**
 * 创建类型筛选标签按钮。
 * @param {string} displayName
 * @param {string} actualValue
 * @param {boolean} isSelected
 * @param {() => void} onClick
 * @returns {HTMLButtonElement}
 */
export function createGenreTag(displayName, actualValue, isSelected, onClick) {
    const tag = document.createElement('button');
    tag.type = 'button';
    tag.className = 'genre-tag';
    tag.textContent = displayName;
    tag.dataset.genre = actualValue;
    tag.setAttribute('aria-pressed', String(isSelected));

    if (isSelected) {
        tag.classList.add('active', 'multiselect-tick');
    }

    tag.addEventListener('click', onClick);
    return tag;
}
