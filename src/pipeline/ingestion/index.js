/**
 * -----------------------------------------------------------------------------
 * Pipeline Layer: 订阅摄入流水线与安全网关 (Subscription Ingestion Pipeline)
 * -----------------------------------------------------------------------------
 * 职责：
 * 1. 并发调度多订阅 HTTP 拉取与直接 URI 识别
 * 2. 结合 Stale 缓存实施失败平滑容灾降级
 * 3. 提取订阅信息、识别机场标签、嗅探重置日
 * 4. 控制面净化审计与节点专属资产闭包提取 (applySubscriptionGuards)
 * 5. 树状输出解析统计日志
 *
 * 实现按职责拆分到同目录子模块；公共 API 统一从本入口导出，原 ingestion.js 路径保持兼容。
 * -----------------------------------------------------------------------------
 */

'use strict';

const { normalizeTimeZone } = require('../../io/parsers');
const { markTrustedSynthetic } = require('../../core/node-trust');
const { redactUrl } = require('../../io/ssrf');
const { resolveProxyUrl, checkPortReachable, detectTunInterface } = require('../../io/fetcher');
const { resolveResilienceContext } = require('../resilience');
const { normalizeCacheDurations } = require('../../io/cache');
const { DEFAULT_REQUEST_LIMITS } = require('../../io/limits');
const { ICONS, TERMS } = require('../../core/log-copy');
const { resolveNodeDnsPolicies } = require('../../core/security/node-dns-policy');
const { resolveSubType } = require('../direct-node');
const { isSubEnabled, fetchSubscriptionSource } = require('./source-fetch');
const { processSuccessfulSource, processFailedSource } = require('./source-processing');
const {
  sourceCountBaseline,
  collectSourceCountDeltas,
  deriveHealthStatuses,
  logSourceSummaries,
  injectGlobalDashboardNodes
} = require('./source-summary');
const { applySubscriptionGuards, logNodeDnsConflicts } = require('./security-gate');

function getDashboard(injected) {
  return injected || {};
}

/**
 * 处理所有订阅源，并完成前置解析与看板合成
 *
 * 阶段划分：前置自检（代理 / TUN）→ 并发拉取（fetchSubscriptionSource）→
 * 逐源处理（processSuccessfulSource / processFailedSource）→
 * 汇总日志与全局看板注入 → 健康度推导 → 解析器冲突决议。
 */
