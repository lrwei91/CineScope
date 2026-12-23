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

    host.addEventListener('popstate', sync);
    host.addEventListener('hashchange', sync);

    return {
        open(id, onClose, onRestore) {
            const existing = entries.find((entry) => entry.id === id);
            if (existing) {
                existing.onClose = onClose;
                existing.onRestore = onRestore;
                return;
            }
            const token = `${id}-${session}-${++sequence}`;
            const entry = {
                id,
                token,
                parent: entries.at(-1)?.token,
                hash: host.location.hash,
                onClose,
                onRestore
            };
            visits.set(token, entry);
            entries.push(entry);
            host.history.pushState({ ...host.history.state, cinescopeModal: token }, '', host.location.href);
        },
        close(id) {
            const entry = entries.at(-1);
            if (!entry || entry.id !== id) {
                return false;
            }
            if (host.history.state?.cinescopeModal !== entry.token || host.location.hash !== entry.hash) {
                sync();
                return true;
            }
            if (!pendingBack) {
                pendingBack = true;
                host.history.back();
            }
            return true;
        },
        peek() {
            return entries.at(-1)?.id || null;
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
