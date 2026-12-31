/**
 * -----------------------------------------------------------------------------
 * Pipeline Layer: 订阅源汇总日志与健康度推导
 * -----------------------------------------------------------------------------
 * 职责：来源描述映射、节点数基线变化感知、整体健康度推导、汇总树输出、
 * 多订阅全局总额看板注入。
 */

'use strict';

const { ICONS, TERMS, buildSubscriptionStateLine } = require('../../core/log-copy');

/**
 * 上一轮各订阅源的节点数基线，仅用于「变化感知」日志（INFO 展开数量变化的源）。
 * 不参与任何业务判定；每轮构建结束整体替换，禁用 / 已删除的源自然淘汰。
 * @type {Map<string, number>}
 */
const sourceCountBaseline = new Map();

/**
 * 本次数据来源的唯一映射：图标 + 文案。
 * 必须把「L1 订阅快照」「订阅级容灾缓存」「L2 组装产物缓存」区分开，禁止统一说成「缓存」。
 * 注：L2（SWR 陈旧缓存）不进入解析阶段，由 engine 单独记录，不在此处出现。
 */
const ORIGIN_META = {
  fetch: { icon: ICONS.FETCH, label: TERMS.FETCH },
  snapshot: { icon: ICONS.SNAPSHOT, label: TERMS.SNAPSHOT },
  'fallback-stale': { icon: ICONS.FALLBACK_STALE, label: TERMS.FALLBACK_STALE },
  'backoff-reuse': { icon: ICONS.BACKOFF, label: TERMS.BACKOFF_REUSE },
  'backoff-skip': { icon: ICONS.BACKOFF, label: `${TERMS.BACKOFF_SKIP} · 无可用缓存` },
  file: { icon: '📄', label: '本地文件' },
  uri: { icon: '📌', label: 'URI 节点' },
  direct: { icon: '📌', label: '直连节点' },
  terminal: { icon: ICONS.TERMINAL, label: TERMS.TERMINAL },
  'fetch-failed': { icon: ICONS.FETCH_FAILED, label: TERMS.FETCH_ERROR }
};

function describeOrigin(origin) {
  return ORIGIN_META[origin] || { icon: '❓', label: '未知来源' };
}

/** 汇总树里识别单个来源的内部键（仅用于日志展开与基线比较） */
const sourceKeyOf = s => `${s.type || 'url'}:${s.tag}`;

/**
 * 与上一轮基线比较各源节点数并整体替换基线。
 * 返回的变化表仅用于日志展开「数量变化的源」，不参与任何业务判定；
 * 禁用 / 已删除的源自然淘汰。
 */
function collectSourceCountDeltas(subSummaries) {
  const sourceDeltas = new Map();
  subSummaries.forEach(s => {
    if (s.disabled || s.failed) return;
    const prev = sourceCountBaseline.get(sourceKeyOf(s));
    const current = Number(s.total) || 0;
    if (typeof prev === 'number' && prev !== current) sourceDeltas.set(sourceKeyOf(s), current - prev);
  });
  sourceCountBaseline.clear();
  subSummaries.forEach(s => {
    if (!s.disabled) sourceCountBaseline.set(sourceKeyOf(s), Number(s.total) || 0);
  });
  return sourceDeltas;
}

/**
 * 根据逐订阅状态推导整体健康度：
 * - hasFailedSub: 任一订阅非 ok（stale 也算降级失败，但仍有可用内容）
 * - hasTerminalFailure: 可用订阅为 0，且所有已评估订阅均为终态失效
 * - usableSubCount: 产出可用内容的订阅数（ok + stale）；为 0 时上层不得写入 Profile 缓存
 */
function deriveHealthStatuses(subStatuses) {
  const usableSubCount = subStatuses.filter(s => s.status === 'ok' || s.status === 'stale').length;
  const evaluatedStatuses = subStatuses.filter(s => s.status !== 'disabled');
  const terminalCount = evaluatedStatuses.filter(s => s.status === 'terminal').length;
  return {
    usableSubCount,
    hasFailedSub: subStatuses.some(s => s.status === 'stale' || s.status === 'failed' || s.status === 'terminal'),
    hasTerminalFailure: usableSubCount === 0 && terminalCount > 0 && terminalCount === evaluatedStatuses.length
  };
}

/**
 * 来源汇总输出策略：
 * - INFO：一行分类摘要 + 仅逐条展开「异常源」（失败 / 降级复用），健康源不再逐行刷屏，
 *   但异常原因与终态标签仍完整保留，排查信息不降级；
 * - DEBUG：完整逐源树（含各源节点数、过滤 / 合成 / 剥离明细）；
 * - 全部命中 L1 新鲜快照时不回源：INFO 保持安静，debug 仍输出明细。
 */
