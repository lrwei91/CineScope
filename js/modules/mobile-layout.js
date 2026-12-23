/**
 * 移动端布局模块
 * 负责桌面 ↔ 手机节点搬运、视口切换与软键盘可视区域变量同步。
 */

import { closeMobileFilterSheet } from './mobile-sheet.js?v=20261223a';
import { getMobileMediaQuery } from './viewport.js?v=20261223a';

let syncCategory = () => {};

/**
 * 在分类切换后重新同步移动端/桌面端可见性状态。
 * @param {string} categoryId
 */
export function syncMobileCategory(categoryId) {
    syncCategory(categoryId);
}

/**
 * 初始化桌面/手机节点重排与视口高度同步，返回销毁函数。
 * @returns {() => void}
 */
export function initMobileLayout() {
    const media = getMobileMediaQuery();
    if (!media) {
        return () => {};
    }

    const controller = new AbortController();
    const { signal } = controller;
    const categories = document.querySelector('.category-navigation');
    const hero = document.querySelector('.hero-header');
    const filter = document.getElementById('mobile-filter-fab');
    const share = document.getElementById('share-dossier-btn');
    const back = document.getElementById('close-dossier-btn');
    const nav = document.getElementById('mobile-bottom-nav');
    const main = document.getElementById('main-content');
    const mainMarker = document.createComment('desktop catalog placement');
    main?.before(mainMarker);
    const discover = document.getElementById('mobile-view-discover');
    const aboutContent = document.getElementById('mobile-about-content');

    const movable = [hero, filter, share, back]
        .filter(Boolean)
        .map((node) => {
            const marker = document.createComment('desktop placement');
            node.before(marker);
            return { node, marker };
        });

    function render() {
        const mobile = media.matches;
        if (categories) {
            categories.hidden = mobile;
        }
        if (filter) {
            filter.hidden = mobile;
        }
    }

    function layout() {
        if (media.matches) {
            if (main && discover) {
                discover.append(main);
            }
            if (aboutContent && hero) {
                aboutContent.prepend(hero);
            }
            const toolbar = document.getElementById('dossier-mobile-toolbar');
            if (toolbar && back && share) {
                toolbar.append(back, share);
            }
        } else {
            if (main) {
                mainMarker.after(main);
            }
            closeMobileFilterSheet();
            for (const { node, marker } of movable) {
                marker.after(node);
            }
            if (filter) {
                filter.hidden = false;
            }
        }
        render();
    }

    syncCategory = render;

    if (nav) {
        nav.dataset.layoutManaged = 'true';
    }

    media.addEventListener('change', layout, { signal });
    layout();

    const updateNavHeight = () => {
        if (!nav) {
            return;
        }
        const height = nav.getBoundingClientRect().height;
        if (height) {
            document.documentElement.style.setProperty('--mobile-bottom-height', `${height}px`);
        }
    };
    const resizeObserver = nav && typeof ResizeObserver === 'function'
        ? new ResizeObserver(updateNavHeight)
        : null;
    if (resizeObserver && nav) {
        resizeObserver.observe(nav);
    }

    const viewport = window.visualViewport;
    const resizeViewport = () => {
        const editing = document.activeElement?.matches('input,textarea,[contenteditable="true"]');
        document.body.classList.toggle(
            'mobile-keyboard-open',
            media.matches && editing && (viewport?.scale || 1) === 1
                && innerHeight - (viewport?.height || innerHeight) > 100
        );
        document.documentElement.style.setProperty('--visible-height', `${viewport?.height || innerHeight}px`);
        document.documentElement.style.setProperty('--viewport-top', `${viewport?.offsetTop || 0}px`);
    };
    document.addEventListener('focusin', resizeViewport, { signal });
    document.addEventListener('focusout', resizeViewport, { signal });
    viewport?.addEventListener('resize', resizeViewport, { passive: true, signal });
    viewport?.addEventListener('scroll', resizeViewport, { passive: true, signal });
    window.addEventListener('resize', resizeViewport, { passive: true, signal });
    resizeViewport();

    return () => {
        resizeObserver?.disconnect();
        controller.abort();
    };
}
