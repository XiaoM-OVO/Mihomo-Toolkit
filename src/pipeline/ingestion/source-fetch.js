/**
 * -----------------------------------------------------------------------------
 * Pipeline Layer: 单订阅源拉取与容灾
 * -----------------------------------------------------------------------------
 * 职责：识别直连节点 / URI / 本地文件 / 远端订阅，套用 L1 原始快照与失败退避容灾；
 * 提取订阅信息与失败占位看板节点。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { redactUrl } = require('../../io/ssrf');
const { fetchNodes } = require('../../io/fetcher');
const { parseSubscriptionInfo, isExpiredNow } = require('../../io/parsers');
const { ICONS, TERMS } = require('../../core/log-copy');
const { isDirectNodeSub, buildDirectProxy } = require('../direct-node');
const { validateFetchedSubscription } = require('./validation');

function isSubEnabled(s) {
  if (!s || typeof s !== 'object') return false;
  return s.enabled !== false;
}

/** 归属「到期/停用类」的终态种类：看板渲染 🛑，其余终态仍属拉取失败 */
const EXPIRY_TERMINAL_KINDS = ['expired', 'cutoff', 'stale-expired', 'stale-cutoff'];

/** 订阅 tag 缺失时的兜底推导：URL hostname → 「订阅」（成功 / 失败两条路径共用） */
function deriveTagFallback(sub) {
  if (sub.url && sub.url.startsWith('http')) {
    try { return new URL(sub.url).hostname; } catch {}
  }
  return '订阅';
}

/** 无显式 tag 时按节点名 [前缀] 投票取多数派（仅成功路径使用，失败路径无从扫描节点） */
function inferNodePrefixTag(subProxies) {
  const reg = /^\[([^\]]{1,12})\]/i;
  const tagCounts = {};
  for (const p of subProxies) {
    if (p.name) {
      const m = p.name.match(reg);
      if (m) {
        const tag = m[1].trim();
        tagCounts[tag] = (tagCounts[tag] || 0) + 1;
      }
    }
  }
  let bestTag = '';
  let maxCount = 0;
  for (const [t, c] of Object.entries(tagCounts)) {
    if (c > maxCount) { maxCount = c; bestTag = t; }
  }
  return bestTag;
}

/** 记录单订阅流量 / 到期信息，供全局总额看板聚合 */
function recordSubInfo(collectedSubInfos, expireCutoffHours, subInfo, subTag) {
  if (!subInfo) return;
  const { upload, download, total, expire } = parseSubscriptionInfo(subInfo);
  collectedSubInfos.push({
    tag: subTag,
    upload,
    download,
    total,
    expire,
    expired: isExpiredNow(expire, expireCutoffHours)
  });
}

/**
 * 渲染终态看板节点：到期 / 提前停用（含旧缓存命中）统一转为 🛑 套餐看板，
 * 其余终态（401 / 流量耗尽 / 无法判定）渲染 ❌ 拉取失败占位。
 * 订阅失败与成功收尾共用，避免各写一套分支。
 */
function buildTerminalNodes({ terminalKind = '', terminalReason = '', subInfo = null, tag = '', errorTag = tag, errorMessage = '', cutoffHours = 0, timeZone = '' }, dsh) {
  if (subInfo && EXPIRY_TERMINAL_KINDS.includes(terminalKind)) {
    const { nodes } = dsh.generateInfoNodes(subInfo, tag, { cutoffHours, timeZone });
    if (nodes.length > 0) return nodes;
  }
  return [dsh.createFetchErrorNode(errorTag, terminalReason || errorMessage)];
}

/**
 * 单订阅源拉取阶段：识别直连节点 / URI / 本地文件 / 远端订阅四种来源，
 * 套用 L1 原始快照与失败退避容灾。只负责「拿到原始内容或抛出失败」，
 * 不做解析、看板合成与状态登记；全部设置经 ctx 注入。
 */
