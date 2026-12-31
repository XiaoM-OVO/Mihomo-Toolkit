/**
 * -----------------------------------------------------------------------------
 * Target: HTTP 订阅转换与策略构建服务端
 * -----------------------------------------------------------------------------
 * 职责：服务启动与上下文装配；实现按职责拆分到同目录子模块。
 * 公共导出与原始路径入口保持兼容。
 */

'use strict';

const http = require('http');
const path = require('path');
const { resolveProfilesDir, loadRegistry } = require('../../config/profiles');
const { DEFAULT_REQUEST_LIMITS } = require('../../io/limits');
const { createRepeatGate } = require('../../core/logger');
const { hardenRemoteConfig } = require('../../core/security/remote-config');
const pkg = require('../../../package.json');
const {
  isLoopbackHost,
  safeTokenEqual,
  getClientIp,
  resolveClientIp,
  isHostAllowed,
  resolveRequestHosts,
  mapCacheStatusToHeader
} = require('./http-utils');
const {
  createBuildHealthSnapshot,
  createProfileRuntime,
  applyRegistryState
} = require('./profile-runtime');
const { loadInitialConfigState, createServerLogger } = require('./config-state');
const { createRequestHandler } = require('./request-handler');
const {
  attachGracefulShutdown,
  registerShutdownSignals,
  logListenSecurityPosture,
  scheduleBackgroundTasks
} = require('./lifecycle');

function startServer(options = {}) {
  const PORT = options.port !== undefined ? options.port : (process.env.PORT || 3000);
  // 默认仅监听回环：常驻服务承载「可发起外部请求 + 可读取本地订阅文件」的能力，
  // 默认暴露到全网卡会让局域网/公网直接获得一个开放订阅中继。
  const HOST = options.host || process.env.HOST || '127.0.0.1';
  const CONFIG_PATH = options.configPath || process.env.CONFIG_PATH || path.resolve(process.cwd(), 'config.yaml');

  // 启动阶段配置即损坏时 loadInitialConfigState fail-closed 抛出，拒绝带病启动
  const { localConfig, lastConfigMtime } = loadInitialConfigState(options, CONFIG_PATH);
  const serverLogger = createServerLogger(options, localConfig);

  // 多租户账号登记表：registry.yaml 存在则启用；解析失败拒绝启动（fail-closed）
  const profilesDir = resolveProfilesDir({ profilesDir: options.profilesDir, env: process.env });
  let initialRegistry;
  try {
    initialRegistry = loadRegistry(profilesDir);
  } catch (err) {
    serverLogger.error(`❌ 账号登记表无法加载：${path.join(profilesDir, 'registry.yaml')}：${err.message}`);
    throw err;
  }

  // 最近一次构建的订阅健康快照：供 /healthz 输出订阅连通度（避免暴露逐条 URL 明文与错误细节）
  const buildHealth = createBuildHealthSnapshot();
  const configState = { localConfig, lastConfigMtime, reloadFlight: null };
  const legacyProfile = createProfileRuntime({
    id: '__legacy__',
    name: 'legacy-admin',
    role: 'admin',
    isLegacy: true,
    profileMode: false,
    configPath: CONFIG_PATH,
    configState,
    buildHealth,
    lastRefreshTimes: new Map(),
    limits: {
      maxConcurrentBuilds: Number(localConfig.maxConcurrentBuilds) > 0 ? Number(localConfig.maxConcurrentBuilds) : 8,
      maxSubscriptions: DEFAULT_REQUEST_LIMITS.maxSubscriptionUrls
    }
  });

  // 各阶段共享的设置通道：启动期不可变项 + 显式可变运行态（configState / runtime）
  const ctx = {
    options,
    port: PORT,
    host: HOST,
    configPath: CONFIG_PATH,
    boundLoopback: isLoopbackHost(HOST),
    authTokenAtStartup: process.env.AUTH_TOKEN || localConfig.authToken || '',
    maxConcurrentBuilds: Number(localConfig.maxConcurrentBuilds) > 0 ? Number(localConfig.maxConcurrentBuilds) : 8,
    serverLogger,
    // 配置热重载状态：localConfig / lastConfigMtime / reloadFlight 由 getOrReloadConfig 维护
    configState,
    // 请求运行态：并发构建计数、访问日志序号、关停与后台刷新标志
    runtime: {
      activeBuilds: 0,
      requestSeq: 0,
      isShuttingDown: false,
      isBackgroundRefreshing: false,
      isBackgroundRefreshingByProfile: new Map()
    },
    buildHealth,
    // 刷新冷却键：refreshKey -> 上次强制刷新时间
    lastRefreshTimes: legacyProfile.lastRefreshTimes,
    // 隐藏管理员（旧 authToken）运行态 + 多租户 profile / token 哈希索引
    legacyProfile,
    profiles: new Map(),
    tokenIndex: new Map(),
    // /manage 会话与限速/临界区运行态（仅 registry 启用时可访问）
    sessions: new Map(),
    manageRuntime: {
      loginFailures: new Map(),
      writeBuckets: new Map(),
      profileLocks: new Map()
    },
    registry: {
      enabled: initialRegistry.exists,
      dir: profilesDir,
      path: path.join(profilesDir, 'registry.yaml'),
      appliedMtime: 0,
      appliedSignature: null,
      missingLogged: false
    },
    overloadAuditGate: createRepeatGate(50)
  };

  if (ctx.registry.enabled) {
    applyRegistryState(ctx, initialRegistry);
    serverLogger.info(`👥 多租户模式已启用（${ctx.profiles.size} 个 profile · ${ctx.registry.path}）`);
  }

  const server = http.createServer(createRequestHandler(ctx));
  attachGracefulShutdown(server, ctx);
  registerShutdownSignals(server, ctx, options);

  server.listen(PORT, HOST, () => {
    serverLogger.info(`🚀 Mihomo-Toolkit v${pkg.version} 服务已就绪，监听 http://${HOST}:${PORT}`);
    if (!ctx.boundLoopback) {
      logListenSecurityPosture(ctx);
    }
    scheduleBackgroundTasks(server, ctx);
  });

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  startServer,
  hardenRemoteConfig,
  isLoopbackHost,
  safeTokenEqual,
  getClientIp,
  resolveClientIp,
  isHostAllowed,
  resolveRequestHosts,
  mapCacheStatusToHeader
};
