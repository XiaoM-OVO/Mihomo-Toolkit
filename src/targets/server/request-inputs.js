/**
 * -----------------------------------------------------------------------------
 * Target: 订阅请求输入解析
 * -----------------------------------------------------------------------------
 * 职责：构建输入来源解析（远程配置 / 参数化订阅 / 本地配置）、UA 变体 patch、
 * 请求 Host 白名单策略、刷新冷却与输出模式 fail-closed 校验。
 */

'use strict';

const yaml = require('yaml');
const { normalizeOutputMode } = require('../../pipeline/engine');
const { createRepeatGate, formatDuration } = require('../../core/logger');
const { safeFetchText } = require('../../io/fetcher');
const { isAllowedUrlAsync, redactUrl } = require('../../io/ssrf');
const { validateRequestLimits, DEFAULT_REQUEST_LIMITS } = require('../../io/limits');
const { hardenRemoteConfig } = require('../../core/security/remote-config');
const { resolveUaVariantPatterns, matchUaVariant } = require('../../config/ua-variant');
const { UA_OS_PARAM_VALUES, UA_OS_PARAM_TO_OSTYPE, UA_VARIANT_OS } = require('../../data/ua-variants');
const { normalizeSubDomains } = require('../../infra/ip');
const { effectiveProfileMaxSubscriptions } = require('./profile-runtime');
const { getRequestHost, resolveRequestHosts } = require('./http-utils');
const { respondParamsForbidden } = require('./request-guards');

// 远程配置审计去重：按「配置来源 URL + 同一组被忽略字段」隔离计数；
// 加固与剥离行为始终执行，去重只影响日志级别。
const remoteConfigAuditGate = createRepeatGate(100);
// UA 匹配表告警去重：同一告警文案只完整输出一次，重复出现降级为计数提示
const uaPatternAuditGate = createRepeatGate(100);

// ─── Host 白名单与缓存键收敛 ──────────────────────────────────────────────
// Host 请求头是客户端可控输入，而 subDomain 会注入产物直连规则并参与 L2 缓存键。
// 不加约束时，任意 Host 都能制造新的缓存条目并触发整轮重建（缓存投毒 + 放大攻击）。
// 策略：
//   - 配置 allowedHosts → 仅白名单内的 Host 参与 subDomain 推导；
//   - 未配置 allowedHosts 且监听非回环地址 → 已通过 authToken 鉴权的请求允许自动嗅探，
//     未鉴权请求的 Host 一律不参与推导（fail-closed）；
//   - 未配置 allowedHosts 且监听回环地址 → 保持兼容，本机请求视为可信。
// 无论何种路径，请求侧 Host 在合并前统一排序，确保同一 Host 集合收敛到同一缓存键。
const hostPolicyAuditGate = createRepeatGate(100);

/**
 * 解析本次请求的构建输入（userConfig）来源，优先级：远程配置 > 参数化订阅 > 本地配置。
 *
 * @returns {Promise<{handled: boolean, userConfig?: object}>}
 *   handled=true 表示已直接写出 400 / 403 响应，调用方应立即返回。
 */
