/**
 * 弹层历史栈管理模块
 * 通过唯一访问令牌记录弹层/视图栈，配合浏览器返回与前进恢复状态。
 */

/**
 * 创建弹层历史管理器（纯逻辑，可注入 mock window 进行测试）。
 * @param {Window|object} host
 */
export function createModalHistory(host) { // exported for tests
    const entries = [];
    const visits = new Map();
    let sequence = 0;
    const session = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let pendingNav = false;
    let lastSkippedToken = null;
    let lastObservedSeq = 0;

    const hasValidForwardSuccessor = (visit) => {
        let cursor = visit ? visits.get(visit.next) : null;
        while (cursor && cursor.hash === host.location.hash) {
            if (!cursor.invalidated) {
                return true;
            }
            cursor = visits.get(cursor.next);
        }
        return false;
    };

    const stepBack = (steps) => {
        if (steps <= 0 || pendingNav) {
            return;
        }
        pendingNav = true;
        if (typeof host.history.go === 'function' && steps > 1) {
            host.history.go(-steps);
            return;
        }
        host.history.back();
        // 兼容仅实现 back() 的测试宿主：同步触发剩余回退步骤。
        if (steps > 1) {
            for (let i = 1; i < steps; i += 1) {
                host.history.back();
            }
        }
    };

    const stepForward = () => {
        if (pendingNav) {
            return;
        }
        pendingNav = true;
        if (typeof host.history.forward === 'function') {
            host.history.forward();
            return;
        }
        if (typeof host.history.go === 'function') {
            host.history.go(1);
        }
    };

    const sync = () => {
        pendingNav = false;
        const token = host.history.state?.cinescopeModal;
        const landedVisit = visits.get(token);
        const landedSeq = landedVisit ? landedVisit.seq : 0;
        const movingForward = landedSeq > lastObservedSeq;
        lastObservedSeq = landedSeq;

        const target = [];
        let visit = landedVisit;
        while (visit && visit.hash === host.location.hash) {
            if (!visit.invalidated) {
                target.unshift(visit);
            }
            visit = visits.get(visit.parent);
        }
        // 比较公共前缀时同步排除当前栈与目标栈中的失效祖先，避免关闭子层时误关闭并重开原详情丢失滚动位置。
        const activeEntries = entries.filter((entry) => !entry.invalidated);
        let shared = 0;
        while (shared < activeEntries.length && shared < target.length && activeEntries[shared] === target[shared]) {
            shared += 1;
        }
        for (let i = activeEntries.length - 1; i >= shared; i -= 1) {
            activeEntries[i].onClose();
        }
        entries.length = 0;
        entries.push(...activeEntries.slice(0, shared));
        for (const entry of target.slice(shared)) {
            entries.push(entry);
            entry.onRestore?.();
        }

        // 原生后退/前进落入已失效历史项时按方向跳过：
        // 前进且后方存在有效后续项时向前跳过以恢复合法详情；否则退回上一有效步骤，防停在空步骤。
        if (landedVisit && landedVisit.invalidated && landedVisit.hash === host.location.hash && lastSkippedToken !== token) {
            lastSkippedToken = token;
            if (movingForward && hasValidForwardSuccessor(landedVisit)) {
                stepForward();
            } else {
                stepBack(1);
            }
            return;
        }
        if (!landedVisit || !landedVisit.invalidated) {
            lastSkippedToken = null;
        }
    };

    host.addEventListener('popstate', sync);
    host.addEventListener('hashchange', sync);

    return {
        open(id, onClose, onRestore) {
            const existing = entries.find((entry) => entry.id === id);
            if (existing) {
                existing.onClose = onClose;
                existing.onRestore = onRestore;
                existing.invalidated = false;
                return;
            }
            const currentToken = host.history.state?.cinescopeModal;
            const currentVisit = visits.get(currentToken);
            const seq = ++sequence;
            const token = `${id}-${session}-${seq}`;
            const entry = {
                id,
                seq,
                token,
                parent: currentVisit?.hash === host.location.hash ? currentVisit.token : entries.at(-1)?.token,
                next: null,
                hash: host.location.hash,
                onClose,
                onRestore,
                invalidated: false
            };
            if (currentVisit && currentVisit.hash === host.location.hash) {
                currentVisit.next = token;
            }
            visits.set(token, entry);
            entries.push(entry);
            lastSkippedToken = null;
            lastObservedSeq = seq;
            host.history.pushState({ ...host.history.state, cinescopeModal: token }, '', host.location.href);
        },
        /**
         * 标记失效的弹层历史项（如跨视口切换或 bfcache pagehide 时清理的面板）。
         * @param {string} id
         */
        invalidate(id) {
            for (const visit of visits.values()) {
                if (visit.id === id) {
                    visit.invalidated = true;
                }
            }
        },
        revalidate(id) {
            const token = host.history.state?.cinescopeModal;
            const current = visits.get(token);
            if (current && current.id === id) {
                current.invalidated = false;
                if (!entries.includes(current)) {
                    entries.push(current);
                }
            }
        },
        isTop(id) {
            const token = host.history.state?.cinescopeModal;
            const current = visits.get(token);
            return Boolean(current && current.id === id && current.hash === host.location.hash);
        },
        close(id) {
            const targetIndex = entries.findLastIndex((entry) => entry.id === id);
            if (targetIndex === -1) {
                return false;
            }
            const trailingEntries = entries.slice(targetIndex + 1);
            if (trailingEntries.some((entry) => !entry.invalidated)) {
                return false;
            }
            const targetEntry = entries[targetIndex];
            const currentToken = host.history.state?.cinescopeModal;
            const currentVisit = visits.get(currentToken);
            if (!currentVisit || currentVisit.hash !== targetEntry.hash) {
                sync();
                return true;
            }
            // 按真实历史链表计算从当前指针退回 targetEntry 的步数（含中间/尾部失效步骤）。
            let steps = 0;
            let cursor = currentVisit;
            let reachedTarget = false;
            while (cursor && cursor.hash === targetEntry.hash) {
                steps += 1;
                if (cursor === targetEntry) {
                    reachedTarget = true;
                    break;
                }
                if (!cursor.invalidated) {
                    return false;
                }
                cursor = visits.get(cursor.parent);
            }
            if (!reachedTarget) {
                sync();
                return true;
            }
            // 若 targetEntry 下方紧邻已失效祖先，一并跳过避免回退落入失效步骤。
            let parentCursor = visits.get(targetEntry.parent);
            while (parentCursor && parentCursor.hash === targetEntry.hash && parentCursor.invalidated) {
                steps += 1;
                parentCursor = visits.get(parentCursor.parent);
            }
            stepBack(steps);
            return true;
        }
    };
}

let modalHistory;

/**
 * 获取全局弹层历史单例。
 */
export function getModalHistory() {
    return (modalHistory ||= createModalHistory(window));
}
