/**
 * 主应用入口
 * 整合各业务模块，管理全局状态、Hash 路由与应用生命周期。
 */

import {
    CATEGORY_CONFIG,
    DEFAULT_TITLE,
    DEFAULT_CATEGORY_ID,
    ITEMS_PER_PAGE,
    createCategoryState
} from './js/modules/config.js?v=20261228a';

import {
    loadCategoryData,
    ingestCategoryData,
    formatUpdateTimestamp,
    createDeferredCompleteScheduler,
    createPrioritySettleTracker
} from './js/modules/data-loader.js?v=20261228a';

import {
    formatRatingLabel,
    getCurrentRatingConfig,
    getGenreDisplayName,
    getSortedGenres,
    applyFilters,
    createRatingTag,
    createGenreTag
} from './js/modules/filters.js?v=20261228a';

import {
    showSkeletonLoader,
    appendItemsToContainer
} from './js/modules/renderer.js?v=20261228a';

import {
    hydrateDoubanStatuses,
    syncAllItems,
    configureDoubanSync,
    updateUI as updateDoubanUI
} from './js/modules/douban-sync.js?v=20261228a';

import {
    getScrollBehavior,
    updateFilterCollapse,
    showToast,
    setupBackToTop,
    setupEditorialMotion
} from './js/modules/ui-controls.js?v=20261228a';

import {
    openIntelDossier,
    initDossierEvents
} from './js/modules/dossier.js?v=20261228a';

import {
    openTrailerModal,
    initTrailerModalEvents
} from './js/modules/trailer-modal.js?v=20261228a';

import {
    syncMobileSheetFilters,
    updateFabState,
    initMobileSheetEvents
} from './js/modules/mobile-sheet.js?v=20261228a';

import { getNextPageRange, getRefreshedPageEndIndex } from './js/modules/paging.js?v=20261228a';
import { sameCatalogItems } from './js/modules/catalog-view.js?v=20261228a';
import { initMobileLayout, syncMobileCategory } from './js/modules/mobile-layout.js?v=20261228a';
import {
    initMobileShell,
    syncMobileShell,
    resetMobileMeCache
} from './js/modules/mobile-shell.js?v=20261228a';
import { isMobileViewport } from './js/modules/viewport.js?v=20261228a';

// =====================================================
// 全局状态
// =====================================================
const state = {
    categoryState: createCategoryState(),
    allItems: [],
    renderedItems: [],
    filteredPastAndPresentItems: [],
    currentCategoryId: DEFAULT_CATEGORY_ID,
    specialFilterMode: null,
    selectedGenres: [],
    selectedRating: '全部',
    searchQuery: '',
    renderedItemCount: 0,
    isLoading: false,
    genreFiltersExpanded: false,
    lastAutoRefreshAt: 0,
    isSwitchingCategory: false
};

// 首屏优先封面结算追踪器：渲染层通知后，延迟调度器才发起 complete.json。
let prioritySettleTracker = null;

const completeScheduler = createDeferredCompleteScheduler({
    timeoutMs: 4500,
    load: ({ categoryId, options }) => {
        loadCategoryData(categoryId, 'complete', state.categoryState, options);
    }
});

function replacePrioritySettleTracker() {
    const tracker = createPrioritySettleTracker(prioritySettleTracker);
    prioritySettleTracker = tracker;
    return tracker;
}

function scheduleDeferredComplete(categoryId, options) {
    const tracker = prioritySettleTracker;
    const token = completeScheduler.schedule({ categoryId, options });
    if (tracker) {
        tracker.onSettled(() => completeScheduler.markPrioritySettled(token));
    } else {
        completeScheduler.markPrioritySettled(token);
    }
}

function flushDeferredComplete() {
    completeScheduler.flush();
}

function cancelDeferredComplete() {
    completeScheduler.cancel();
}

function buildLoadOptions(extra = {}) {
    return {
        getCurrentCategoryId: () => state.currentCategoryId,
        onSync: () => syncCurrentCategoryData(),
        onCompleteToast: showToast,
        onError: (message) => showLoadError(message),
        isDesktop: !isMobileViewport(),
        ...extra
    };
}

