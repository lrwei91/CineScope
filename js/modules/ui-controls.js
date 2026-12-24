/**
 * UI 交互控制模块
 * 负责筛选器展开收起、Toast 提示、返回顶部与一次性入场编排。
 */

import { isMobileViewport } from './viewport.js?v=20261223a';

let toastTimer = 0;

/**
 * 更新筛选器折叠状态（仅桌面端生效）。
 * @param {HTMLElement|null} container
 * @param {HTMLButtonElement|null} toggleButton
 * @param {boolean} isExpanded
 * @param {boolean} [enabled]
 */
export function updateFilterCollapse(container, toggleButton, isExpanded, enabled = true) {
    if (!container || !toggleButton) {
        return;
    }

    container.classList.remove('collapsed');
    container.removeAttribute('data-visible-rows');
    container.style.removeProperty('--collapsed-height');
    toggleButton.hidden = true;
    toggleButton.setAttribute('aria-expanded', 'false');
    toggleButton.setAttribute('aria-controls', container.id);

    if (!enabled || isMobileViewport()) {
        return;
    }

    const tags = [...container.querySelectorAll('.genre-tag')];
    if (tags.length === 0) {
        return;
    }

    const containerTop = container.getBoundingClientRect().top;
    const tagRows = tags.map((tag) => {
        const rect = tag.getBoundingClientRect();
        return {
            tag,
            top: Math.round(rect.top - containerTop),
            bottom: Math.ceil(rect.bottom - containerTop)
        };
    });

    const rowTops = [...new Set(tagRows.map((row) => row.top))].sort((a, b) => a - b);
    if (rowTops.length <= 1) {
        return;
    }

    const visibleRows = new Set(rowTops.slice(0, 1));
    const collapsedHeight = Math.max(
        ...tagRows
            .filter((row) => visibleRows.has(row.top))
            .map((row) => row.bottom)
    );

    for (const row of tagRows) {
        row.tag.toggleAttribute('data-overflow', !visibleRows.has(row.top));
    }

    container.style.setProperty('--collapsed-height', `${collapsedHeight}px`);
    container.dataset.visibleRows = '1';
    container.classList.toggle('collapsed', !isExpanded);
    toggleButton.hidden = false;
    toggleButton.textContent = isExpanded ? '收起' : '展开';
    toggleButton.setAttribute('aria-expanded', String(isExpanded));
}

/**
 * 减弱动效偏好下，滚动直接落到目标位置。
 * @returns {'auto'|'smooth'}
 */
export function getScrollBehavior() {
    return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

/**
 * 显示 Toast 提示；连续触发时取消上一轮定时器，防止新提示被提前关闭。
 * @param {string} message
 */
export function showToast(message) {
    const toast = document.getElementById('toast-notification');
    if (!toast) {
        return;
    }

    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.add('show');
    toastTimer = window.setTimeout(() => {
        toast.classList.remove('show');
        toastTimer = 0;
    }, 3000);
}

/**
 * 返回顶部按钮控制。
 * @param {HTMLButtonElement|null} button
 * @param {() => Window|HTMLElement} [getScrollHost]
 * @returns {(scrollY?: number) => void}
 */
export function setupBackToTop(button, getScrollHost = () => window) {
    if (!button) {
        return () => {};
    }

    button.addEventListener('click', () => {
        getScrollHost().scrollTo({ top: 0, behavior: getScrollBehavior() });
    });

    return (scrollY = window.scrollY) => {
        const isVisible = scrollY > 600;
        button.classList.toggle('visible', isVisible);
        button.hidden = !isVisible;
    };
}

/**
 * 为目录章节启用一次性入场编排，减弱动效下直接显示最终状态。
 * @returns {() => void}
 */
export function setupEditorialMotion() {
    const body = document.body;
    const revealSections = [...document.querySelectorAll('.reveal-section')];
    const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (reducedMotion) {
        revealSections.forEach((section) => section.classList.add('is-visible'));
        return () => {};
    }

    body.classList.add('motion-ready');
    requestAnimationFrame(() => body.classList.add('motion-started'));

    const revealObserver = 'IntersectionObserver' in window
        ? new IntersectionObserver((entries, observer) => {
            entries.forEach((entry) => {
                if (!entry.isIntersecting) {
                    return;
                }
                entry.target.classList.add('is-visible');
                observer.unobserve(entry.target);
            });
        }, { rootMargin: '0px 0px -8% 0px', threshold: 0 })
        : null;

    revealSections.forEach((section) => {
        if (revealObserver) {
            revealObserver.observe(section);
        } else {
            section.classList.add('is-visible');
        }
    });

    return () => {
        revealObserver?.disconnect();
    };
}
