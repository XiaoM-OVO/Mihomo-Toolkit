/**
 * -----------------------------------------------------------------------------
 * Pipeline Layer: 单订阅源成功 / 失败路径处理
 * -----------------------------------------------------------------------------
 * 职责：解析节点、覆写与信任元数据、合成看板、提取 DNS 资产闭包并登记状态；
 * 失败路径区分终态失效 / 退避跳过 / 真实拉取失败并保留汇总信息。
 */

'use strict';

const { markTrustedProxyMetadata, sanitizeExternalProxies } = require('../../core/node-trust');
const { parseContent } = require('../../io/parsers');
const { redactUrl } = require('../../io/ssrf');
const { ICONS, TERMS } = require('../../core/log-copy');
const {
  isDirectNodeSub,
  resolveDialerProxy,
  resolveShouldKeepName,
  resolveSubType
} = require('../direct-node');
const { applySubscriptionGuards, mergeDnsAssets } = require('./security-gate');
const {
  EXPIRY_TERMINAL_KINDS,
  deriveTagFallback,
  inferNodePrefixTag,
  recordSubInfo,
  buildTerminalNodes
} = require('./source-fetch');

/**
 * 单订阅源成功路径：解析节点、注入订阅级覆写、打信任元数据、合成看板、
 * 提取 DNS 资产闭包并登记状态 / 汇总行。任何异常向上抛出，
 * 由调用方转入失败路径处理（与拆解前同处一个 try/catch 的行为一致）。
 */
