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
    let pendingBack = false;

    const sync = () => {
        pendingBack = false;
        const token = host.history.state?.cinescopeModal;
        const target = [];
        let visit = visits.get(token);
        while (visit && visit.hash === host.location.hash) {
            target.unshift(visit);
            visit = visits.get(visit.parent);
        }
        let shared = 0;
        while (shared < entries.length && shared < target.length && entries[shared] === target[shared]) {
            shared += 1;
        }
        while (entries.length > shared) {
            entries.pop().onClose();
        }
        for (const entry of target.slice(shared)) {
            entries.push(entry);
            entry.onRestore?.();
        }
    };

    const stepBack = (steps) => {
        if (steps <= 0 || pendingBack) {
            return;
        }
        pendingBack = true;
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
            const token = `${id}-${session}-${++sequence}`;
            const entry = {
                id,
                token,
                parent: entries.at(-1)?.token,
                hash: host.location.hash,
                onClose,
                onRestore,
                invalidated: false
            };
            visits.set(token, entry);
            entries.push(entry);
            host.history.pushState({ ...host.history.state, cinescopeModal: token }, '', host.location.href);
        },
        /**
         * 标记失效的弹层历史项（如跨视口切换时关闭的手机专属面板），
         * 后续关闭其父级视图时将一并跳过这些失效步骤。
         * @param {string} id
         */
        invalidate(id) {
            for (let i = entries.length - 1; i >= 0; i -= 1) {
                if (entries[i].id === id) {
                    entries[i].invalidated = true;
                }
            }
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
            const topEntry = entries.at(-1);
            if (host.history.state?.cinescopeModal !== topEntry.token || host.location.hash !== topEntry.hash) {
                sync();
                return true;
            }
            stepBack(entries.length - targetIndex);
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