async function resolveRequestUserConfig(ctx, res, configUrl, subUrls, { enableUrlParams, paramsAllowed, runtime = null }) {
  const activeRuntime = runtime || ctx.legacyProfile;
  const isProfile = activeRuntime && activeRuntime.profileMode === true;
  const securityLimits = ctx.configState.localConfig.security || {};
  const effectiveLimits = isProfile
    ? { ...securityLimits, maxSubscriptionUrls: effectiveProfileMaxSubscriptions(ctx, activeRuntime) }
    : securityLimits;

  const urlLimitErr = validateRequestLimits({ subscriptionUrls: subUrls, limits: effectiveLimits });
  if (urlLimitErr) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end(`Bad Request: ${urlLimitErr.message}`);
    return { handled: true };
  }

  if (configUrl) {
    if (!paramsAllowed) {
      respondParamsForbidden(res, enableUrlParams);
      return { handled: true };
    }
    if (!(await isAllowedUrlAsync(configUrl))) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request: Invalid or disallowed config URL');
      return { handled: true };
    }
    const maxRemoteBytes = Number(securityLimits.maxRemoteConfigBytes) > 0
      ? Number(securityLimits.maxRemoteConfigBytes)
      : DEFAULT_REQUEST_LIMITS.maxRemoteConfigBytes;
    const { text: content } = await safeFetchText(configUrl, { maxBytes: maxRemoteBytes });
    const sizeLimitErr = validateRequestLimits({ remoteConfigSize: Buffer.byteLength(content, 'utf-8'), limits: securityLimits });
    if (sizeLimitErr) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Bad Request: ${sizeLimitErr.message}`);
      return { handled: true };
    }
    let userConfig = yaml.parse(content) || {};

    // 远程配置属于不可信输入：剥夺其触碰服务器本机资源的能力（任意文件读取/本地代理/代码挂载）
    const hardened = hardenRemoteConfig(userConfig);
    if (!hardened.ok) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Bad Request: ${hardened.reason}`);
      return { handled: true };
    }
    userConfig = hardened.config;
    if (isProfile) {
      const remoteSubs = Array.isArray(userConfig.subscriptions) ? userConfig.subscriptions : [];
      if (remoteSubs.length > effectiveLimits.maxSubscriptionUrls) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Bad Request: Too many subscription URLs: ${remoteSubs.length} > ${effectiveLimits.maxSubscriptionUrls}`);
        return { handled: true };
      }
    }
    if (hardened.strippedKeys.length > 0) {
      const preview = hardened.strippedKeys.slice(0, 8).join(', ');
      const seenTimes = remoteConfigAuditGate(`remote|${configUrl}|${[...hardened.strippedKeys].sort().join(',')}`);
      if (seenTimes > 1) {
        ctx.serverLogger.debug(`🛡️ 远程配置不可信：重复检测（第 ${seenTimes} 次 · 相同 ${hardened.strippedKeys.length} 个字段已忽略：${preview}）`);
      } else {
        ctx.serverLogger.warn(`🛡️ 远程配置不可信：首次发现并已忽略 ${hardened.strippedKeys.length} 个字段（${preview}）`);
      }
    }
    return { handled: false, userConfig };
  }

  if (subUrls.length > 0) {
    if (!paramsAllowed) {
      respondParamsForbidden(res, enableUrlParams);
      return { handled: true };
    }
    // 外部可控入口必须做 DNS 解析后的 SSRF 预检：同步字面量判断会放行
    // 「域名合法但解析到内网 / 云元数据」的绕过。逐个 await，禁止用 async 谓词直接 filter。
    const checks = await Promise.all(subUrls.map(u => isAllowedUrlAsync(u)));
    const blocked = subUrls.filter((_, i) => !checks[i]);
    if (blocked.length > 0) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Bad Request: Invalid or disallowed subscription URL(s): ${blocked.map(redactUrl).join(', ')}`);
      return { handled: true };
    }
    // localConfig 可能在 SSRF 预检的 await 期间被并发热重载更新：展开时必须现读现取
    return {
      handled: false,
      userConfig: { ...activeRuntime.configState.localConfig, subscriptions: subUrls.map(u => ({ url: u })) }
    };
  }

  const localConfig = activeRuntime.configState.localConfig;
  if (isProfile) {
    return { handled: false, userConfig: localConfig };
  }
  if (Object.keys(localConfig).length > 0) {
    return { handled: false, userConfig: localConfig };
  }

  res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Bad Request: Please provide ?url=... or ?config=... or place a config.yaml in the working directory.');
  return { handled: true };
}

/**
 * 客户端变体解析（?os= 显式 > UA 匹配 > 默认）：
 * 命中移动端变体即以 osType=none patch 构建输入：剥除全部进程规则
 * （PROCESS-NAME 仅在运行 mihomo 的桌面端有意义）。osType 是缓存键的
 * 一部分，变体缓存天然隔离；未命中时不 patch，与既有行为完全一致。
 *
 * @returns {{handled: boolean, osTypePatch?: string|null}}
 *   handled=true 表示已直接写出 400 / 403 响应，调用方应立即返回。
 */