const elements = {};
let searchTimer = 0;

function cacheElements() {
    elements.catalogTitle = document.getElementById('catalog-title');
    elements.catalogSummary = document.getElementById('catalog-summary');
    elements.updateDate = document.querySelector('.update-date');
    elements.categoryFilterContainer = document.getElementById('category-filter-container');
    elements.ratingFilterContainer = document.getElementById('rating-filter-container');
    elements.genreFilterContainer = document.getElementById('genre-filter-container');
    elements.genreFilterToggle = document.getElementById('genre-filter-toggle');
    elements.loadingOverlay = document.getElementById('loading-overlay');
    elements.statusMessage = document.getElementById('status-message');
    elements.fileInput = document.getElementById('file-input');
    elements.resultsContainer = document.getElementById('results-container');
    elements.noResults = document.getElementById('no-results');
    elements.noResultsMessage = document.getElementById('no-results-message');
    elements.resetCatalogFilters = document.getElementById('reset-catalog-filters');
    elements.loader = document.getElementById('loader');
    elements.skeletonContainer = document.getElementById('skeleton-container');
    elements.radarSearchInput = document.getElementById('radar-search');
    elements.backToTopBtn = document.getElementById('back-to-top');
}

// =====================================================
// 核心业务逻辑
// =====================================================

function getCurrentCategoryState() {
    return state.categoryState[state.currentCategoryId];
}

function resetFilterState() {
    clearTimeout(searchTimer);
    state.specialFilterMode = null;
    state.selectedRating = '全部';
    state.selectedGenres = [];
    state.searchQuery = '';
    if (elements.radarSearchInput) {
        elements.radarSearchInput.value = '';
    }
    const mobileSheetSearch = document.getElementById('mobile-sheet-search');
    if (mobileSheetSearch) {
        mobileSheetSearch.value = '';
    }
    state.genreFiltersExpanded = false;
}

function setCurrentCategory(categoryId) {
    if (!CATEGORY_CONFIG[categoryId]) {
        return;
    }

    state.currentCategoryId = categoryId;
    const label = CATEGORY_CONFIG[categoryId].label;
    if (elements.catalogTitle) {
        elements.catalogTitle.textContent = label;
    }
    if (elements.radarSearchInput) {
        elements.radarSearchInput.placeholder = `搜${label}的片名、别名或剧情`;
        elements.radarSearchInput.setAttribute('aria-label', `搜索${label}片单`);
    }
    if (elements.catalogSummary) {
        elements.catalogSummary.textContent = '正在加载片单…';
    }
    updateSubtitleText();
    if (elements.resultsContainer) {
        elements.resultsContainer.dataset.category = categoryId;
    }
    elements.categoryFilterContainer?.querySelectorAll('.genre-tag').forEach((tag) => {
        const isActive = tag.dataset.category === categoryId;
        tag.classList.toggle('active', isActive);
        tag.setAttribute('aria-pressed', String(isActive));
    });
    syncMobileCategory(categoryId);
    syncMobileShell();
    syncMobileSheetFilters();
    updateFabState(state);
}

/**
 * 淡出主内容区域，执行回调后淡入。幂等保护防止 transitionend 与兜底定时器双次触发。
 */
function crossfadeMainContent(swapCallback) {
    const mainContent = document.getElementById('main-content');
    if (!mainContent || getScrollBehavior() === 'auto') {
        swapCallback();
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        let completed = false;
        let fallbackTimer = 0;

        const finish = () => {
            if (completed) {
                return;
            }
            completed = true;
            clearTimeout(fallbackTimer);
            mainContent.removeEventListener('transitionend', finish);
            swapCallback();

            requestAnimationFrame(() => {
                mainContent.classList.remove('category-fade-out');
                resolve();
            });
        };

        mainContent.classList.add('category-fade-out');
        mainContent.addEventListener('transitionend', finish, { once: true });
        fallbackTimer = window.setTimeout(finish, 200);
    });
}

let pendingCategoryId = null;

