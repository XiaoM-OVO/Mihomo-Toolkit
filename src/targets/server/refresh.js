/**
 * -----------------------------------------------------------------------------
 * Target: 构建健康快照与后台刷新
 * -----------------------------------------------------------------------------
 * 职责：记录最近一次构建的订阅健康结果、统一后台刷新防重叠与配额约束。
 */

'use strict';

const { buildProfile } = require('../../pipeline/engine');
const { getOrReloadConfig } = require('./config-state');
const { effectiveGlobalMaxConcurrent } = require('./request-guards');

/**
 * 记录最近一次构建的订阅健康快照：供 /healthz 输出订阅连通度
 * （避免暴露逐条 URL 明文与错误细节）。
 *
 * @param {object} buildHealth 健康快照累积容器（显式 sink）
 * @param {object} [outcome] 引擎回报的构建结果元数据
 */
function recordBuildHealth(buildHealth, outcome = {}) {
  buildHealth.lastBuildAt = Date.now();
  buildHealth.hasFailedSub = outcome.hasFailedSub === true;
  buildHealth.hasTerminalFailure = outcome.hasTerminalFailure === true;
  buildHealth.degraded = outcome.degraded === true;
  buildHealth.usableSubCount = Number.isFinite(outcome.usableSubCount) ? outcome.usableSubCount : 0;
  buildHealth.failedTags = Array.isArray(outcome.failedTags) ? outcome.failedTags.filter(t => typeof t === 'string' && t.trim()) : [];
  buildHealth.staleTags = Array.isArray(outcome.staleTags) ? outcome.staleTags.filter(t => typeof t === 'string' && t.trim()) : [];
  buildHealth.failedSubCount = buildHealth.failedTags.length;
  buildHealth.staleSubCount = buildHealth.staleTags.length;
  buildHealth.lastBuildOk = !buildHealth.hasFailedSub && !buildHealth.hasTerminalFailure;
}

/**
 * 共享后台执行器：为启动预热与定时轮询提供统一的防重叠互斥保护
 * （共享刷新锁 ctx.runtime.isBackgroundRefreshing，防止后台预热与定时轮询重叠或相互踩踏）。
 *
 * @param {object} ctx 服务共享上下文
 * @param {string} triggerName 触发源标识 (Warmup | Cron)
 * @param {string} logMessage 启动日志说明
 * @returns {Promise<boolean>} 本轮是否执行完成（被刷新锁跳过时返回 false）
 */
async function runGuardedBackgroundRefresh(ctx, triggerName, logMessage, profileRuntime = null) {
  const runtime = profileRuntime || ctx.legacyProfile;
  const { serverLogger } = ctx;
  if (ctx.runtime.isShuttingDown) return false;
  const isLegacyRuntime = !runtime || runtime.isLegacy === true;
  if (!isLegacyRuntime && runtime.disabled) return false;
  if (!isLegacyRuntime && runtime.profileMode && runtime.configState.loadError) {
    serverLogger.warn(`⚠️ profile「${runtime.id}」配置无效，跳过后台刷新 [${triggerName}]`);
    return false;
  }
  const isRefreshing = () => runtime.backgroundRefreshing === true ||
    (isLegacyRuntime && ctx.runtime.isBackgroundRefreshing === true);
  if (isRefreshing()) {
    serverLogger.warn(`⏳ 上一轮后台刷新未结束，跳过本轮 [${triggerName}]${isLegacyRuntime ? '' : ` [${runtime.id}]`}`);
    return false;
  }

  // 多租户 profile 的后台刷新同样受全局 + profile 并发上限约束
  let quotaCounted = false;
  if (!isLegacyRuntime) {
    const globalLimit = effectiveGlobalMaxConcurrent(ctx);
    const profileLimit = runtime.limits && runtime.limits.maxConcurrentBuilds > 0
      ? runtime.limits.maxConcurrentBuilds
      : null;
    if (ctx.runtime.activeBuilds >= globalLimit || (profileLimit && runtime.activeBuilds >= profileLimit)) {
      serverLogger.warn(`⏳ 后台刷新跳过：并发已达上限 [${triggerName}] [${runtime.id}]`);
      return false;
    }
    ctx.runtime.activeBuilds++;
    runtime.activeBuilds++;
    quotaCounted = true;
  }

  runtime.backgroundRefreshing = true;
  const bgRefreshKey = isLegacyRuntime ? '__legacy__' : runtime.id;
  ctx.runtime.isBackgroundRefreshingByProfile.set(bgRefreshKey, true);
  ctx.runtime.isBackgroundRefreshing = ctx.runtime.isBackgroundRefreshingByProfile.size > 0;
  const taskLogger = isLegacyRuntime
    ? serverLogger.child(triggerName)
    : serverLogger.child(`${triggerName}:${runtime.id}`);

  try {
    const currentConfig = await getOrReloadConfig(ctx, runtime);
    if (!Array.isArray(currentConfig.subscriptions) || currentConfig.subscriptions.length === 0) {
      return false;
    }
    if (logMessage) taskLogger.info(logMessage);
    let published = false;
    let hasFailedSub = false;
    const isWarmup = triggerName === 'Warmup';

    const buildOptions = {
      production: true,
      forceRefresh: true,
      // 预热只做「原始订阅快照」（L1）：此时没有真实请求，无需为任何 Host 生成交付视图；
      // 客户端首次请求命中新鲜 L1 后只做一次内容组装，产物与 Host 无关、可被后续请求复用。
      fetchOnly: isWarmup,
      logger: taskLogger,
      onBuildOutcome: (outcome) => {
        published = !!outcome?.published;
        hasFailedSub = !!outcome?.hasFailedSub;
        recordBuildHealth(runtime.buildHealth, outcome);
      }
    };
    if (runtime.profileMode) {
      buildOptions.profileMode = true;
      buildOptions.pipelineRuntime = runtime.pipelineRuntime;
      buildOptions.profileId = runtime.id;
    }
    if (runtime.resilience) buildOptions.resilience = runtime.resilience;
    await buildProfile(currentConfig, buildOptions);

    if (isWarmup) {
      if (hasFailedSub) {
        taskLogger.warn('⚠️ 订阅快照预热完成，但部分订阅不可用');
      } else {
        taskLogger.info('✨ 订阅快照预热完成');
      }
    } else {
      if (published && hasFailedSub) {
        taskLogger.warn('⚠️ 后台定时更新完成，部分订阅不可用，已发布降级缓存');
      } else if (published) {
        taskLogger.info('✅ 后台定时更新完成，新缓存已就绪');
      } else {
        taskLogger.warn('⚠️ 后台定时更新结束，未发布新缓存（保留旧缓存）：全部订阅不可用或写入被拦截');
      }
    }
    return true;
  } catch (err) {
    if (triggerName === 'Warmup') {
      taskLogger.warn(`⚠️ 初始缓存预热失败（不影响服务运行）：${err.message}`);
    } else {
      taskLogger.warn(`⚠️ 后台定时更新异常（保留当前有效缓存）：${err.message}`);
    }
    return false;
  } finally {
    runtime.backgroundRefreshing = false;
    ctx.runtime.isBackgroundRefreshingByProfile.delete(bgRefreshKey);
    ctx.runtime.isBackgroundRefreshing = ctx.runtime.isBackgroundRefreshingByProfile.size > 0;
    if (quotaCounted) {
      ctx.runtime.activeBuilds--;
      runtime.activeBuilds--;
    }
  }
}

module.exports = {
  recordBuildHealth,
  runGuardedBackgroundRefresh
};