async function processSubscriptionSources({ subscriptions, userConfig = {}, options = {}, logger, dashboard, outputMode = 'config' }) {
  const rawDashboard = getDashboard(dashboard);
  // 统一解耦 Strategy 层看板逻辑：遵循洋葱模型，由上层 Pipeline 显式注入依赖，杜绝反向 require
  const dsh = {
    extractResetText: rawDashboard.extractResetText || (() => ''),
    filterRawInfoNodes: rawDashboard.filterRawInfoNodes || ((p) => p),
    generateInfoNodes: rawDashboard.generateInfoNodes || (() => ({ nodes: [], expireDays: -1 })),
    sortDashboardNodes: rawDashboard.sortDashboardNodes || (nodes => nodes),
    createFetchErrorNode: rawDashboard.createFetchErrorNode || ((tag, msg) => markTrustedSynthetic({ name: `${ICONS.FETCH_FAILED} [${tag}] ${TERMS.FETCH_FAILED}：${msg}`, type: 'direct', server: '1.0.0.1', port: 80, isSyntheticInfo: true })),
    aggregateSubscriptions: rawDashboard.aggregateSubscriptions,
    buildGlobalDashboardNodes: rawDashboard.buildGlobalDashboardNodes
  };

  const showFullUrl = userConfig.redactLevel === 'off';
  const debug = !!options.debug || userConfig.logLevel === 'debug';
  const enableDashboard = userConfig.enableDashboard !== false;
  const fetchRetry = typeof userConfig.fetchRetry === 'number' ? userConfig.fetchRetry : 2;
  const fetchTimeoutSec = typeof userConfig.fetchTimeout === 'number' ? userConfig.fetchTimeout : 15;
  const staleMaxAgeMs = (typeof userConfig.fetchStaleTtl === 'number' ? userConfig.fetchStaleTtl : 24) * 60 * 60 * 1000;
  // 原始订阅快照（L1）的新鲜期复用 cacheTtl：与 Profile 快照（L2，按 Host 隔离）共用同一时间口径，
  // 不额外引入配置字段。L1 只与订阅 URL 相关，因此预热写入的内容可被任意 Host 的首次请求复用。
  const { freshTtlMs: subFreshTtlMs } = normalizeCacheDurations(userConfig);
  // 到期前 N 小时判定已停用的小时数：默认 24（到期时刻前 24h 停用），显式 0 表示关闭提前截断
  const expireCutoffHours = (typeof userConfig.expireCutoffHours === 'number' && userConfig.expireCutoffHours >= 0)
    ? userConfig.expireCutoffHours
    : 24;
  // 看板日期时区：留空跟随系统，可填 IANA 名称（如 Asia/Shanghai）；非法值告警后回退本地时区
  let displayTimeZone = normalizeTimeZone(userConfig.timezone);
  if (displayTimeZone === null) {
    if (logger) logger.warn(`⚠️ timezone「${userConfig.timezone}」不是合法 IANA 时区，已回退为系统本地时区`);
    displayTimeZone = '';
  }
  // 弹性策略上下文（Resident 持久退避与缓存 vs Stateless 一次性零状态）
  const resilience = resolveResilienceContext(options);
  const securityLimits = (userConfig.security && typeof userConfig.security === 'object') ? userConfig.security : {};
  const maxSubscriptionBytes = typeof securityLimits.maxSubscriptionBytes === 'number'
    ? securityLimits.maxSubscriptionBytes
    : DEFAULT_REQUEST_LIMITS.maxSubscriptionBytes;

  /** 订阅携带的节点专属 DNS 资产闭包累积容器（显式值通道，最终由 strategy 层消费） */
  const dnsAssets = {
    hosts: {}, policies: {}, fakeIpFilters: [], proxyResolvers: [],
    resolverCandidates: [], resolverPolicies: {}, hasResolverCandidates: false
  };
  /** 本轮构建的累积容器：由各阶段函数显式写入，替代闭包共享 */
  const sink = {
    sourceSkeleton: { proxies: [] },
    dnsAssets,
    collectedSubInfos: [],
    /** 每个已评估订阅的可用性快照：ok | stale | failed | terminal | disabled */
    subStatuses: [],
    /** 逐源汇总行（供汇总树与健康度推导） */
    subSummaries: [],
    /** 单订阅节点数统计，用于资源配额校验 (perSubscriptionMaxNodes) */
    perSubCounts: {}
  };

  // 前置自检本地代理端口与 TUN 虚拟网卡状态
  const proxyPort = userConfig.fetchProxyPort;
  const proxyStrategy = userConfig.fetchProxyStrategy || 'direct';
  const tunInterface = detectTunInterface();

  if (tunInterface && logger && (options.debug || userConfig.logLevel === 'debug')) {
    logger.debug(`🌐 系统网络：检测到活跃的 TUN 虚拟网卡（${tunInterface}），流量将自动由内核接管`);
  }

  let isProxyAvailable = true;
  const enabledSubs = Array.isArray(subscriptions) ? subscriptions.filter(isSubEnabled) : [];
  const needsProxyCheck = Boolean(proxyPort && enabledSubs.some(s => {
    const isRemoteUrl = s.url && /^https?:\/\//i.test(s.url);
    if (!isRemoteUrl) return false;
    if (s.proxy === true) return true;
    if (s.proxy === false) return false;
    return proxyStrategy !== 'direct';
  }));

  if (needsProxyCheck) {
    const isReachable = await checkPortReachable(proxyPort);
    if (isReachable) {
      isProxyAvailable = true;
      if (logger) logger.debug(`🔌 拉取代理：127.0.0.1:${proxyPort}（已就绪 · 策略 ${proxyStrategy}）`);
    } else {
      isProxyAvailable = false;
      if (tunInterface) {
        if (logger) logger.warn(`🌐 本地代理端口 127.0.0.1:${proxyPort} 未监听，已切换为系统 TUN 虚拟网卡（${tunInterface}）接管`);
      } else {
        if (logger) logger.warn(`⚠️ 本地拉取代理 127.0.0.1:${proxyPort} 连通失败（服务未启动或端口填写有误），已降级为直连`);
      }
    }
  }

  // 各阶段共享的设置通道：per-build 不可变，累积状态一律走 sink
  const ctx = {
    options, userConfig, logger, dsh,
    showFullUrl, debug, enableDashboard, outputMode,
    resilience, staleMaxAgeMs, subFreshTtlMs, expireCutoffHours, displayTimeZone,
    maxSubscriptionBytes,
    effectiveProxyUrl: isProxyAvailable ? resolveProxyUrl(userConfig) : '',
    effectiveStrategy: isProxyAvailable ? userConfig.fetchProxyStrategy : 'direct',
    fetchRetry, fetchTimeoutSec, isProxyAvailable
  };

  // 1. 多订阅并发拉取分支
  if (subscriptions && Array.isArray(subscriptions) && subscriptions.length > 0) {
    const fetchedResults = await Promise.all(subscriptions.map(sub => fetchSubscriptionSource(sub, ctx)));

    for (const entry of fetchedResults) {
      const { sub, rawResult, error, disabled, skipped } = entry;
      if (disabled) {
        const tag = sub.tag || (sub.url ? redactUrl(sub.url, showFullUrl) : (sub.name || '自建'));
        sink.subSummaries.push({ disabled: true, tag, type: resolveSubType(sub) });
        sink.subStatuses.push({ tag, status: 'disabled', nodeCount: 0 });
        continue;
      }
      if (skipped) continue;
      if (!rawResult && !error) continue;
      try {
        if (error) throw error;
        processSuccessfulSource(entry, sink, ctx);
      } catch (e) {
        processFailedSource({ ...entry, error: e }, sink, ctx);
      }
    }

    // 变化感知：与上一轮基线比较各源节点数（仅用于日志展开），随后输出汇总树
    const sourceDeltas = collectSourceCountDeltas(sink.subSummaries);
    if (sink.subSummaries.length > 0 && logger) {
      logSourceSummaries(sink.subSummaries, sourceDeltas, logger);
    }

    // 全局总额看板注入（多订阅且启用看板时）
    injectGlobalDashboardNodes(sink, ctx);
  } else {
    // 零订阅与「有订阅但解析出 0 节点」等价：按空节点集继续走完策略层，
    // 由拓扑装配收敛为无节点分流配置，而不是在中途中断流水线。
    if (logger) logger.debug('未配置订阅：按空节点集继续执行（无节点分流模式）');
  }

  const { usableSubCount, hasFailedSub, hasTerminalFailure } = deriveHealthStatuses(sink.subStatuses);

  // 2 列网格对齐：看板节点按「到期 + 流量」成对排列，状态类节点统一置底
  sink.sourceSkeleton.proxies = dsh.sortDashboardNodes(sink.sourceSkeleton.proxies);

  // 3. 节点域名解析器归属决议：先收集全部订阅候选，再做一次全局冲突决议，
  //    最后才生成映射。冲突域名整体退出映射（不 union、不按顺序择一），
  //    由 DNS 装配层回退默认解析链；nodes/report 产物不含 dns 段，无需输出冲突告警。
  if (dnsAssets.resolverCandidates.length > 0) {
    const { policies, conflicts } = resolveNodeDnsPolicies(
      dnsAssets.resolverCandidates,
      { fold: userConfig.dnsNodePolicyFold !== false }
    );
    dnsAssets.resolverPolicies = policies;
    dnsAssets.hasResolverCandidates = true;
    if (outputMode === 'config') logNodeDnsConflicts(conflicts, logger);
  }

  return {
    sourceSkeleton: sink.sourceSkeleton,
    dnsAssets,
    collectedSubInfos: sink.collectedSubInfos,
    hasFailedSub,
    hasTerminalFailure,
    perSubCounts: sink.perSubCounts,
    subStatuses: sink.subStatuses,
    usableSubCount
  };
}

module.exports = {
  isSubEnabled,
  processSubscriptionSources,
  applySubscriptionGuards,
  sourceCountBaseline
};