async function switchCategory(categoryId) {
    if (!CATEGORY_CONFIG[categoryId]) {
        return;
    }
    if (state.isSwitchingCategory) {
        pendingCategoryId = categoryId;
        return;
    }
    if (categoryId === state.currentCategoryId) {
        return;
    }

    state.isSwitchingCategory = true;
    try {
        cancelDeferredComplete();
        resetFilterState();
        setCurrentCategory(categoryId);
        populateRatingFilters();

        const catState = state.categoryState[categoryId];
        if (catState.latestLoaded || catState.completeLoaded) {
            elements.resultsContainer?.classList.add('no-cascade');
            await crossfadeMainContent(() => {
                getCatalogScrollHost().scrollTo({ top: 0, behavior: 'instant' });
                syncCurrentCategoryData();
            });
            requestAnimationFrame(() => {
                elements.resultsContainer?.classList.remove('no-cascade');
            });
            if (!catState.completeLoaded) {
                loadCategoryData(categoryId, 'complete', state.categoryState, buildLoadOptions({ silent: true }));
            }
            return;
        }

        await crossfadeMainContent(() => {
            getCatalogScrollHost().scrollTo({ top: 0, behavior: 'instant' });
            populateGenreFilters([]);
            if (elements.noResults) {
                elements.noResults.hidden = true;
            }
            state.renderedItems = [];
            state.renderedItemCount = 0;

            showSkeletonLoader(elements.resultsContainer, elements.skeletonContainer);
        });

        const loaded = await ensureCategoryLoaded(categoryId);
        if (loaded) {
            // 用户主动切分类时立即拉取 complete.json，不等待首屏封面结算。
            flushDeferredComplete();
        } else {
            showLoadError();
        }
    } finally {
        state.isSwitchingCategory = false;
        const pending = pendingCategoryId;
        pendingCategoryId = null;
        if (pending) {
            void switchCategory(pending);
        }
    }
}

async function ensureCategoryLoaded(categoryId) {
    const catState = state.categoryState[categoryId];
    const config = CATEGORY_CONFIG[categoryId];
    const options = buildLoadOptions();

    if (catState.completeLoaded || catState.latestLoaded) {
        if (categoryId === state.currentCategoryId) {
            syncCurrentCategoryData();
        }
        if (!catState.completeLoaded) {
            cancelDeferredComplete();
            loadCategoryData(categoryId, 'complete', state.categoryState, { ...options, silent: true });
        }
        return true;
    }

    if (config?.preferCompleteOnFirstLoad) {
        return loadCategoryData(categoryId, 'complete', state.categoryState, options);
    }

    const latestLoaded = await loadCategoryData(categoryId, 'latest', state.categoryState, options);
    if (!latestLoaded) {
        cancelDeferredComplete();
        return loadCategoryData(categoryId, 'complete', state.categoryState, { ...options, silent: true });
    }

    scheduleDeferredComplete(categoryId, { ...options, silent: true });
    return true;
}

function syncCurrentCategoryData() {
    const catState = getCurrentCategoryState();
    if (!catState || (!catState.latestLoaded && !catState.completeLoaded)) {
        return;
    }

    state.allItems = syncAllItems(catState.items);
    updateSubtitleText();
    syncMobileShell();
    populateGenreFilters(state.allItems);
    filterAndRenderItems({ preserveRenderedContent: true });
}

async function ensureCategoryComplete(categoryId) {
    const catState = state.categoryState[categoryId];
    if (!catState || catState.completeLoaded) {
        return catState?.completeLoaded === true;
    }
    flushDeferredComplete();
    if (catState.completePromise) {
        return catState.completePromise;
    }
    await loadCategoryData(categoryId, 'complete', state.categoryState, {
        ...buildLoadOptions(),
        silent: true
    });
    return catState.completeLoaded === true;
}

function collectAllLoadedItems() {
    const buckets = Object.values(state.categoryState);
    if (buckets.length === 1) {
        return syncAllItems(buckets[0].items);
    }
    const merged = buckets.flatMap((catState) => catState.items || []);
    return syncAllItems(merged);
}

