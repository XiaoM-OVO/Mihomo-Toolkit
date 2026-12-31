/**
 * -----------------------------------------------------------------------------
 * Target: 服务生命周期与启动任务
 * -----------------------------------------------------------------------------
 * 职责：平滑退出、信号处理、监听安全姿态日志、预热与定时刷新调度。
 */

'use strict';

const { formatDuration } = require('../../core/logger');
const { normalizeSubDomains, normalizeProxyRules } = require('../../infra/ip');
const { getOrReloadConfig } = require('./config-state');
const { runGuardedBackgroundRefresh } = require('./refresh');

/**
 * 平滑退出与连接排空 (Graceful Shutdown)
 * 1. 标记 isShuttingDown 并停止接入新连接
 * 2. 清理闲置 keep-alive 连接
 * 3. 排空进行中的构建任务 (activeBuilds) **与后台预热/定时刷新** (isBackgroundRefreshing)
 * 4. 若超过最大宽限期 (timeoutMs)，强制排空并关闭所有剩余连接
 *
 * 关键边界：`server.close()` 的回调在「无在途连接」时会**立即触发**——若单靠它 resolve，
 * 则会绕过后台刷新排空直接退出（后台刷新写缓存写到一半被 kill）。因此退出条件是
 * **「连接已全部关闭」 ∧ 「任务已全部排空」** 二者同时满足，任一方先到都只能触发重估、不能直接退出。
 */
function attachGracefulShutdown(server, ctx) {
  let shutdownPromise = null;
  server.closeGracefully = function closeGracefully(timeoutMs = 10000) {
    if (shutdownPromise) return shutdownPromise;
    ctx.runtime.isShuttingDown = true;
    ctx.serverLogger.info('🛑 收到停止信号，平滑关闭中（等待在途请求排空）');

    shutdownPromise = new Promise((resolve) => {
      let resolved = false;
      let connectionClosed = false;

      const doResolve = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      // 排空判定：构建任务清零 **且** 后台刷新结束
      const isDrained = () => ctx.runtime.activeBuilds <= 0 && !ctx.runtime.isBackgroundRefreshing;
      const maybeResolve = () => {
        if (connectionClosed && isDrained()) doResolve();
      };

      if (server.listening) {
        try {
          server.close(() => {
            connectionClosed = true;
            maybeResolve();
          });
        } catch (_) {
          connectionClosed = true;
        }
      } else {
        connectionClosed = true;
      }

      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }

      const startTime = Date.now();
      const checkDrain = () => {
        if (resolved) return;
        if (isDrained() && connectionClosed) {
          ctx.serverLogger.info('👋 服务已安全关闭，所有任务已排空');
          if (typeof server.closeIdleConnections === 'function') {
            server.closeIdleConnections();
          }
          doResolve();
        } else if (Date.now() - startTime >= timeoutMs) {
          const stillRefreshing = ctx.runtime.isBackgroundRefreshing ? ' (后台刷新进行中)' : '';
          ctx.serverLogger.warn(`⚠️ 平滑退出超时（${timeoutMs}ms），仍有 ${ctx.runtime.activeBuilds} 个任务未结束${stillRefreshing}，强制关闭连接`);
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
          connectionClosed = true;
          doResolve();
        } else {
          setTimeout(checkDrain, 50);
        }
      };

      checkDrain();
    });

    return shutdownPromise;
  };
}

/** 注册 SIGTERM / SIGINT 信号处理与平滑退出入口；server 'close' 时移除监听器 */
function registerShutdownSignals(server, ctx, options) {
  const handleSignal = async (signal) => {
    ctx.serverLogger.info(`🛑 收到 ${signal} 信号，开始平滑退出`);
    try {
      await server.closeGracefully(options.shutdownTimeoutMs || 10000);
    } catch (err) {
      ctx.serverLogger.error(`❌ 平滑关闭过程发生异常：${err.message}`);
    }
    if (require.main === module || options.exitOnSignal) {
      process.exit(0);
    }
  };

  let signalListenersRegistered = false;
  const onSigTerm = () => { handleSignal('SIGTERM'); };
  const onSigInt = () => { handleSignal('SIGINT'); };

  if (options.registerSignalHandlers !== false && (require.main === module || options.handleSignals)) {
    process.on('SIGTERM', onSigTerm);
    process.on('SIGINT', onSigInt);
    signalListenersRegistered = true;
  }

  server.on('close', () => {
    if (signalListenersRegistered) {
      process.removeListener('SIGTERM', onSigTerm);
      process.removeListener('SIGINT', onSigInt);
      signalListenersRegistered = false;
    }
  });
}

/**
 * 非回环监听时输出启动安全姿态提示：allowedHosts 白名单、受信反代与 authToken 鉴权状态。
 */