async function fetchSubscriptionSource(sub, ctx) {
  const { options, logger, showFullUrl, debug, resilience, staleMaxAgeMs,
    subFreshTtlMs, expireCutoffHours, displayTimeZone, maxSubscriptionBytes,
    effectiveProxyUrl, effectiveStrategy, fetchRetry, fetchTimeoutSec, isProxyAvailable } = ctx;
  if (!isSubEnabled(sub)) {
    return { sub, rawResult: null, error: null, disabled: true, terminal: false };
  }
  const isDirectNode = isDirectNodeSub(sub);
  if (!sub.url && !sub.uri && !isDirectNode) return { sub, rawResult: null, error: null, skipped: true, terminal: false };
  let isTerminal = false;
  let terminalKind = '';
  let terminalReason = '';
  let terminalSubInfo = null;
  try {
    let rawResult;
    if (isDirectNode) {
      rawResult = { directProxies: [buildDirectProxy(sub)], subInfo: null, origin: 'direct' };
    } else if (sub.uri) {
      rawResult = { content: sub.uri, subInfo: null, origin: 'uri' };
    } else {
      const subKey = sub.url;
      const initialStale = resilience.getStaleSnapshot(subKey);
      const localSubPath = path.resolve(process.cwd(), sub.url);
      if (!/^https?:\/\//i.test(sub.url) && fs.existsSync(localSubPath) && fs.statSync(localSubPath).isFile()) {
        logger.debug(`📄 读取本地订阅文件：${sub.url}`);
        rawResult = { content: fs.readFileSync(localSubPath, 'utf-8'), subInfo: null, origin: 'file' };
      } else if (resilience.isInBackoff(subKey, options)) {
        // 退避期内不再发起网络请求：有可用旧缓存直接复用，否则快速失败
        const backoff = resilience.resolveBackoffStale(subKey, initialStale, staleMaxAgeMs, expireCutoffHours, displayTimeZone);
        if (backoff && backoff.usable) {
          logger.warn(`${ICONS.BACKOFF} ${sub.tag ? `[${sub.tag}] ` : ''}${TERMS.BACKOFF_SKIP}（${TERMS.FALLBACK_STALE}）：${redactUrl(sub.url, showFullUrl)}`);
          rawResult = { content: backoff.stale.content, subInfo: backoff.stale.subInfo, stale: true, lastSuccessAt: backoff.stale.timestamp, origin: 'backoff-reuse' };
        } else {
          if (backoff && (backoff.expired || backoff.state.terminal)) {
            isTerminal = true;
            if (backoff.staleExpiry) {
              terminalKind = backoff.staleExpiry.kind;
              terminalReason = backoff.staleExpiry.reason;
              terminalSubInfo = backoff.stale ? backoff.stale.subInfo : null;
            }
          }
          const nextRetryAt = backoff ? backoff.state.nextRetryAt : Date.now() + 30000;
          const retryInSec = Math.max(1, Math.ceil((nextRetryAt - Date.now()) / 1000));
          const skipErr = new Error(`Subscription fetch skipped (failure backoff, retry in ${retryInSec}s)`);
          skipErr.isBackoff = true;
          skipErr.retryable = false;
          throw skipErr;
        }
      } else {
        // L1 原始订阅快照命中：新鲜期内直接复用，跳过网络请求。
        // 该层与订阅 URL 绑定、不含 subDomain，因此预热（fetchOnly）写入的内容
        // 可被任意 Host 的首次请求直接复用，无需再向订阅上游回源。
        // 强制刷新（?refresh=1 / 预热 / 定时轮询 / SWR revalidate）一律绕过 L1，
        // 保证「主动与后台更新」总是真实回源，只有用户请求的缓存 Miss 才复用快照。
        const freshSnapshot = (!options.noCache && !options.forceRefresh)
          ? resilience.getFreshSnapshot(subKey, subFreshTtlMs)
          : null;
        if (freshSnapshot) {
          logger.debug(`${ICONS.SNAPSHOT} ${TERMS.SNAPSHOT}：${redactUrl(sub.url, showFullUrl)}`);
          rawResult = { content: freshSnapshot.content, subInfo: freshSnapshot.subInfo, cached: true, lastSuccessAt: freshSnapshot.timestamp, origin: 'snapshot' };
        } else {
          try {
            rawResult = await fetchNodes(sub.url, {
              showFullUrl, debug, logger,
              tag: sub.tag || '',
              proxyUrl: effectiveProxyUrl,
              strategy: effectiveStrategy,
              perSubProxy: isProxyAvailable ? sub.proxy : false,
              retry: typeof sub.retry === 'number' ? sub.retry : fetchRetry,
              timeoutMs: fetchTimeoutSec * 1000,
              maxBytes: maxSubscriptionBytes
            });

            // 校验成功响应（到期 / 流量耗尽 / 空节点 / 纯占位节点 → 抛错）
            validateFetchedSubscription(rawResult, expireCutoffHours);
            rawResult.origin = 'fetch';
            resilience.clearFailure(subKey);
          } catch (e) {
            const decision = resilience.evaluateStaleFallback(e, { subKey, initialStale, staleMaxAgeMs, cutoffHours: expireCutoffHours, timeZone: displayTimeZone });

            // 只要确认终态失效，无论旧缓存是否存在均必须上报终态信号
            if (decision.isTerminal) {
              isTerminal = true;
              terminalKind = decision.terminalKind;
              terminalReason = decision.terminalReason;
              // 旧缓存命中终态时错误对象无 subInfo，须从决策快照取，用于渲染 🛑 看板
              terminalSubInfo = e?.subInfo || decision.stale?.subInfo || null;
            }
            // 失败退避：记录失败次数与终态语义，供后续构建在退避期内快速跳过网络
            resilience.recordFailure(subKey, e, isTerminal);

            if (decision.allowFallback) {
              logger.warn(`${ICONS.FALLBACK_STALE} ${sub.tag ? `[${sub.tag}] ` : ''}${TERMS.FETCH_ERROR}，已启用${TERMS.FALLBACK_STALE}：${e.message}`);
              rawResult = { content: decision.stale.content, subInfo: decision.stale.subInfo, stale: true, lastSuccessAt: decision.stale.timestamp, origin: 'fallback-stale' };
            } else {
              resilience.logFallbackReject(logger, sub.url, decision.fallbackRejectReason, {
                showFullUrl, debug
              });
              throw e;
            }
          }
          // 仅真实拉取成功才刷新 L1 时间戳；命中快照（cached）不得回写，否则新鲜期会被无限续期
          if (rawResult && !rawResult.stale && !rawResult.cached) {
            resilience.saveSnapshot(subKey, rawResult.content, rawResult.subInfo, staleMaxAgeMs);
          }
        }
      }
    }
    return { sub, rawResult, error: null, terminal: isTerminal, terminalKind, terminalReason, terminalSubInfo };
  } catch (e) {
    return { sub, rawResult: null, error: e, terminal: isTerminal, terminalKind, terminalReason, terminalSubInfo };
  }
}

module.exports = {
  isSubEnabled,
  EXPIRY_TERMINAL_KINDS,
  deriveTagFallback,
  inferNodePrefixTag,
  recordSubInfo,
  buildTerminalNodes,
  fetchSubscriptionSource
};