function logSourceSummaries(subSummaries, sourceDeltas, logger) {
  const renderBranch = (s, isLast) => {
    const branch = isLast ? '└──' : '├──';
    if (s.disabled) {
      return `${branch} ${ICONS.DISABLED}${s.tag ? ` [${s.tag}]` : ''}：订阅${TERMS.DISABLED}（跳过回源）`;
    }
    if (s.failed) {
      const expiryLabel = { expired: '已失效', 'stale-expired': '已失效', cutoff: '已停用', 'stale-cutoff': '已停用' }[s.terminalKind];
      return `${branch} ${buildSubscriptionStateLine({ ...s, expiryLabel })}`;
    }
    const origin = describeOrigin(s.origin);
    const details = [`来源：${origin.label}`];
    if (s.filtered > 0) details.push(`过滤 ${s.filtered} 说明节点`);
    if (s.synth > 0) details.push(`合成 ${s.synth} 看板`);
    if (s.stripped > 0) details.push(`🛡️ 剥离 ${s.stripped} 越权`);
    const delta = sourceDeltas.get(sourceKeyOf(s));
    if (typeof delta === 'number') details.push(`较上次 ${delta > 0 ? '+' : ''}${delta}`);
    const detailStr = `（${details.join(' · ')}）`;
    const singleNode = s.type === 'uri' || s.origin === 'direct';
    const namePart = singleNode ? `${s.nameHint}${s.tag ? ` [${s.tag}]` : ''}` : `[${s.tag}]`;
    return `${branch} ${origin.icon} ${namePart}：${s.total} 个节点${detailStr}`;
  };
  const renderBranches = list => list.map((s, idx) => renderBranch(s, idx === list.length - 1));

  const totalNodes = subSummaries.reduce((sum, s) => sum + (s.disabled ? 0 : (Number(s.total) || 0)), 0);
  const allSnapshotReuse = subSummaries.length > 0 && subSummaries.every(s => s.cached);

  if (allSnapshotReuse) {
    if (typeof logger.debug === 'function') {
      logger.debug([
        `📡 全部订阅源${TERMS.SNAPSHOT}，未发起${TERMS.FETCH}（${subSummaries.length} 个源）：`,
        ...subSummaries.map((s, idx) =>
          `${idx === subSummaries.length - 1 ? '└──' : '├──'} ${ICONS.SNAPSHOT} [${s.tag}]：${s.total} 个节点（来源：${TERMS.SNAPSHOT}）`)
      ].join('\n'));
    }
    return;
  }

  const counts = { fetch: 0, snapshot: 0, stale: 0, single: 0, file: 0, failed: 0, disabled: 0 };
  subSummaries.forEach(s => {
    if (s.disabled) counts.disabled++;
    else if (s.failed) counts.failed++;
    else if (s.stale) counts.stale++;
    else if (s.type === 'uri' || s.origin === 'direct') counts.single++;
    else if (s.origin === 'file') counts.file++;
    else if (s.cached) counts.snapshot++;
    else counts.fetch++;
  });
  const summaryParts = [
    ['fetch', '回源'], ['snapshot', '复用快照'], ['stale', '降级复用'],
    ['single', '单节点'], ['file', '本地文件'], ['failed', '失败'], ['disabled', '已禁用']
  ].filter(([key]) => counts[key] > 0).map(([key, label]) => `${label} ${counts[key]}`);
  // 异常源（失败 / 降级复用）与节点数变化源逐条展开；禁用源是用户意图，其余明细留在 debug
  const expanded = subSummaries.filter(s => !s.disabled && (s.failed || s.stale || sourceDeltas.has(sourceKeyOf(s))));
  logger.info([
    `📡 订阅源解析完成（${subSummaries.length} 个源 · 共 ${totalNodes} 个节点）：${summaryParts.join(' · ')}`,
    ...renderBranches(expanded)
  ].join('\n'));
  if (typeof logger.debug === 'function') {
    logger.debug([`📡 订阅源明细（${subSummaries.length} 个源）：`, ...renderBranches(subSummaries)].join('\n'));
  }
}

/**
 * 多订阅（>=2 个有流量的有效源）且启用看板时，在最顶部注入一组「全局总额」配对节点（流量 + 到期）。
 */
function injectGlobalDashboardNodes(sink, ctx) {
  const { userConfig, logger, dsh, enableDashboard, expireCutoffHours, displayTimeZone } = ctx;
  const activeSubsWithTraffic = sink.collectedSubInfos.filter(s => !s.expired && s.total > 0);
  if (!enableDashboard || activeSubsWithTraffic.length <= 1) return;
  // 此处仅取聚合数值用于注入全局看板；「过期订阅跳过流量聚合」告警统一由最终配置组装输出一次
  const agg = typeof dsh.aggregateSubscriptions === 'function'
    ? dsh.aggregateSubscriptions(sink.collectedSubInfos, { expireAggregation: userConfig.expireAggregation, logger, warnExpiredSubs: false })
    : null;
  if (agg && agg.globalTotal > 0 && typeof dsh.buildGlobalDashboardNodes === 'function') {
    const topNodes = dsh.buildGlobalDashboardNodes({
      globalUpload: agg.globalUpload,
      globalDownload: agg.globalDownload,
      globalTotal: agg.globalTotal,
      globalExpire: agg.globalExpire,
      expireAggregation: userConfig.expireAggregation,
      cutoffHours: expireCutoffHours,
      timeZone: displayTimeZone
    });
    if (topNodes && topNodes.length > 0) {
      topNodes.forEach(n => logger.debug(`📊 [全局看板] 「${n.name}」`));
      sink.sourceSkeleton.proxies.unshift(...topNodes);
    }
  }
}

module.exports = {
  sourceCountBaseline,
  collectSourceCountDeltas,
  deriveHealthStatuses,
  logSourceSummaries,
  injectGlobalDashboardNodes
};
