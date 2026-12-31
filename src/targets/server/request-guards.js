/**
 * -----------------------------------------------------------------------------
 * Target: 订阅请求守卫与鉴权
 * -----------------------------------------------------------------------------
 * 职责：参数禁用响应、脱敏请求地址、并发熔断、token 提取与鉴权拒绝、
 * 非 admin profile 参数收窄。
 */

'use strict';

const { hashToken } = require('../../config/profiles');
const { normalizeProxyRules } = require('../../infra/ip');
const { redactUrl } = require('../../io/ssrf');
const { safeTokenEqual, resolveClientIp } = require('./http-utils');

/** 参数化入口的统一拒绝响应（区分「管理员关闭」与「未加固的公网监听」） */
function respondParamsForbidden(res, enableUrlParams) {
  res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(enableUrlParams
    ? 'Forbidden: 该服务监听在非回环地址且未配置 authToken，已拒绝 ?url= / ?config= 参数请求。\n' +
      '请在 config.yaml 中设置 authToken（或改用 127.0.0.1 监听）后重试。'
    : 'Forbidden: URL params are disabled by enableUrlParams=false');
}

/**
 * 构造访问日志用的脱敏请求地址：订阅 URL 只出现数量、token 固定打码、
 * config 走 URL 脱敏，其余开关参数原样保留。
 */
function describeRequestUrl(reqUrl) {
  let safeUrl = reqUrl.pathname;
  const safeParams = [];
  const subCount = reqUrl.searchParams.getAll('url').length;
  if (subCount > 0) safeParams.push(`url=[${subCount} subscriptions]`);
  if (reqUrl.searchParams.get('config')) safeParams.push(`config=${redactUrl(reqUrl.searchParams.get('config'))}`);
  if (reqUrl.searchParams.has('token')) safeParams.push('token=***');
  if (reqUrl.searchParams.has('debug')) safeParams.push(`debug=${reqUrl.searchParams.get('debug')}`);
  if (reqUrl.searchParams.has('os')) safeParams.push(`os=${reqUrl.searchParams.get('os')}`);
  if (reqUrl.searchParams.has('refresh')) safeParams.push(`refresh=${reqUrl.searchParams.get('refresh')}`);
  else if (reqUrl.searchParams.has('force')) safeParams.push(`force=${reqUrl.searchParams.get('force')}`);
  if (safeParams.length > 0) safeUrl += `?${safeParams.join('&')}`;
  return safeUrl;
}

/**
 * 并发上限熔断：单次构建会触发多个外部拉取与全量拓扑计算，不设限可被轻易打满。
 * 并发过载拒绝属于持续性事件，沿用审计去重规范：首次 warn，重复降级 debug。
 *
 * @returns {boolean} true 表示已写出 503 响应，调用方应立即返回
 */
function effectiveGlobalMaxConcurrent(ctx) {
  const localConfig = ctx.configState.localConfig;
  return Number(localConfig.maxConcurrentBuilds) > 0
    ? Number(localConfig.maxConcurrentBuilds)
    : ctx.maxConcurrentBuilds;
}

function rejectIfOverloaded(ctx, req, res, reqId) {
  const localConfig = ctx.configState.localConfig;
  const effectiveMaxConcurrent = effectiveGlobalMaxConcurrent(ctx);
  if (ctx.runtime.activeBuilds < effectiveMaxConcurrent) return false;

  const seenTimes = ctx.overloadAuditGate('sub-overload');
  const detail = `并发构建已达上限（${ctx.runtime.activeBuilds}/${effectiveMaxConcurrent}）（来自 ${resolveClientIp(req, normalizeProxyRules(localConfig.trustedProxies))}）`;
  if (seenTimes > 1) {
    ctx.serverLogger.debug(`⏳ 并发过载：重复拒绝 ${reqId}（第 ${seenTimes} 次 · ${detail}）`);
  } else {
    ctx.serverLogger.warn(`⏳ 并发过载：拒绝请求 ${reqId}（${detail}）`);
  }
  res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' });
  res.end('Service Unavailable: too many concurrent builds, please retry later.');
  return true;
}

/**
 * 单 profile 并发上限熔断：超限返回 429（带 Retry-After），不影响其他 profile。
 * @returns {boolean} true 表示已写出 429 响应
 */