function logListenSecurityPosture(ctx) {
  const { serverLogger, host, authTokenAtStartup } = ctx;
  const localConfig = ctx.configState.localConfig;

  const allowedHostsAtStartup = normalizeSubDomains(localConfig.allowedHosts);
  if (localConfig.allowedHosts && allowedHostsAtStartup.length === 0) {
    serverLogger.warn('⚠️ allowedHosts 配置无有效条目（已全部忽略）：请求 Host 一律不参与 subDomain 推导');
  } else if (allowedHostsAtStartup.length > 0) {
    serverLogger.info(`🛡️ allowedHosts 白名单已生效（${allowedHostsAtStartup.length} 条规则）：仅白名单内 Host 参与 subDomain 推导`);
  } else {
    serverLogger.warn('⚠️ 未配置 allowedHosts：仅已鉴权请求采信 Host（未鉴权忽略 · 防缓存投毒）');
  }
  const trustedProxiesAtStartup = normalizeProxyRules(localConfig.trustedProxies);
  if (localConfig.trustedProxies && trustedProxiesAtStartup.length === 0) {
    serverLogger.warn('⚠️ trustedProxies 配置无有效条目（已全部忽略）：来源 IP 仅取直连地址');
  } else if (trustedProxiesAtStartup.length > 0) {
    serverLogger.info(`🛡️ 受信反代已配置（${trustedProxiesAtStartup.length} 条规则）：仅当直连地址命中时才采信 X-Forwarded-For`);
  } else {
    serverLogger.info('🛡️ 未配置 trustedProxies：来源 IP 仅取直连地址，X-Forwarded-For 将被忽略（防伪造）');
  }
  if (authTokenAtStartup) {
    serverLogger.warn(`⚠️ 服务监听在非回环地址 ${host}，已启用 authToken 鉴权；请确认该端口不面向不可信网络开放。`);
  } else {
    serverLogger.warn(
      `🚨 服务监听在非回环地址 ${host} 且未配置 authToken：已自动拒绝 ?url= / ?config= 参数请求（fail-closed）。\n` +
      `   如需开放参数化订阅转换，请设置 AUTH_TOKEN 环境变量或 config.yaml 的 authToken。`
    );
  }
}

/**
 * 启动后台任务：条件性预热订阅快照（L1）与按 autoRefreshInterval 轮询回源，
 * 两类任务共享 runGuardedBackgroundRefresh 的防重叠互斥保护。
 */
function scheduleBackgroundTasks(server, ctx) {
  const { serverLogger, options } = ctx;
  const localConfig = ctx.configState.localConfig;

  const enableWarmup = options.enableWarmup ?? (localConfig.enableWarmup === true || (Number(localConfig.autoRefreshInterval) > 0 && localConfig.enableWarmup !== false));
  const autoRefreshIntervalSec = Number(options.autoRefreshInterval ?? localConfig.autoRefreshInterval) || 0;

  // 未启用 registry：保持既有单调度器语义不变
  if (!ctx.registry.enabled) {
    const hasLocalSubs = Array.isArray(localConfig.subscriptions) && localConfig.subscriptions.length > 0;
    if (enableWarmup && hasLocalSubs) {
      setImmediate(async () => {
        await runGuardedBackgroundRefresh(ctx, 'Warmup', '🔥 服务已启动，后台预热订阅快照');
      });
    }

    if (autoRefreshIntervalSec > 0 && hasLocalSubs) {
      serverLogger.info(`⏰ 已启用后台自动轮询（每 ${formatDuration(autoRefreshIntervalSec * 1000)} 回源一次）`);
      const intervalId = setInterval(async () => {
        await runGuardedBackgroundRefresh(ctx, 'Cron', `⏰ 触发后台定时更新（每 ${formatDuration(autoRefreshIntervalSec * 1000)}）`);
      }, autoRefreshIntervalSec * 1000);
      intervalId.unref?.();
      server.on('close', () => clearInterval(intervalId));
    }
    return;
  }

  // 多租户：单个调度器按 profile 扫描（含隐藏管理员），每 profile 独立防重叠标志
  const runtimeKey = (runtime) => (runtime.isLegacy ? '__legacy__' : runtime.id);
  const activeRuntimes = () => {
    const list = [ctx.legacyProfile];
    for (const runtime of ctx.profiles.values()) {
      if (!runtime.disabled) list.push(runtime);
    }
    return list;
  };

  const warmedIds = new Set();
  let warmupScanRunning = false;
  const warmupPending = async () => {
    if (!enableWarmup || warmupScanRunning) return;
    warmupScanRunning = true;
    try {
      for (const runtime of activeRuntimes()) {
        const key = runtimeKey(runtime);
        if (warmedIds.has(key)) continue;
        if (runtime.profileMode && runtime.configState.loadError) {
          warmedIds.add(key);
          continue;
        }
        const cfg = await getOrReloadConfig(ctx, runtime);
        warmedIds.add(key);
        if (!Array.isArray(cfg.subscriptions) || cfg.subscriptions.length === 0) continue;
        // 单个 profile 预热失败不影响其余 profile，且不阻塞后续扫描
        runGuardedBackgroundRefresh(ctx, 'Warmup', '🔥 服务已启动，后台预热订阅快照', runtime).catch(() => {});
      }
    } finally {
      warmupScanRunning = false;
    }
  };

  const runCronScan = () => {
    const message = `⏰ 触发后台定时更新（每 ${formatDuration(autoRefreshIntervalSec * 1000)}）`;
    for (const runtime of activeRuntimes()) {
      runGuardedBackgroundRefresh(ctx, 'Cron', message, runtime).catch(() => {});
    }
  };

  setImmediate(() => { warmupPending(); });
  if (autoRefreshIntervalSec > 0) {
    serverLogger.info(`⏰ 已启用后台自动轮询（每 ${formatDuration(autoRefreshIntervalSec * 1000)} 回源一次）`);
    const intervalId = setInterval(() => {
      warmupPending().finally(() => runCronScan());
    }, autoRefreshIntervalSec * 1000);
    intervalId.unref?.();
    server.on('close', () => clearInterval(intervalId));
  }
}

module.exports = {
  attachGracefulShutdown,
  registerShutdownSignals,
  logListenSecurityPosture,
  scheduleBackgroundTasks
};