async function refreshCurrentCategoryData() {
    const catState = getCurrentCategoryState();
    const refreshLevel = catState.completeLoaded ? 'complete' : 'latest';

    if (!catState.latestLoaded && !catState.completeLoaded) {
        return;
    }

    await loadCategoryData(state.currentCategoryId, refreshLevel, state.categoryState, {
        forceRefresh: true,
        silent: true,
        ...buildLoadOptions()
    });
}

function scheduleCurrentCategoryRefresh() {
    const now = Date.now();
    if (now - state.lastAutoRefreshAt < 5 * 60 * 1000) {
        return;
    }

    state.lastAutoRefreshAt = now;
    refreshCurrentCategoryData().catch((error) => {
        console.error('Failed to refresh current category data:', error);
    });
}

function updateSubtitleText() {
    const updateDateElement = elements.updateDate;
    if (!updateDateElement) {
        return;
    }

    const updateDate = getCurrentCategoryState().updateDate;
    const time = updateDateElement.querySelector('time');
    if (time) {
        time.textContent = formatUpdateTimestamp(updateDate);
        time.dateTime = updateDate || '';
    }
    updateDateElement.classList.toggle('skeleton', !updateDate);
}

function showLoadError(message = '片单加载失败，请刷新页面重试。') {
    if (elements.catalogSummary) {
        elements.catalogSummary.textContent = '';
    }
    state.renderedItems = [];
    state.renderedItemCount = 0;

    if (elements.statusMessage) {
        elements.statusMessage.textContent = message;
        elements.statusMessage.dataset.state = 'error';
        elements.statusMessage.closest('.file-loader')?.classList.add('visible');
    }
    if (elements.skeletonContainer) {
        elements.skeletonContainer.hidden = true;
    }
    if (elements.resultsContainer) {
        elements.resultsContainer.replaceChildren();
    }
    if (elements.noResultsMessage && elements.noResults) {
        elements.noResultsMessage.textContent = message;
        elements.noResults.dataset.state = 'error';
        elements.noResults.hidden = false;
        if (elements.resetCatalogFilters) {
            elements.resetCatalogFilters.hidden = true;
        }
    }
    if (elements.loader) {
        elements.loader.hidden = true;
    }
    document.body.style.visibility = 'visible';
}

// =====================================================
// 筛选器 UI
// =====================================================

function populateRatingFilters() {
    if (!elements.ratingFilterContainer) {
        return;
    }

    elements.ratingFilterContainer.replaceChildren();
    const ratingConfig = getCurrentRatingConfig(state.currentCategoryId);
    const ratingOptions = [...ratingConfig.thresholds, ratingConfig.special];

    ratingOptions.forEach(({ label, value }) => {
        const isActive =
            (state.specialFilterMode === 'recent_high_score' && value === 'recent_high_score') ||
            (!state.specialFilterMode && label === state.selectedRating);

        const displayLabel = formatRatingLabel({ label, value }, ratingConfig);
        const tag = createRatingTag(displayLabel, value, isActive, () => {
            if (tag.classList.contains('active')) {
                return;
            }
            flushDeferredComplete();

            if (value === 'recent_high_score') {
                state.specialFilterMode = 'recent_high_score';
            } else {
                state.specialFilterMode = null;
                state.selectedRating = label;
            }

            const restoreFocus = document.activeElement === tag;
            populateRatingFilters();
            if (restoreFocus) {
                elements.ratingFilterContainer.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
            }
            filterAndRenderItems();
        });

        elements.ratingFilterContainer.appendChild(tag);
    });

    syncMobileSheetFilters();
    updateFabState(state);
}

function populateGenreFilters(items) {
    if (!elements.genreFilterContainer) {
        return;
    }
    const availableGenres = getSortedGenres(items);
    state.selectedGenres = state.selectedGenres.filter((genre) => availableGenres.includes(genre));

    elements.genreFilterContainer.replaceChildren();

    const allTag = createGenreTag('全部', '全部', state.selectedGenres.length === 0, () => handleGenreClick('全部', allTag));
    elements.genreFilterContainer.appendChild(allTag);

    availableGenres.forEach((genreName) => {
        const tag = createGenreTag(
            getGenreDisplayName(genreName),
            genreName,
            state.selectedGenres.includes(genreName),
            () => handleGenreClick(genreName, tag)
        );
        elements.genreFilterContainer.appendChild(tag);
    });

    requestAnimationFrame(() => updateGenreFilterCollapse());
    syncMobileSheetFilters();
    updateFabState(state);
}