function processSuccessfulSource({ sub, rawResult }, sink, ctx) {
  const { userConfig, logger, dsh, enableDashboard, outputMode,
    expireCutoffHours, displayTimeZone, staleMaxAgeMs } = ctx;
  const isDirect = isDirectNodeSub(sub) || Boolean(sub?.uri);
  const subType = resolveSubType(sub);
  recordSubInfo(sink.collectedSubInfos, expireCutoffHours, rawResult.subInfo, sub.tag);
  let subConfig = { proxies: [] };
  let subProxies = [];
  if (rawResult.directProxies) {
    subProxies = sanitizeExternalProxies(rawResult.directProxies);
    subConfig = { proxies: subProxies };
  } else {
    subConfig = parseContent(rawResult.content);
    subProxies = sanitizeExternalProxies(subConfig.proxies || []);
  }

  if (sub.name && subProxies.length === 1) {
    subProxies[0].name = sub.name;
  }

  // 覆盖/指定单节点类型 (如配置了 type: 'http')
  if (sub.type && subProxies.length === 1) {
    subProxies[0].type = String(sub.type).toLowerCase();
  }

  // 注入链式代理 (dialerProxy / dialer-proxy)
  const dialerProxyTarget = resolveDialerProxy(sub);
  if (dialerProxyTarget) {
    subProxies.forEach(p => {
      p['dialer-proxy'] = dialerProxyTarget;
    });
  }

  if (isDirect) {
    const nameHint = subProxies[0] ? subProxies[0].name : '未知';
    logger.debug(`📌 摄入单节点：${nameHint}${sub.tag ? ` [${sub.tag}]` : ''}`);
  }

  // 记录内部属性到元数据存储（不污染 proxy 节点对象）
  const shouldKeepName = resolveShouldKeepName(sub);
  const effectiveGroupTags = (Array.isArray(sub.groups) && sub.groups.length > 0) ? [...sub.groups] : [];

  let effectiveTag = sub.tag;
  if (!effectiveTag) {
    effectiveTag = inferNodePrefixTag(subProxies) || deriveTagFallback(sub);
  }
  const effectiveIndexPrefix = sub.indexPrefix;

  const resetText = dsh.extractResetText(sub, subProxies);
  const rawCount = subProxies.length;
  if (userConfig.removeInfoNodes !== false) {
    subProxies = dsh.filterRawInfoNodes(subProxies, logger);
  }
  const filteredCount = rawCount - subProxies.length;

  // Record only metadata assigned by this trusted subscription processor into WeakMap.
  // Node objects remain 100% pure Mihomo schema without property pollution.
  subProxies.forEach(p => markTrustedProxyMetadata(p, {
    subTag: sub.tag || effectiveTag,
    indexPrefix: effectiveIndexPrefix || '',
    keepName: shouldKeepName,
    groupTags: effectiveGroupTags,
    rawName: p.name || ''
  }));

  const { nodes: synthNodes } = enableDashboard
    ? dsh.generateInfoNodes(rawResult.subInfo, effectiveTag, {
        isStale: !!rawResult.stale,
        cutoffHours: expireCutoffHours,
        timeZone: displayTimeZone,
        resetText
      })
    : { nodes: [] };

  if (synthNodes.length > 0) {
    synthNodes.forEach(n => logger.debug(`📊 [合成看板] 「${n.name}」`));
    subProxies.unshift(...synthNodes);
  }

  // 统一安全网关：控制面净化审计 + 节点专属资产闭包提取（详见 applySubscriptionGuards）
  const { strippedCount, assets } = applySubscriptionGuards(subConfig, {
    proxies: subProxies,
    subUrl: sub.url,
    identityUrl: sub.url || sub.uri || '',
    tag: sub.tag || effectiveTag,
    assetClosureMode: userConfig.assetClosure,
    assetDomainAllowlist: userConfig.assetDomainAllowlist,
    protectedDomains: userConfig.protectedDomains,
    outputMode,
    logger
  });
  mergeDnsAssets(sink.dnsAssets, assets);

  sink.sourceSkeleton.proxies = sink.sourceSkeleton.proxies.concat(subProxies);

  const nodeCount = subProxies.length;
  sink.perSubCounts[isDirect ? `direct:${sub.tag || effectiveTag}` : String(sub.url)] = nodeCount;
  // 单一时钟：输入的有效期 = 最后一次成功拉取时刻 + fetchStaleTtl
  // 对 sticky 的 stale 数据，lastSuccessAt 保持为真实成功时刻，不随复用而刷新
  const lastSuccessAt = Number.isFinite(rawResult.lastSuccessAt) ? rawResult.lastSuccessAt : Date.now();
  sink.subStatuses.push({
    tag: sub.tag || effectiveTag,
    status: rawResult.stale ? 'stale' : 'ok',
    nodeCount,
    lastSuccessAt,
    validUntil: lastSuccessAt + staleMaxAgeMs
  });
  sink.subSummaries.push({
    type: subType,
    nameHint: isDirect ? (subProxies[0] ? subProxies[0].name : '未知') : '',
    tag: sub.tag || effectiveTag,
    total: nodeCount,
    filtered: filteredCount,
    synth: synthNodes.length,
    stripped: strippedCount,
    // 本次数据的真实来源（回源 / 复用快照 / 缓存兜底 / 退避跳过 / 本地文件 / URI / 直连节点）
    origin: rawResult.origin || (rawResult.stale ? 'fallback-stale' : rawResult.cached ? 'snapshot' : 'fetch'),
    // 命中 L1 原始快照表示本次未回源，汇总树需如实标注，避免被误读为重新回源
    cached: !!rawResult.cached,
    // 使用缓存兜底说明本轮数据来自上次成功快照，与正常回源区分开
    stale: !!rawResult.stale
  });
}

/**
 * 单订阅源失败路径：区分终态失效 / 退避跳过 / 真实拉取失败三类语义并分别呈现，
 * 渲染看板占位节点并登记状态 / 汇总行。e 可能是拉取错误，
 * 也可能是成功路径中途抛出的解析错误（行为与拆解前的同一 try/catch 一致）。
 */
