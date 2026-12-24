/**
 * 豆瓣数据同步模块
 * 负责豆瓣状态数据的加载、同步与状态文案更新。
 */

import { DOUBAN_STATUS_URL } from './config.js?v=20261223a';
import { extractDoubanSubjectId } from './catalog-normalizer.js?v=20261223a';
import { formatUpdateTimestamp } from './data-loader.js?v=20261223a';

let doubanStatuses = {};
let doubanStatusesMetadata = null;
let buildReportDoubanStatus = null;
let isDoubanSyncing = false;
let onHydratedCallback = () => {};

/**
 * 配置豆瓣状态水合完成回调。
 * @param {{ onHydrated?: () => void }} [options]
 */
export function configureDoubanSync({ onHydrated = () => {} } = {}) {
    onHydratedCallback = onHydrated;
}

/**
 * 获取相对时间描述，异常时间戳安全返回空串，避免出现 NaN。
 * @param {string|number|Date} timestamp
 * @returns {string}
 */
function getRelativeTimeDesc(timestamp) {
    if (!timestamp) {
        return '';
    }
    const parsedTime = new Date(timestamp).getTime();
    if (Number.isNaN(parsedTime)) {
        return '';
    }
    const diffMs = Date.now() - parsedTime;
    if (diffMs < 0) {
        return '刚刚';
    }
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    if (diffDays <= 0) {
        const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
        if (diffHours <= 0) {
            const diffMinutes = Math.floor(diffMs / (1000 * 60));
            return diffMinutes <= 0 ? '刚刚' : `${diffMinutes}分钟前`;
        }
        return `${diffHours}小时前`;
    }
    return `${diffDays}天前`;
}

/**
 * 获取豆瓣收藏状态映射表。
 * @returns {Record<string, object>}
 */
export function getDoubanStatuses() {
    return doubanStatuses;
}

/**
 * 为项目附加豆瓣收藏状态（不原地修改输入对象）。
 * @param {object} item
 * @returns {object}
 */
export function attachDoubanStatus(item) { // exported for tests
    const verifiedSubjectId = item?.doubanVerified === true
        ? extractDoubanSubjectId(item.doubanLink || item.douban_link_google)
        : null;
    const status = verifiedSubjectId ? doubanStatuses[verifiedSubjectId]?.status || null : null;
    if (item?.doubanCollectionStatus === status) {
        return item;
    }
    return { ...item, doubanCollectionStatus: status };
}

/**
 * 同步所有项目豆瓣收藏状态。
 * @param {Array<object>} items
 * @returns {Array<object>}
 */
export function syncAllItems(items) {
    return items.map(attachDoubanStatus);
}

/**
 * 加载豆瓣收藏状态与构建报告状态。
 * @returns {Promise<void>}
 */
export async function hydrateDoubanStatuses() {
    isDoubanSyncing = true;
    updateDoubanAuthUI();

    try {
        const [response, reportResponse] = await Promise.all([
            fetch(DOUBAN_STATUS_URL, { cache: 'no-cache' }),
            fetch('json/build_report.json', { cache: 'no-cache' }).catch((reportError) => {
                console.warn('Failed to load build report:', reportError);
                return null;
            })
        ]);
        if (!response.ok) {
            throw new Error(`Could not load ${DOUBAN_STATUS_URL}`);
        }
        const payload = await response.json();
        doubanStatuses = payload.statuses || {};
        doubanStatusesMetadata = payload.metadata || null;

        if (reportResponse?.ok) {
            try {
                const reportPayload = await reportResponse.json();
                buildReportDoubanStatus = reportPayload.douban_statuses || null;
            } catch (reportError) {
                console.warn('Failed to parse build report:', reportError);
                buildReportDoubanStatus = null;
            }
        } else {
            buildReportDoubanStatus = null;
        }
    } catch (error) {
        console.error('Failed to hydrate Douban statuses:', error);
        doubanStatuses = {};
        doubanStatusesMetadata = null;
    } finally {
        isDoubanSyncing = false;
        updateDoubanAuthUI();
        onHydratedCallback();
    }
}

function updateDoubanAuthUI() {
    const doubanAuthStatus = document.getElementById('douban-auth-status');
    if (!doubanAuthStatus) {
        return;
    }

    const mobileDoubanStatus = document.getElementById('mobile-douban-status');

    let statusText = '';
    let syncDate = '';
    let statusState = 'ready';
    if (isDoubanSyncing) {
        statusText = '正在读取豆瓣收藏状态';
        statusState = 'loading';
    } else {
        const lastUpdated = doubanStatusesMetadata?.last_updated;
        const relative = getRelativeTimeDesc(lastUpdated);
        const isFailed = buildReportDoubanStatus?.status === 'failed';
        const isSkipped = buildReportDoubanStatus?.status === 'skipped';

        if (isFailed) {
            statusState = 'warning';
            statusText = relative
                ? `同步失败，正在使用 ${relative}的数据`
                : '同步失败，暂无可用数据';
        } else if (isSkipped) {
            statusState = 'muted';
            statusText = relative
                ? `本次同步跳过，使用 ${relative}的数据`
                : '本次同步跳过，暂无可用数据';
        } else if (lastUpdated) {
            syncDate = lastUpdated;
            statusText = `最近同步：${formatUpdateTimestamp(lastUpdated)}`;
        } else {
            statusText = '同步状态已就绪';
        }
    }

    if (syncDate) {
        const prefix = document.createElement('span');
        prefix.className = 'sync-prefix';
        prefix.textContent = '最近同步：';
        const time = document.createElement('time');
        time.dateTime = syncDate;
        time.textContent = formatUpdateTimestamp(syncDate);
        doubanAuthStatus.replaceChildren(prefix, time);
    } else {
        doubanAuthStatus.textContent = statusText;
    }
    doubanAuthStatus.dataset.state = statusState;

    if (mobileDoubanStatus) {
        mobileDoubanStatus.textContent = doubanAuthStatus.textContent;
    }
}

/**
 * 手动触发豆瓣状态文案更新。
 */
export function updateUI() {
    updateDoubanAuthUI();
}