function handleGenreClick(actualValue, tag) {
    flushDeferredComplete();
    const isActive = tag.classList.contains('active');

    if (actualValue === '全部') {
        if (isActive) {
            return;
        }
        state.selectedGenres = [];
    } else if (isActive) {
        state.selectedGenres = state.selectedGenres.filter((genre) => genre !== actualValue);
    } else {
        state.selectedGenres.push(actualValue);
    }

    const restoreFocus = document.activeElement === tag;
    populateGenreFilters(state.allItems);
    const replacement = [...elements.genreFilterContainer.children].find((button) => button.dataset.genre === actualValue);
    if (restoreFocus) {
        replacement?.focus({ preventScroll: true });
    }
    filterAndRenderItems();

    if (isMobileViewport() && replacement) {
        replacement.scrollIntoView({ behavior: getScrollBehavior(), block: 'nearest', inline: 'nearest' });
    }
}

function updateGenreFilterCollapse() {
    updateFilterCollapse(
        elements.genreFilterContainer,
        elements.genreFilterToggle,
        state.genreFiltersExpanded
    );
}

// =====================================================
// 渲染逻辑
// =====================================================

function getCurrentFilters() {
    return {
        searchQuery: state.searchQuery,
        specialFilterMode: state.specialFilterMode,
        selectedRating: state.selectedRating,
        selectedGenres: state.selectedGenres
    };
}

function getFilteredResults(items) {
    return applyFilters(items, getCurrentFilters(), state.currentCategoryId);
}

function filterAndRenderItems(options = {}) {
    clearTimeout(searchTimer);
    const category = getCurrentCategoryState();
    if (!category.latestLoaded && !category.completeLoaded) {
        return;
    }
    const { preserveRenderedContent = false } = options;
    const nextResults = getFilteredResults(state.allItems);
    state.filteredPastAndPresentItems = nextResults.filteredPastAndPresentItems;
    const count = state.filteredPastAndPresentItems.length;
    const sortLabel = state.specialFilterMode ? '按豆瓣评分排列' : '按上映日期排列';
    if (elements.catalogSummary) {
        elements.catalogSummary.textContent = `${category.completeLoaded ? '' : '已载入 '}${count} 部作品 · ${sortLabel}`;
    }

    if (preserveRenderedContent && state.renderedItemCount > 0) {
        const refreshedEnd = getRefreshedPageEndIndex(
            state.filteredPastAndPresentItems,
            state.renderedItemCount,
            ITEMS_PER_PAGE,
            { keepMonthIntact: true }
        );
        const itemsToRender = state.filteredPastAndPresentItems.slice(0, refreshedEnd);
        updateCatalogEmptyState(itemsToRender.length === 0);
        if (sameCatalogItems(state.renderedItems, itemsToRender)) {
            updateFabState(state);
            scheduleCatalogViewportFill();
            return;
        }
        elements.resultsContainer?.replaceChildren();
        state.renderedItems = itemsToRender;
        state.renderedItemCount = itemsToRender.length;
        const tracker = replacePrioritySettleTracker();
        if (itemsToRender.length > 0 && elements.resultsContainer) {
            appendItemsToContainer(
                itemsToRender,
                elements.resultsContainer,
                state.specialFilterMode,
                openIntelDossier,
                openTrailerModal,
                {
                    isMobile: isMobileViewport(),
                    onPriorityPostersSettled: () => tracker.settle()
                }
            );
        } else {
            tracker.settle();
        }
    } else {
        startRendering();
    }

    updateFabState(state);
    scheduleCatalogViewportFill();
}

function getCatalogScrollHost() {
    return isMobileViewport() ? document.getElementById('main-content') : window;
}