function resolveOsVariantPatch(ctx, res, reqUrl, { enableUrlParams, paramsAllowed, userAgent, clientIpForLog, runtime = null }) {
  const activeRuntime = runtime || ctx.legacyProfile;
  const osConfig = activeRuntime && activeRuntime.profileMode
    ? activeRuntime.configState.localConfig
    : ctx.configState.localConfig;
  const osParamRaw = reqUrl.searchParams.get('os');
  if (osParamRaw !== null && !paramsAllowed) {
    respondParamsForbidden(res, enableUrlParams);
    return { handled: true };
  }
  let osTypePatch = null;
  if (osParamRaw !== null) {
    const osParam = osParamRaw.trim().toLowerCase();
    if (!UA_OS_PARAM_VALUES.includes(osParam)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Bad Request: Invalid os param "${redactUrl(osParamRaw)}" (allowed: ${UA_OS_PARAM_VALUES.join(', ')})`);
      return { handled: true };
    }
    return { handled: false, osTypePatch: UA_OS_PARAM_TO_OSTYPE[osParam] };
  }

  const { patterns, warnings } = resolveUaVariantPatterns(osConfig.uaVariantPatterns);
  for (const message of [...new Set(warnings)]) {
    const seenTimes = uaPatternAuditGate(message);
    if (seenTimes === 1) {
      ctx.serverLogger.warn(`⚠️ ${message}`);
    } else {
      ctx.serverLogger.debug(`⚠️ ${message}（重复告警第 ${seenTimes} 次）`);
    }
  }
  const variant = matchUaVariant(userAgent, patterns);
  if (variant) {
    osTypePatch = UA_VARIANT_OS[variant];
    ctx.serverLogger.info(`📱 UA 命中 ${variant} 变体，按 osType=${osTypePatch} 下发（剥除进程规则）<- ${clientIpForLog}`);
  }
  return { handled: false, osTypePatch };
}

/**
 * 订阅服务域名/IP 直连自适应推导：Host 为客户端可控输入，必须过白名单/可信边界。
 * 命中白名单拒绝或非回环监听未鉴权时，按审计去重规范输出拦截日志。
 *
 * @returns {string[]} 参与交付期直连规则推导的请求 Host 列表
 */
function resolveRequestHostPolicy(ctx, req, authenticated) {
  const reqHost = getRequestHost(req);
  const allowedHosts = normalizeSubDomains(ctx.configState.localConfig.allowedHosts);
  const hostResolution = resolveRequestHosts({
    rawHost: reqHost,
    allowedHosts,
    boundLoopback: ctx.boundLoopback,
    // 已通过鉴权的请求方是持票人：允许自动嗅探 Host，保持直连规则自适应
    authenticated: !!authenticated
  });
  if (hostResolution.reason === 'not-allowed') {
    const preview = hostResolution.rejected.slice(0, 4).join(', ');
    const seenTimes = hostPolicyAuditGate(`host|not-allowed|${hostResolution.rejected.join(',')}`);
    if (seenTimes > 1) {
      ctx.serverLogger.debug(`🛡️ 请求 Host 未命中 allowedHosts：重复拦截（第 ${seenTimes} 次 · ${preview}）`);
    } else {
      ctx.serverLogger.warn(`🛡️ 请求 Host 未命中 allowedHosts，已忽略且未注入直连规则（${preview}）`);
    }
  } else if (hostResolution.reason === 'untrusted-host') {
    const seenTimes = hostPolicyAuditGate('host|untrusted-host');
    if (seenTimes > 1) {
      ctx.serverLogger.debug(`🛡️ 请求 Host 被忽略：重复检测（第 ${seenTimes} 次 · 非回环监听未配置 allowedHosts）`);
    } else {
      ctx.serverLogger.warn('🛡️ 未鉴权请求的 Host 已忽略（非回环监听未配置 allowedHosts · 防缓存投毒）');
    }
  }
  return hostResolution.hosts;
}

/**
 * 刷新冷却判定：?refresh=1 / ?force=1 触发强制回源，受 refreshCooldown 冷却窗口约束；
 * 冷却期内直接复用缓存，冷却通过则记录本次刷新时间（键数量超限整体清空防膨胀）。
 *
 * @returns {boolean} 是否绕过缓存强制回源
 */
function resolveForceRefresh(ctx, reqUrl, configUrl, subUrls, clientIpForLog, runtime = null) {
  const activeRuntime = runtime || ctx.legacyProfile;
  const refreshTimes = activeRuntime.lastRefreshTimes || ctx.lastRefreshTimes;
  const isRefreshParam = reqUrl.searchParams.get('refresh') === '1' || reqUrl.searchParams.get('force') === '1';
  const refreshCooldownSec = typeof ctx.configState.localConfig.refreshCooldown === 'number'
    ? Math.max(0, ctx.configState.localConfig.refreshCooldown)
    : 15;

  let forceRefresh = false;
  if (isRefreshParam) {
    const refreshKey = configUrl || (subUrls.length > 0 ? subUrls.join(',') : 'local');
    const now = Date.now();
    const lastTime = refreshTimes.get(refreshKey) || 0;
    const elapsedSec = (now - lastTime) / 1000;

    if (refreshCooldownSec > 0 && elapsedSec < refreshCooldownSec) {
      const remainingSec = Math.ceil(refreshCooldownSec - elapsedSec);
      ctx.serverLogger.info(`⏳ 刷新冷却中（剩余 ${formatDuration(remainingSec * 1000)}），直接返回最新缓存 <- ${clientIpForLog}`);
    } else {
      refreshTimes.set(refreshKey, now);
      if (refreshTimes.size > 200) {
        refreshTimes.clear();
        refreshTimes.set(refreshKey, now);
      }
      forceRefresh = true;
      ctx.serverLogger.info(`🔄 收到强制刷新请求，绕过缓存直接回源 <- ${clientIpForLog}`);
    }
  }
  return forceRefresh;
}

/**
 * 交付形态 fail-closed：非法 mode 直接 400，不进入构建、不产生缓存键。
 * 非 INVALID_OUTPUT_MODE 的异常原样上抛，交由外层统一按构建异常处理。
 *
 * @returns {{handled: boolean, outputMode?: string}} handled=true 表示已写出 400 响应
 */
function resolveOutputMode(res, rawMode) {
  try {
    return { handled: false, outputMode: normalizeOutputMode(rawMode) };
  } catch (err) {
    if (err && err.code === 'INVALID_OUTPUT_MODE') {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Bad Request: ${err.message}`);
      return { handled: true };
    }
    throw err;
  }
}

module.exports = {
  resolveRequestUserConfig,
  resolveOsVariantPatch,
  resolveRequestHostPolicy,
  resolveForceRefresh,
  resolveOutputMode
};
