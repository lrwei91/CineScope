/**
 * 移动端 Action Sheet 模块
 * 保留既有筛选面板业务 ID 与镜像同步逻辑。
 */

import { focusModal, restoreModalFocus, syncBodyModalState, trapFocus } from './modal-state.js?v=20261223a';
import { attachEdgeReturn } from './edge-return.js?v=20261223a';
import { getModalHistory } from './modal-history.js?v=20261223a';

let getAppState = () => ({});
let filterReturnFocus = null;

function openMobileFilterSheet(onOpen) {
    const mobileFilterSheet = document.getElementById('mobile-filter-sheet');
    const mobileSheetOverlay = document.getElementById('mobile-sheet-overlay');
    if (!mobileFilterSheet || !mobileSheetOverlay) {
        return;
    }

    if (!mobileFilterSheet.classList.contains('active')) {
        filterReturnFocus = document.activeElement === document.body
            ? document.getElementById('mobile-filter-fab')
            : document.activeElement;
    }
    if (onOpen) {
        onOpen();
    }

    mobileFilterSheet.removeAttribute('inert');
    mobileFilterSheet.setAttribute('aria-hidden', 'false');
    mobileSheetOverlay.classList.add('active');
    mobileFilterSheet.classList.add('active');
    syncBodyModalState();
    document.getElementById('mobile-filter-fab')?.setAttribute('aria-expanded', 'true');
    getModalHistory().open('filter', () => closeMobileFilterSheet({ fromHistory: true }), () => openMobileFilterSheet(syncMobileSheetFilters));
    focusModal(mobileFilterSheet, '#close-filter-sheet');
}

/**
 * 关闭移动端筛选面板。
 * @param {{ fromHistory?: boolean }} [options]
 */
export function closeMobileFilterSheet(options = {}) {
    const mobileFilterSheet = document.getElementById('mobile-filter-sheet');
    const mobileSheetOverlay = document.getElementById('mobile-sheet-overlay');
    if (!mobileFilterSheet || !mobileSheetOverlay) {
        return;
    }

    const wasOpen = mobileFilterSheet.classList.contains('active');
    if (wasOpen && !options.fromHistory && getModalHistory().close('filter')) {
        return;
    }
    mobileFilterSheet.setAttribute('aria-hidden', 'true');
    mobileFilterSheet.setAttribute('inert', '');
    mobileSheetOverlay.classList.remove('active');
    mobileFilterSheet.classList.remove('active');
    syncBodyModalState();
    document.getElementById('mobile-filter-fab')?.setAttribute('aria-expanded', 'false');
    if (wasOpen) {
        restoreModalFocus(filterReturnFocus);
    }
    filterReturnFocus = null;
}

/**
 * 同步移动端筛选面板与桌面筛选状态镜像。
 */
export function syncMobileSheetFilters() {
    const mobileRatingMirror = document.getElementById('mobile-rating-mirror');
    const mobileGenreMirror = document.getElementById('mobile-genre-mirror');
    if (!mobileRatingMirror || !mobileGenreMirror) {
        return;
    }

    const mirrorTags = (sourceSelector, targetContainer) => {
        targetContainer.replaceChildren();
        document.querySelectorAll(sourceSelector).forEach((tag) => {
            const clone = tag.cloneNode(true);
            clone.addEventListener('click', () => {
                tag.click();
                queueMicrotask(() => {
                    syncMobileSheetFilters();
                    updateFabState();
                });
            });
            targetContainer.appendChild(clone);
        });
    };

    mirrorTags('#rating-filter-container .genre-tag', mobileRatingMirror);
    mirrorTags('#genre-filter-container .genre-tag', mobileGenreMirror);

    const mobileSheetSearch = document.getElementById('mobile-sheet-search');
    const mainSearch = document.getElementById('radar-search');
    if (mobileSheetSearch && mainSearch && mobileSheetSearch.value !== mainSearch.value) {
        mobileSheetSearch.value = mainSearch.value;
    }

    const doubanEl = document.getElementById('douban-auth-status');
    const mobileDoubanStatus = document.getElementById('mobile-douban-status');
    if (mobileDoubanStatus && doubanEl) {
        mobileDoubanStatus.textContent = doubanEl.textContent;
    }
}

/**
 * 更新筛选入口徽章数量。
 * @param {object} [appState]
 */
export function updateFabState(appState = getAppState()) {
    const mobileFilterFab = document.getElementById('mobile-filter-fab');
    const fabActiveBadge = document.getElementById('fab-active-badge');
    if (!mobileFilterFab || !fabActiveBadge) {
        return;
    }

    const state = appState || {};
    const hasRating = Boolean(state.selectedRating && state.selectedRating !== '全部') || Boolean(state.specialFilterMode);
    const hasGenre = (state.selectedGenres || []).length > 0;
    const hasSearch = (state.searchQuery || '').length > 0;
    const totalActive =
        (hasRating ? 1 : 0) +
        (hasGenre ? (state.selectedGenres || []).length : 0) +
        (hasSearch ? 1 : 0);

    mobileFilterFab.classList.toggle('has-active', totalActive > 0);
    fabActiveBadge.textContent = String(totalActive);
    fabActiveBadge.hidden = totalActive === 0;
}

/**
 * 初始化移动端 Action Sheet 事件。
 * @param {(() => void)|undefined} onFilterOpen
 * @param {{ getState?: () => object }} [options]
 */
export function initMobileSheetEvents(onFilterOpen, options = {}) {
    getAppState = typeof options.getState === 'function' ? options.getState : getAppState;
    const mobileFilterFab = document.getElementById('mobile-filter-fab');
    const closeFilterSheetBtn = document.getElementById('close-filter-sheet');
    const mobileSheetOverlay = document.getElementById('mobile-sheet-overlay');
    const mobileSheetSearch = document.getElementById('mobile-sheet-search');

    if (mobileFilterFab) {
        mobileFilterFab.addEventListener('click', () => {
            mobileFilterFab.focus();
            openMobileFilterSheet(() => {
                syncMobileSheetFilters();
                if (onFilterOpen) {
                    onFilterOpen();
                }
            });
        });
    }
    document.getElementById('done-mobile-filter')?.addEventListener('click', () => closeMobileFilterSheet());
    if (closeFilterSheetBtn) {
        closeFilterSheetBtn.addEventListener('click', () => closeMobileFilterSheet());
    }
    if (mobileSheetOverlay) {
        mobileSheetOverlay.addEventListener('click', () => closeMobileFilterSheet());
    }

    if (mobileSheetSearch) {
        mobileSheetSearch.addEventListener('input', (event) => {
            const mainSearch = document.getElementById('radar-search');
            if (mainSearch) {
                mainSearch.value = event.target.value;
                mainSearch.dispatchEvent(new InputEvent('input', { isComposing: event.isComposing }));
            }
        });
    }

    for (const type of ['compositionstart', 'compositionend']) {
        mobileSheetSearch?.addEventListener(type, () => {
            document.getElementById('radar-search')?.dispatchEvent(new CompositionEvent(type));
        });
    }

    document.addEventListener('keydown', (event) => {
        const filterSheet = document.getElementById('mobile-filter-sheet');
        if (!filterSheet?.classList.contains('active')) {
            return;
        }
        if (event.key === 'Escape') {
            closeMobileFilterSheet();
            return;
        }
        trapFocus(event, filterSheet);
    });

    attachEdgeReturn(document.getElementById('mobile-filter-sheet'), () => closeMobileFilterSheet());

    updateFabState();
}