function rejectIfProfileOverloaded(ctx, runtime, req, res, reqId) {
  const limit = runtime && runtime.limits && Number(runtime.limits.maxConcurrentBuilds) > 0
    ? Number(runtime.limits.maxConcurrentBuilds)
    : 0;
  if (!limit || runtime.activeBuilds < limit) return false;
  const seenTimes = ctx.overloadAuditGate(`profile-overload:${runtime.id}`);
  const detail = `profile「${runtime.id}」并发构建已达上限（${runtime.activeBuilds}/${limit}）`;
  if (seenTimes > 1) {
    ctx.serverLogger.debug(`⏳ profile 并发过载：重复拒绝 ${reqId}（第 ${seenTimes} 次 · ${detail}）`);
  } else {
    ctx.serverLogger.warn(`⏳ profile 并发过载：拒绝请求 ${reqId}（${detail}）`);
  }
  res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' });
  res.end('Too Many Requests: profile concurrency limit reached, please retry later.');
  return true;
}

/** 提取请求携带的凭据：?token= 优先于 Authorization: Bearer */
function extractProvidedToken(req, reqUrl) {
  const urlToken = reqUrl.searchParams.get('token');
  const headerAuth = req.headers['authorization'] || '';
  const bearerToken = headerAuth.startsWith('Bearer ') ? headerAuth.slice(7) : '';
  return urlToken || bearerToken;
}

/** 输出统一的 401 拒绝日志与响应（不记录凭据明文） */
function rejectUnauthorized(ctx, req, res, reqId, safeUrl, clientIp, reason) {
  ctx.serverLogger.warn(`🛑 拒绝未授权访问 ${reqId}：${req.method} ${safeUrl}（来自 ${clientIp} · ${reason}）`);
  res.writeHead(401, { 'Content-Type': 'text/plain' });
  res.end('Unauthorized: Invalid or missing token. Provide ?token=xxx or Authorization: Bearer xxx');
  return reason;
}

/**
 * 校验请求携带的 Token（?token= 优先于 Authorization: Bearer，恒定时间比较）。
 * 校验失败时输出拒绝日志并写出 401 响应。
 *
 * @returns {string|null} 拒绝原因；null 表示鉴权通过
 */
function rejectUnauthorizedRequest(ctx, req, reqUrl, res, reqId, safeUrl, clientIp, authToken) {
  const providedToken = extractProvidedToken(req, reqUrl);
  if (safeTokenEqual(providedToken, authToken)) return null;
  const reason = providedToken ? '凭据不匹配' : '未提供凭据';
  return rejectUnauthorized(ctx, req, res, reqId, safeUrl, clientIp, reason);
}

/**
 * 多租户模式鉴权：token 求 sha256 查哈希索引 → ProfileRuntime；
 * 旧 authToken（AUTH_TOKEN 环境变量优先于根 config.yaml）映射为隐藏 admin profile。
 * @returns {object|null} ProfileRuntime；null 表示已写出 401
 */
function rejectUnauthorizedRegistryRequest(ctx, req, reqUrl, res, reqId, safeUrl, clientIp) {
  const providedToken = extractProvidedToken(req, reqUrl);
  if (!providedToken) {
    return rejectUnauthorized(ctx, req, res, reqId, safeUrl, clientIp, '未提供凭据');
  }
  const hashed = hashToken(providedToken);
  const runtime = ctx.tokenIndex.get(hashed);
  if (runtime) {
    if (runtime.disabled) {
      rejectUnauthorized(ctx, req, res, reqId, safeUrl, clientIp, '账号已停用');
      return null;
    }
    return runtime;
  }
  const legacyToken = process.env.AUTH_TOKEN || ctx.configState.localConfig.authToken;
  if (legacyToken && safeTokenEqual(providedToken, legacyToken)) {
    return ctx.legacyProfile;
  }
  rejectUnauthorized(ctx, req, res, reqId, safeUrl, clientIp, '凭据不匹配');
  return null;
}

/** 非 admin profile 的参数收窄清单（os 仍允许用于 UA 变体） */
const RESTRICTED_PROFILE_PARAMS = Object.freeze(['url', 'config', 'refresh', 'force', 'debug', 'mode']);

function findRestrictedProfileParam(reqUrl) {
  for (const param of RESTRICTED_PROFILE_PARAMS) {
    if (reqUrl.searchParams.has(param)) return param;
  }
  return null;
}

function rejectProfileRestrictedParams(res, param) {
  res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`Forbidden: parameter "${param}" is only available to admin profiles.`);
}

module.exports = {
  respondParamsForbidden,
  describeRequestUrl,
  effectiveGlobalMaxConcurrent,
  rejectIfOverloaded,
  rejectIfProfileOverloaded,
  extractProvidedToken,
  rejectUnauthorized,
  rejectUnauthorizedRequest,
  rejectUnauthorizedRegistryRequest,
  RESTRICTED_PROFILE_PARAMS,
  findRestrictedProfileParam,
  rejectProfileRestrictedParams
};