function updateCatalogEmptyState(isEmpty) {
    if (!elements.noResults) {
        return;
    }
    elements.noResults.hidden = !isEmpty;
    if (!isEmpty) {
        return;
    }
    const hasFilters = Boolean(
        state.searchQuery ||
        state.specialFilterMode ||
        state.selectedRating !== '全部' ||
        state.selectedGenres.length
    );
    elements.noResults.dataset.state = 'empty';
    if (elements.noResultsMessage) {
        elements.noResultsMessage.textContent = hasFilters
            ? '没有找到符合条件的作品。'
            : '这个分类暂时没有作品。';
    }
    if (elements.resetCatalogFilters) {
        elements.resetCatalogFilters.hidden = !hasFilters;
    }
}

function startRendering() {
    if (elements.skeletonContainer) {
        elements.skeletonContainer.hidden = true;
    }

    elements.resultsContainer?.replaceChildren();
    updateCatalogEmptyState(state.filteredPastAndPresentItems.length === 0);

    if (document.body.style.visibility !== 'visible') {
        document.body.style.visibility = 'visible';
    }

    state.renderedItemCount = 0;
    state.renderedItems = [];
    const tracker = replacePrioritySettleTracker();

    if (state.filteredPastAndPresentItems.length > 0) {
        loadMoreItems();
    } else {
        tracker.settle();
        if (elements.loader) {
            elements.loader.hidden = true;
        }
    }
}

function appendNextItemsToResults() {
    if (!elements.resultsContainer) {
        return 0;
    }
    const { startIndex, endIndex } = getNextPageRange(
        state.filteredPastAndPresentItems,
        state.renderedItemCount,
        ITEMS_PER_PAGE,
        { keepMonthIntact: true }
    );
    const itemsToRender = state.filteredPastAndPresentItems.slice(startIndex, endIndex);
    if (itemsToRender.length > 0) {
        const tracker = prioritySettleTracker;
        appendItemsToContainer(
            itemsToRender,
            elements.resultsContainer,
            state.specialFilterMode,
            openIntelDossier,
            openTrailerModal,
            {
                isMobile: isMobileViewport(),
                onPriorityPostersSettled: () => tracker?.settle()
            }
        );
        state.renderedItemCount = endIndex;
        state.renderedItems.push(...itemsToRender);
    }

    return itemsToRender.length;
}

let catalogFillFrame = 0;

function scheduleCatalogViewportFill() {
    if (catalogFillFrame) {
        return;
    }
    catalogFillFrame = requestAnimationFrame(() => {
        catalogFillFrame = 0;
        const host = isMobileViewport() && document.getElementById('main-content');
        if (
            host &&
            host.clientHeight > 0 &&
            !host.closest('[hidden]') &&
            host.scrollHeight <= host.clientHeight + 1 &&
            state.renderedItemCount < state.filteredPastAndPresentItems.length
        ) {
            loadMoreItems();
        }
    });
}

function loadMoreItems() {
    if (state.isLoading) {
        return;
    }

    state.isLoading = true;

    if (elements.loader && !elements.loadingOverlay?.classList.contains('visible')) {
        elements.loader.hidden = false;
    }

    appendNextItemsToResults();

    state.isLoading = false;
    if (elements.loader) {
        elements.loader.hidden = true;
    }
    scheduleCatalogViewportFill();
}

// =====================================================
// 初始化
// =====================================================

async function initialize(initialCategoryId = DEFAULT_CATEGORY_ID) {
    updateDoubanUI();
    populateRatingFilters();
    populateGenreFilters([]);

    const catState = state.categoryState[initialCategoryId];
    const hasCachedData = catState.completeLoaded || catState.latestLoaded;

    if (!hasCachedData) {
        state.renderedItems = [];
        state.renderedItemCount = 0;
        showSkeletonLoader(elements.resultsContainer, elements.skeletonContainer);
    }

    try {
        const statusPromise = hydrateDoubanStatuses().catch((error) => {
            console.error('Douban status hydration failed:', error);
        });
        const loaded = await ensureCategoryLoaded(initialCategoryId);
        if (!loaded) {
            showLoadError();
        }
        await statusPromise;
    } catch (error) {
        console.error('Initialize failed:', error);
        showLoadError();
    }
}

