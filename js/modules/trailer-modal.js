/**
 * 预告片弹层模块
 * 使用独立新 iframe 实例加载/卸载，避免空地址导航干扰主页面历史记录。
 */

import { focusModal, restoreModalFocus, syncBodyModalState, trapFocus } from './modal-state.js?v=20261223a';
import { getModalHistory } from './modal-history.js?v=20261223a';
import { isSafeTrailerEmbedUrl, isSafeTrailerPageUrl } from './catalog-normalizer.js?v=20261223a';

let currentTrailerItem = null;
let currentTrailerIndex = 0;
let trailerReturnFocus = null;

function getTrailerState() {
    const trailers = Array.isArray(currentTrailerItem?.trailers) ? currentTrailerItem.trailers : [];
    const nextIndex = Math.min(Math.max(currentTrailerIndex, 0), Math.max(trailers.length - 1, 0));
    return {
        item: currentTrailerItem,
        trailers,
        trailer: trailers[nextIndex] || null,
        index: nextIndex
    };
}

function renderTrailerModal() {
    const { item, trailers, trailer, index } = getTrailerState();
    const titleElement = document.getElementById('trailer-modal-title');
    const subtitleElement = document.getElementById('trailer-modal-subtitle');
    const iframeElement = document.getElementById('trailer-modal-frame');
    const listElement = document.getElementById('trailer-modal-list');
    const externalLink = document.getElementById('trailer-modal-link');

    if (titleElement) {
        titleElement.textContent = item?.title || '预告片';
    }
    if (subtitleElement) {
        subtitleElement.textContent = trailer?.title || '';
    }
    if (iframeElement) {
        const frame = iframeElement.cloneNode(false);
        frame.src = isSafeTrailerEmbedUrl(trailer?.embedUrl) ? trailer.embedUrl : 'about:blank';
        frame.title = trailer?.title || item?.title || '预告片';
        iframeElement.replaceWith(frame);
    }
    if (externalLink) {
        if (isSafeTrailerPageUrl(trailer?.url)) {
            externalLink.href = trailer.url;
            externalLink.hidden = false;
        } else {
            externalLink.hidden = true;
            externalLink.removeAttribute('href');
        }
    }
    if (listElement) {
        listElement.replaceChildren();
        trailers.forEach((entry, entryIndex) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'trailer-list-btn';
            if (entryIndex === index) {
                button.classList.add('active');
            }
            button.textContent = trailers.length > 1 ? `预告片 ${entryIndex + 1}` : '当前预告片';
            button.title = entry.title || '预告片';
            button.addEventListener('click', () => {
                currentTrailerIndex = entryIndex;
                renderTrailerModal();
            });
            listElement.appendChild(button);
        });
    }
}

/**
 * 打开预告片弹层。
 * @param {object} item
 * @param {number} [trailerIndex]
 */
export function openTrailerModal(item, trailerIndex = 0) {
    if (!item || !Array.isArray(item.trailers) || item.trailers.length === 0) {
        return;
    }

    const overlay = document.getElementById('trailer-modal-overlay');
    const modal = document.getElementById('trailer-modal');
    if (!overlay || !modal) {
        return;
    }

    if (!modal.classList.contains('active')) {
        trailerReturnFocus = document.activeElement;
    }

    currentTrailerItem = item;
    currentTrailerIndex = trailerIndex;
    renderTrailerModal();
    overlay.setAttribute('aria-hidden', 'false');
    modal.removeAttribute('inert');
    modal.setAttribute('aria-hidden', 'false');
    overlay.classList.add('active');
    modal.classList.add('active');
    syncBodyModalState();
    getModalHistory().open('trailer', () => closeTrailerModal({ fromHistory: true }), () => openTrailerModal(item, trailerIndex));
    focusModal(modal, '#close-trailer-modal-btn');
}

function closeTrailerModal(options = {}) {
    const overlay = document.getElementById('trailer-modal-overlay');
    const modal = document.getElementById('trailer-modal');
    const iframeElement = document.getElementById('trailer-modal-frame');
    if (!overlay || !modal) {
        return;
    }
    if (!options.fromHistory && modal.classList.contains('active') && getModalHistory().close('trailer')) {
        return;
    }

    overlay.setAttribute('aria-hidden', 'true');
    modal.setAttribute('aria-hidden', 'true');
    modal.setAttribute('inert', '');
    overlay.classList.remove('active');
    modal.classList.remove('active');
    if (iframeElement) {
        const emptyFrame = iframeElement.cloneNode(false);
        emptyFrame.removeAttribute('src');
        iframeElement.replaceWith(emptyFrame);
    }
    currentTrailerItem = null;
    currentTrailerIndex = 0;
    syncBodyModalState();
    restoreModalFocus(trailerReturnFocus);
    trailerReturnFocus = null;
}

/**
 * 初始化预告片弹层事件监听。
 */
export function initTrailerModalEvents() {
    const overlay = document.getElementById('trailer-modal-overlay');
    const closeButton = document.getElementById('close-trailer-modal-btn');

    if (overlay) {
        overlay.addEventListener('click', () => closeTrailerModal());
    }
    if (closeButton) {
        closeButton.addEventListener('click', () => closeTrailerModal());
    }

    document.addEventListener('keydown', (event) => {
        const modal = document.getElementById('trailer-modal');
        if (!modal?.classList.contains('active')) {
            return;
        }
        if (event.key === 'Escape') {
            closeTrailerModal();
            return;
        }
        trapFocus(event, modal);
    });
}
