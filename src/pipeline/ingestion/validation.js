/**
 * -----------------------------------------------------------------------------
 * Pipeline Layer: 订阅响应有效性校验
 * -----------------------------------------------------------------------------
 * 统一判定一次成功拉取的响应是否健康：到期 / 流量耗尽 / 空节点 / 纯占位节点均抛错。
 */

'use strict';

const { parseContent, parseSubscriptionInfo, isExpiredNow, isQuotaExhausted } = require('../../io/parsers');
const { hasOnlyPlaceholderNodes } = require('../../core/notice');
const { sanitizeExternalProxies } = require('../../core/node-trust');

/**
 * 校验一次成功拉取的订阅响应：到期 / 流量耗尽 / 空节点 / 纯占位节点均视为异常并抛出带标记的错误。
 * 所有订阅源共用，保证「异常响应」判定完全一致。
 * @param {object} rawResult 拉取结果
 * @param {number} [cutoffHours=0] 提前判定停用的小时数（见 evaluateExpiry）
 * @throws {Error} 带 isExpired / isQuotaExhausted / isPlaceholderOnly 标记
 */
function validateFetchedSubscription(rawResult, cutoffHours = 0) {
  if (rawResult.subInfo) {
    const info = parseSubscriptionInfo(rawResult.subInfo);
    // 1. 本次响应明确已到期（含提前 cutoff 判定）：绝不作为健康订阅，拒绝写入缓存
    if (isExpiredNow(info.expire, cutoffHours)) {
      const err = new Error(`Subscription expired at ${new Date(info.expire * 1000).toISOString().split('T')[0]}`);
      err.isExpired = true;
      err.subInfo = rawResult.subInfo;
      throw err;
    }
    // 2. 本次响应明确流量耗尽：绝不作为健康订阅
    if (isQuotaExhausted(info)) {
      const err = new Error('Subscription quota exhausted (upload + download >= total)');
      err.isQuotaExhausted = true;
      err.subInfo = rawResult.subInfo;
      throw err;
    }
  }

  const parsedProxies = sanitizeExternalProxies(parseContent(rawResult.content).proxies || []);
  if (!rawResult.content || parsedProxies.length === 0) {
    throw new Error('Subscription returned no nodes');
  }
  // 有效性检查：若返回的节点全部为无服务能力的占位/续费/提示节点，视为异常响应
  if (hasOnlyPlaceholderNodes(parsedProxies)) {
    const err = new Error('Subscription returned only placeholder/notice nodes');
    err.isPlaceholderOnly = true;
    throw err;
  }
}

module.exports = {
  validateFetchedSubscription
};