function setupEventListeners() {
    elements.categoryFilterContainer?.addEventListener('click', (event) => {
        const target = event.target.closest('.genre-tag');
        if (!target || !target.dataset.category) {
            return;
        }
        window.location.hash = target.dataset.category;
    });

    window.addEventListener('hashchange', () => {
        const categoryId = window.location.hash.replace('#', '');
        if (CATEGORY_CONFIG[categoryId]) {
            void switchCategory(categoryId);
        }
    });

    elements.resetCatalogFilters?.addEventListener('click', () => {
        flushDeferredComplete();
        resetFilterState();
        populateRatingFilters();
        populateGenreFilters(state.allItems);
        filterAndRenderItems();
        (isMobileViewport() ? document.getElementById('main-content') : elements.radarSearchInput)?.focus();
    });

    elements.fileInput?.addEventListener('change', (event) => {
        const file = event.target.files?.[0];
        if (!file) {
            return;
        }

        const reader = new FileReader();
        reader.onerror = () => {
            const message = `读取文件「${file.name}」失败，请重试。`;
            showLoadError(message);
            event.target.value = '';
        };
        reader.onload = (readerEvent) => {
            try {
                const data = JSON.parse(String(readerEvent.target?.result || ''));
                ingestCategoryData(state.currentCategoryId, data, 'complete', state.categoryState, {
                    getCurrentCategoryId: () => state.currentCategoryId,
                    onSync: () => syncCurrentCategoryData()
                });
                const catState = state.categoryState[state.currentCategoryId];
                catState.latestLoaded = true;
                catState.completeLoaded = true;
                if (elements.statusMessage) {
                    elements.statusMessage.textContent = `已加载文件：${file.name}`;
                    elements.statusMessage.dataset.state = 'success';
                    elements.statusMessage.closest('.file-loader')?.classList.add('visible');
                }
            } catch {
                showLoadError(`文件「${file.name}」不是有效的当前分类 JSON 文件。`);
            } finally {
                event.target.value = '';
            }
        };
        reader.readAsText(file);
    });

    const updateBackToTop = setupBackToTop(elements.backToTopBtn, getCatalogScrollHost);
    let scrollFrame = 0;

    const isDiscoverViewActive = () => {
        if (!isMobileViewport()) {
            return true;
        }
        const discover = document.getElementById('mobile-view-discover');
        return Boolean(discover && !discover.hidden);
    };

    const readScrollState = () => {
        if (isMobileViewport()) {
            const host = document.getElementById('main-content');
            if (host) {
                const top = host.scrollTop;
                const range = Math.max(1, host.scrollHeight - host.clientHeight);
                return { scrollY: top, scrollRange: range, viewportEnd: host.clientHeight + top, scrollHeight: host.scrollHeight };
            }
        }
        const top = window.scrollY;
        return {
            scrollY: top,
            scrollRange: Math.max(1, document.documentElement.scrollHeight - window.innerHeight),
            viewportEnd: window.innerHeight + top,
            scrollHeight: document.body.offsetHeight
        };
    };

    const updateScrollDrivenUI = () => {
        scrollFrame = 0;
        if (!isDiscoverViewActive()) {
            updateBackToTop(0);
            return;
        }
        const { scrollY, scrollRange, viewportEnd, scrollHeight } = readScrollState();
        const progress = Math.max(0, Math.min(1, scrollY / scrollRange));
        document.documentElement.style.setProperty('--page-progress', String(progress));

        updateBackToTop(scrollY);
        if (!state.isLoading && viewportEnd >= scrollHeight - 500) {
            flushDeferredComplete();
            loadMoreItems();
        }
    };
    const scheduleScrollFrame = () => {
        if (!scrollFrame) {
            scrollFrame = requestAnimationFrame(updateScrollDrivenUI);
        }
    };

    window.addEventListener('scroll', scheduleScrollFrame, { passive: true });
    document.getElementById('mobile-shell')?.addEventListener('scroll', (event) => {
        if (!isDiscoverViewActive()) {
            return;
        }
        const discover = document.getElementById('mobile-view-discover');
        if (discover && discover.contains(event.target)) {
            scheduleScrollFrame();
        }
    }, { passive: true, capture: true });
    scheduleScrollFrame();

    elements.genreFilterToggle?.addEventListener('click', () => {
        state.genreFiltersExpanded = !state.genreFiltersExpanded;
        updateGenreFilterCollapse();
    });

    window.addEventListener('resize', () => {
        requestAnimationFrame(updateGenreFilterCollapse);
        scheduleScrollFrame();
    }, { passive: true });

    if (elements.radarSearchInput) {
        const scheduleSearch = () => {
            clearTimeout(searchTimer);
            const value = elements.radarSearchInput.value;
            state.searchQuery = value.trim();
            const mobileSheetSearch = document.getElementById('mobile-sheet-search');
            if (mobileSheetSearch && mobileSheetSearch.value !== value) {
                mobileSheetSearch.value = value;
            }
            updateFabState(state);
            flushDeferredComplete();
            if (!state.searchQuery) {
                filterAndRenderItems();
            } else {
                searchTimer = window.setTimeout(filterAndRenderItems, 150);
            }
        };
        elements.radarSearchInput.addEventListener('input', (event) => {
            if (!event.isComposing) {
                scheduleSearch();
            }
        });
        elements.radarSearchInput.addEventListener('compositionstart', () => clearTimeout(searchTimer));
        elements.radarSearchInput.addEventListener('compositionend', scheduleSearch);
    }

    window.addEventListener('focus', scheduleCurrentCategoryRefresh);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            scheduleCurrentCategoryRefresh();
        }
    });
}

