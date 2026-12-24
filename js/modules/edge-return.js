/**
 * 手机端侧滑返回手势模块
 * 仅在面板左侧内缩 24–56px 起手且向右拖动时触发，避让系统边缘手势与正常滚动。
 */

import { isMobileViewport } from './viewport.js?v=20261223a';

/**
 * 创建单次侧滑返回状态机（纯逻辑，供单元测试）。
 * @param {{ x: number, y: number }} start
 * @param {number} width
 */
export function createReturnGesture(start, width) { // exported for tests
    let phase = 'candidate';
    let distance = 0;
    let previous = 0;
    return {
        move(point) {
            if (phase === 'cancelled' || phase === 'complete') {
                return { phase, distance: 0 };
            }
            const x = point.x - start.x;
            const y = Math.abs(point.y - start.y);
            if (phase === 'candidate' && Math.max(Math.abs(x), y) >= 12) {
                phase = x > y * 1.5 ? 'dragging' : 'cancelled';
            }
            if (phase === 'dragging' && (x < previous - 12 || x < 0 || y > Math.max(24, x / 1.5))) {
                phase = 'cancelled';
            }
            previous = x;
            distance = phase === 'dragging' ? Math.min(width, Math.max(0, x)) : 0;
            return { phase, distance };
        },
        finish() {
            const complete = phase === 'dragging' && distance >= Math.max(72, width * 0.25);
            phase = complete ? 'complete' : 'cancelled';
            return complete;
        },
        cancel() {
            phase = 'cancelled';
            distance = 0;
        }
    };
}

/**
 * 为浮层面板绑定左侧内缩滑返手势，返回销毁函数以释放全局监听与观察器。
 * @param {HTMLElement|null} panel
 * @param {() => void} onReturn
 * @returns {() => void}
 */
export function attachEdgeReturn(panel, onReturn) {
    if (!panel) {
        return () => {};
    }

    const controller = new AbortController();
    const { signal } = controller;
    let session = null;
    let pointer = undefined;
    let captured = false;
    let suppressUntil = 0;

    const isValid = () => isMobileViewport() && panel.classList.contains('active') && !panel.inert;

    function reset() {
        session?.cancel();
        session = null;
        captured = false;
        panel.classList.remove('return-dragging');
        panel.style.removeProperty('--return-distance');
        if (pointer !== undefined && panel.hasPointerCapture?.(pointer)) {
            panel.releasePointerCapture(pointer);
        }
        pointer = undefined;
    }

    panel.addEventListener('pointerdown', (event) => {
        reset();
        if (!isValid() || !event.isPrimary || event.button !== 0) {
            return;
        }
        if (
            event.target.closest('button,a,input,textarea,select,[contenteditable="true"]') ||
            document.activeElement?.matches('input,textarea,[contenteditable="true"]') ||
            window.getSelection()?.toString()
        ) {
            return;
        }
        const bounds = panel.getBoundingClientRect();
        const inset = event.clientX - bounds.left;
        if (event.clientX < 24 || inset < 24 || inset > 56) {
            return;
        }
        for (let node = event.target; node && node !== panel; node = node.parentElement) {
            if (node.scrollWidth > node.clientWidth && /auto|scroll/.test(getComputedStyle(node).overflowX)) {
                return;
            }
        }
        session = createReturnGesture({ x: event.clientX, y: event.clientY }, bounds.width);
        pointer = event.pointerId;
    }, { signal });

    window.addEventListener('pointerdown', (event) => {
        if (session && event.pointerId !== pointer) {
            reset();
        }
    }, { passive: true, signal });

    panel.addEventListener('pointermove', (event) => {
        if (!session || event.pointerId !== pointer) {
            return;
        }
        if (!isValid()) {
            reset();
            return;
        }
        const result = session.move({ x: event.clientX, y: event.clientY });
        if (result.phase === 'cancelled') {
            reset();
            return;
        }
        if (result.phase === 'dragging') {
            if (!captured) {
                captured = true;
                panel.setPointerCapture?.(pointer);
            }
            panel.classList.add('return-dragging');
            panel.style.setProperty('--return-distance', `${result.distance}px`);
            if (event.cancelable) {
                event.preventDefault();
            }
            suppressUntil = performance.now() + 500;
        }
    }, { signal });

    panel.addEventListener('pointerup', (event) => {
        if (!session || event.pointerId !== pointer) {
            return;
        }
        session.move({ x: event.clientX, y: event.clientY });
        const complete = isValid() && session.finish();
        reset();
        if (complete) {
            onReturn();
        }
    }, { signal });

    for (const type of ['pointercancel', 'lostpointercapture']) {
        panel.addEventListener(type, reset, { signal });
    }

    window.addEventListener('click', (event) => {
        if (performance.now() >= suppressUntil) {
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        suppressUntil = 0;
    }, { capture: true, signal });

    for (const type of ['resize', 'orientationchange', 'pagehide', 'popstate', 'hashchange']) {
        window.addEventListener(type, reset, { signal });
    }
    window.visualViewport?.addEventListener('resize', reset, { signal });
    document.addEventListener('visibilitychange', reset, { signal });

    const observer = new MutationObserver(() => {
        if (session && !isValid()) {
            reset();
        }
    });
    observer.observe(panel, { attributes: true, attributeFilter: ['class', 'inert', 'aria-hidden'] });

    return () => {
        reset();
        observer.disconnect();
        controller.abort();
    };
}