function processFailedSource({ sub, error: e, terminal, terminalKind, terminalReason, terminalSubInfo }, sink, ctx) {
  const { logger, dsh, showFullUrl, enableDashboard, expireCutoffHours, displayTimeZone, resilience } = ctx;
  const isDirect = isDirectNodeSub(sub) || Boolean(sub?.uri);
  const subType = resolveSubType(sub);
  const subId = isDirect ? (sub.name || sub.tag || 'direct-node') : redactUrl(sub.url, showFullUrl);
  const expiryTerminal = EXPIRY_TERMINAL_KINDS.includes(terminalKind);
  // BackoffSkipped 是主动跳过请求，不是 FetchFailed；两者日志必须区分。
  // 终态失效的长冷却与瞬时失败的短退避是两套策略，措辞必须分开。
  const isBackoffSkip = e?.isBackoff === true;
  const terminalSkip = isBackoffSkip && terminal;
  const backoffState = sub.url && /^https?:\/\//i.test(sub.url) ? resilience.getBackoffState(sub.url) : null;
  const retryInSec = backoffState ? Math.max(1, Math.ceil((backoffState.nextRetryAt - Date.now()) / 1000)) : 0;
  const backoffFailures = backoffState ? backoffState.failures : 0;
  const backoffArgs = {
    failures: backoffFailures,
    delayMs: backoffState?.delayMs,
    remainingMs: backoffState ? backoffState.nextRetryAt - Date.now() : 0
  };
  const backoffDetail = resilience.formatBackoffDetail(backoffArgs);
  const cooldownDetail = resilience.formatBackoffDetail({ ...backoffArgs, delayLabel: TERMS.LONG_COOLDOWN });
  // 逐源明细仅在 debug 输出；info 级由下方「订阅源解析完成」汇总树保留每源一行
  logger.debug(expiryTerminal
    ? `${ICONS.TERMINAL} [${subId}] ${terminalReason}`
    : terminalSkip
      ? `${ICONS.TERMINAL} [${subId}] ${TERMS.TERMINAL} · ${TERMS.LONG_COOLDOWN}（${cooldownDetail}）`
      : isBackoffSkip
        ? `${ICONS.BACKOFF} [${subId}] ${TERMS.BACKOFF_SKIP}（${backoffDetail}）`
        : `${ICONS.FETCH_FAILED} [${subId}] ${TERMS.FETCH_FAILED}：${terminalReason || e.message}`);

  const effectiveTag = sub.tag || deriveTagFallback(sub);

  if (enableDashboard) {
    // 到期/提前停用（含旧缓存命中）渲染为 🛑 套餐看板，而非误导性的「拉取失败」❌
    sink.sourceSkeleton.proxies.push(...buildTerminalNodes({
      terminalKind,
      terminalReason,
      subInfo: terminalSubInfo,
      tag: effectiveTag,
      errorMessage: e.message,
      cutoffHours: expireCutoffHours,
      timeZone: displayTimeZone
    }, dsh));
  }

  let shortMsg = terminalReason || e.message || TERMS.FETCH_FAILED;
  if (/fetch failed/i.test(shortMsg)) shortMsg = '网络连接失败';
  else if (/timeout/i.test(shortMsg)) shortMsg = '拉取超时';
  else if (/HTTP Error: (\d+)/i.test(shortMsg)) shortMsg = `HTTP ${shortMsg.match(/HTTP Error: (\d+)/i)[1]}`;
  else if (/no nodes/i.test(shortMsg)) shortMsg = '未解析到有效节点';
  else if (/expired/i.test(shortMsg)) shortMsg = '订阅已失效';
  else if (/quota exhausted/i.test(shortMsg)) shortMsg = '流量已耗尽';
  else if (/SSRF 预检失败/i.test(shortMsg)) shortMsg = /解析失败|DNS/i.test(shortMsg) ? 'DNS 解析失败' : 'SSRF 策略拦截';
  else if (/failure backoff/i.test(shortMsg)) shortMsg = '冷却期内不发起回源';

  if (e?.subInfo) {
    recordSubInfo(sink.collectedSubInfos, expireCutoffHours, e.subInfo, sub.tag);
  }

  sink.subStatuses.push({
    tag: effectiveTag,
    status: terminal ? 'terminal' : 'failed',
    nodeCount: 0
  });

  sink.subSummaries.push({
    type: subType,
    nameHint: '',
    tag: effectiveTag,
    total: 0,
    failed: true,
    // 主动跳过请求（BackoffSkipped）与真实请求失败（FetchFailed）在日志上分开呈现；
    // 两者在业务健康度上仍统一计入 failed，不改变 subStatuses 语义。
    skipped: isBackoffSkip && !terminal,
    origin: terminal ? 'terminal' : (isBackoffSkip ? 'backoff-skip' : 'fetch-failed'),
    terminalKind,
    // 终态失效（含 401 / 流量耗尽）在汇总树中必须标注终态，不能与瞬时失败混写
    terminal: terminal === true,
    failReason: shortMsg,
    retryInSec,
    backoffFailures,
    backoffTotalSec: backoffState && Number.isFinite(backoffState.delayMs) ? Math.round(backoffState.delayMs / 1000) : 0
  });
}

module.exports = {
  processSuccessfulSource,
  processFailedSource
};