async function shareDossier(item, options) {
    if (!item) {
        showToast('当前没有可分享内容');
        return;
    }

    try {
        const { ShareModule } = await import('./share.js?v=20261228a');
        await ShareModule.shareItem(item, options);
    } catch (error) {
        console.error('分享失败:', error);
        showToast('分享未完成');
    }
}

// =====================================================
// 启动应用
// =====================================================

function registerServiceWorker() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
        return;
    }
    const { protocol, hostname } = window.location;
    const isSecureContext =
        protocol === 'https:' || hostname === 'localhost' || hostname === '127.0.0.1';
    if (!isSecureContext) {
        return;
    }
    navigator.serviceWorker.register('./sw.js').catch((error) => {
        console.warn('Service Worker registration failed:', error);
    });
}

function bootstrapApp() {
    registerServiceWorker();
    cacheElements();
    document.title = DEFAULT_TITLE;

    let initialCategory = window.location.hash.replace('#', '');
    if (!CATEGORY_CONFIG[initialCategory]) {
        initialCategory = DEFAULT_CATEGORY_ID;
        window.location.hash = DEFAULT_CATEGORY_ID;
    }

    setCurrentCategory(initialCategory);

    setupEventListeners();
    initMobileLayout();
    setupEditorialMotion();

    initDossierEvents(shareDossier, openTrailerModal);
    initTrailerModalEvents();
    initMobileSheetEvents(undefined, { getState: () => state });

    initMobileShell({
        getCategoryId: () => state.currentCategoryId,
        getCategoryState: (categoryId) => state.categoryState[categoryId],
        getAllItems: () => collectAllLoadedItems(),
        ensureCategoryLoaded: (categoryId) => ensureCategoryComplete(categoryId),
        onCategorySelect: (categoryId) => {
            if (location.hash !== `#${categoryId}`) {
                location.hash = categoryId;
            } else {
                void switchCategory(categoryId);
            }
        },
        onItemOpen: (itemId) => {
            const item = state.allItems.find((entry) => String(entry.id) === String(itemId));
            if (item) {
                openIntelDossier(item);
            }
        },
        onCollectionItemOpen: (item) => openIntelDossier(item),
        onViewChange: (view) => {
            if (view === 'search') {
                syncMobileSheetFilters();
                flushDeferredComplete();
                void ensureCategoryComplete(state.currentCategoryId);
            }
            if (view === 'discover') {
                scheduleCatalogViewportFill();
            }
        }
    });

    configureDoubanSync({
        onHydrated: () => {
            syncCurrentCategoryData();
            resetMobileMeCache();
            syncMobileShell();
        }
    });

    void initialize(initialCategory);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapApp, { once: true });
} else {
    bootstrapApp();
}
