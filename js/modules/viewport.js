/**
 * 响应式断点判断工具
 * 统一使用 matchMedia('(max-width: 760px)')，避免各模块混用 innerWidth 与 matchMedia 造成边界不一致。
 */

export const MOBILE_BREAKPOINT_QUERY = '(max-width: 760px)';

/**
 * 获取移动端媒体查询对象（非浏览器环境返回 null）。
 * @returns {MediaQueryList|null}
 */
export function getMobileMediaQuery() {
    if (typeof globalThis.matchMedia !== 'function') {
        return null;
    }
    return globalThis.matchMedia(MOBILE_BREAKPOINT_QUERY);
}

/**
 * 判断当前是否处于手机端断点。
 * @returns {boolean}
 */
export function isMobileViewport() {
    const media = getMobileMediaQuery();
    if (media) {
        return media.matches;
    }
    return typeof globalThis.innerWidth === 'number' && globalThis.innerWidth <= 760;
}
