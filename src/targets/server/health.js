/**
 * -----------------------------------------------------------------------------
 * Target: 探活端点与多租户健康聚合
 * -----------------------------------------------------------------------------
 * 职责：/healthz 与 /ping 响应、缓存指标聚合、管理员可见的 profile 健康快照。
 */

'use strict';

const { getProfileCacheStats } = require('../../pipeline/engine');
const { hashToken } = require('../../config/profiles');
const pkg = require('../../../package.json');
const { createBuildHealthSnapshot } = require('./profile-runtime');
const { safeTokenEqual } = require('./http-utils');
const { extractProvidedToken } = require('./request-guards');

/** 多租户聚合缓存指标：全局单例（隐藏管理员）+ 各 registry profile 独立缓存之和 */
function aggregateCacheStats(ctx) {
  const legacyStats = getProfileCacheStats();
  let hits = legacyStats.hits;
  let misses = legacyStats.misses;
  let size = legacyStats.size;
  for (const runtime of ctx.profiles.values()) {
    if (!runtime.pipelineRuntime) continue;
    const stats = getProfileCacheStats(runtime.pipelineRuntime.cache);
    hits += stats.hits;
    misses += stats.misses;
    size += stats.size;
  }
  const lookups = hits + misses;
  return {
    hits,
    misses,
    lookups,
    hitRate: lookups > 0 ? Number((hits / lookups).toFixed(4)) : 0,
    size
  };
}

/** 生成单个 profile 的健康快照（仅管理员可见，不携带订阅 URL 或错误细节） */
function describeRuntimeHealth(runtime) {
  const cfg = (runtime.configState && runtime.configState.localConfig) || {};
  const enabledSubs = Array.isArray(cfg.subscriptions)
    ? cfg.subscriptions.filter(s => s && s.enabled !== false).length
    : 0;
  const bh = runtime.buildHealth || createBuildHealthSnapshot();
  return {
    id: runtime.id,
    name: runtime.name,
    role: runtime.role,
    disabled: runtime.disabled === true,
    activeBuilds: runtime.activeBuilds || 0,
    limits: { ...(runtime.limits || {}) },
    subscriptions: {
      enabled: enabledSubs,
      lastBuildAt: bh.lastBuildAt ? new Date(bh.lastBuildAt).toISOString() : null,
      lastBuildOk: bh.lastBuildOk,
      degraded: bh.degraded,
      usableSubCount: bh.usableSubCount,
      failedSubCount: bh.failedSubCount,
      staleSubCount: bh.staleSubCount,
      hasFailedSub: bh.hasFailedSub,
      hasTerminalFailure: bh.hasTerminalFailure
    },
    cache: runtime.pipelineRuntime
      ? getProfileCacheStats(runtime.pipelineRuntime.cache)
      : getProfileCacheStats()
  };
}

/** 判定 token 是否为多租户管理员（registry 内启用的 admin profile 或旧 authToken） */
function isRegistryAdminToken(ctx, token) {
  if (!token) return false;
  const runtime = ctx.tokenIndex.get(hashToken(token));
  if (runtime) return runtime.role === 'admin' && !runtime.disabled;
  const legacyToken = process.env.AUTH_TOKEN || ctx.configState.localConfig.authToken;
  return Boolean(legacyToken && safeTokenEqual(token, legacyToken));
}

/**
 * 探活端点（/healthz 与 /ping）：输出服务运行状态、并发占用、
 * Profile SWR 缓存命中率与订阅健康聚合视图。
 * - 未启用 registry：保持历史响应结构逐字段不变；
 * - 启用 registry：无凭据 / 普通用户仅返回全局聚合；admin token 额外返回各 profile 健康快照。
 */
function handleHealthCheck(ctx, req, res, reqUrl) {
  const localConfig = ctx.configState.localConfig;
  const effectiveMaxConcurrent = Number(localConfig.maxConcurrentBuilds) > 0
    ? Number(localConfig.maxConcurrentBuilds)
    : ctx.maxConcurrentBuilds;

  if (!ctx.registry.enabled) {
    const buildHealth = ctx.buildHealth;
    const enabledSubs = Array.isArray(localConfig.subscriptions)
      ? localConfig.subscriptions.filter(s => s && s.enabled !== false).length
      : 0;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      status: ctx.runtime.isShuttingDown ? 'shutting_down' : 'ok',
      service: 'Mihomo-Toolkit',
      version: pkg.version,
      uptime: Math.floor(process.uptime()),
      activeBuilds: ctx.runtime.activeBuilds,
      maxConcurrentBuilds: effectiveMaxConcurrent,
      // Profile SWR 缓存命中率（进程生命周期累计）
      cache: getProfileCacheStats(),
      // 订阅健康度（聚合视图，不暴露逐条 URL 明文与上游错误细节）
      subscriptions: {
        enabled: enabledSubs,
        lastBuildAt: buildHealth.lastBuildAt ? new Date(buildHealth.lastBuildAt).toISOString() : null,
        lastBuildOk: buildHealth.lastBuildOk,
        degraded: buildHealth.degraded,
        usableSubCount: buildHealth.usableSubCount,
        failedSubCount: buildHealth.failedSubCount,
        staleSubCount: buildHealth.staleSubCount,
        hasFailedSub: buildHealth.hasFailedSub,
        hasTerminalFailure: buildHealth.hasTerminalFailure
      }
    }));
    return;
  }

  const token = extractProvidedToken(req, reqUrl);
  const isAdmin = isRegistryAdminToken(ctx, token);
  const payload = {
    status: ctx.runtime.isShuttingDown ? 'shutting_down' : 'ok',
    service: 'Mihomo-Toolkit',
    version: pkg.version,
    uptime: Math.floor(process.uptime()),
    activeBuilds: ctx.runtime.activeBuilds,
    maxConcurrentBuilds: effectiveMaxConcurrent,
    // 聚合缓存指标（不含各 profile 列表/订阅数量/失败标签）
    cache: aggregateCacheStats(ctx)
  };
  if (isAdmin) {
    payload.profiles = Array.from(ctx.profiles.values()).map(describeRuntimeHealth);
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

module.exports = {
  aggregateCacheStats,
  describeRuntimeHealth,
  isRegistryAdminToken,
  handleHealthCheck
};
