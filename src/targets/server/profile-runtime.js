/**
 * -----------------------------------------------------------------------------
 * Target: profile 运行时与账号登记表装载
 * -----------------------------------------------------------------------------
 * 职责：每 profile 运行态（独立流水线缓存 / 弹性策略上下文 / 健康快照）创建、
 * registry 热重载与 token 索引重建。
 */

'use strict';

const fs = require('fs');
const { createIsolatedPipelineRuntime } = require('../../pipeline/engine');
const { createResidentResilienceContext } = require('../../pipeline/resilience');
const { SubStaleCacheMap } = require('../../io/fetcher');
const { DEFAULT_REQUEST_LIMITS } = require('../../io/limits');
const {
  PROFILE_CACHE_MAX_ENTRIES,
  DEFAULT_PROFILE_LIMITS,
  loadRegistry,
  parseProfileConfigContent,
  getFileSignature
} = require('../../config/profiles');

/** 创建空的构建健康快照容器（每 profile 一份，避免跨租户泄露订阅健康信息） */
function createBuildHealthSnapshot() {
  return {
    lastBuildAt: 0,
    lastBuildOk: false,
    hasFailedSub: false,
    hasTerminalFailure: false,
    degraded: false,
    usableSubCount: 0,
    failedSubCount: 0,
    staleSubCount: 0,
    // 仅保留订阅标识用于交付期降级提示，绝不携带 URL
    failedTags: [],
    staleTags: []
  };
}

/** 创建每 profile 运行时对象；legacy 隐藏管理员共享 root 配置/缓存/全局运行态 */
function createProfileRuntime(options = {}) {
  const isLegacy = options.isLegacy === true;
  const runtime = {
    id: options.id,
    name: options.name || options.id,
    role: options.role || 'user',
    disabled: options.disabled === true,
    isLegacy,
    profileMode: options.profileMode === true,
    configPath: options.configPath,
    configState: options.configState,
    buildHealth: options.buildHealth,
    lastRefreshTimes: options.lastRefreshTimes,
    activeBuilds: 0,
    backgroundRefreshing: false,
    limits: options.limits || {
      maxConcurrentBuilds: DEFAULT_PROFILE_LIMITS.maxConcurrentBuilds,
      maxSubscriptions: DEFAULT_PROFILE_LIMITS.maxSubscriptions
    },
    pipelineRuntime: null,
    resilience: null
  };
  if (!isLegacy) {
    runtime.profileMode = true;
    runtime.pipelineRuntime = createIsolatedPipelineRuntime({
      profileId: runtime.id,
      maxEntries: options.cacheEntries || PROFILE_CACHE_MAX_ENTRIES
    });
    runtime.resilience = createResidentResilienceContext({
      staleCache: new SubStaleCacheMap(),
      failureBackoff: new Map()
    });
  }
  return runtime;
}

/** 每 profile 有效订阅上限 = min(profile 配额, 服务端 security.maxSubscriptionUrls) */
function effectiveProfileMaxSubscriptions(ctx, runtime) {
  const serverSecurity = (ctx.configState && ctx.configState.localConfig && ctx.configState.localConfig.security) || {};
  const serverMax = Number(serverSecurity.maxSubscriptionUrls) > 0
    ? Number(serverSecurity.maxSubscriptionUrls)
    : DEFAULT_REQUEST_LIMITS.maxSubscriptionUrls;
  const profileMax = runtime && runtime.limits && Number(runtime.limits.maxSubscriptions) > 0
    ? Number(runtime.limits.maxSubscriptions)
    : serverMax;
  return Math.min(profileMax, serverMax);
}

/** 启动期装载某个 registry profile 的用户层配置（fail-closed：错误仅拒绝该 profile） */
function loadInitialProfileConfigState(ctx, runtime) {
  if (!fs.existsSync(runtime.configPath)) {
    const err = new Error(`profile 配置文件不存在：${runtime.configPath}`);
    ctx.serverLogger.error(`❌ profile「${runtime.id}」配置不存在，已拒绝加载：${err.message}`);
    return { localConfig: {}, lastConfigMtime: 0, lastConfigSignature: null, loadError: err, reloadFlight: null };
  }
  let stat;
  try {
    stat = fs.statSync(runtime.configPath);
  } catch (err) {
    ctx.serverLogger.error(`❌ profile「${runtime.id}」配置无法读取：${err.message}`);
    return { localConfig: {}, lastConfigMtime: 0, lastConfigSignature: null, loadError: err, reloadFlight: null };
  }
  const signature = getFileSignature(stat);
  try {
    const raw = fs.readFileSync(runtime.configPath, 'utf-8');
    const localConfig = parseProfileConfigContent(raw, {
      maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
    });
    return { localConfig, lastConfigMtime: stat.mtimeMs, lastConfigSignature: signature, loadError: null, reloadFlight: null };
  } catch (err) {
    ctx.serverLogger.error(`❌ profile「${runtime.id}」配置无效，已拒绝加载：${err.message}`);
    return { localConfig: {}, lastConfigMtime: stat.mtimeMs, lastConfigSignature: signature, loadError: err, reloadFlight: null };
  }
}

/** 将 registry 条目同步为 ProfileRuntime（保留同 id 同路径 profile 的缓存/健康/单飞状态） */
function buildRegistryProfileRuntime(ctx, entry) {
  const existing = ctx.profiles.get(entry.id);
  if (existing && existing.profileMode && existing.configPath === entry.configPath) {
    existing.name = entry.name;
    existing.role = entry.role;
    existing.disabled = entry.disabled;
    existing.limits = { ...entry.limits };
    existing.tokenHash = entry.tokenHash;
    return existing;
  }
  const runtime = createProfileRuntime({
    id: entry.id,
    name: entry.name,
    role: entry.role,
    disabled: entry.disabled,
    profileMode: true,
    configPath: entry.configPath,
    configState: { localConfig: {}, lastConfigMtime: 0, lastConfigSignature: null, loadError: null, reloadFlight: null },
    buildHealth: createBuildHealthSnapshot(),
    lastRefreshTimes: new Map(),
    limits: { ...entry.limits }
  });
  runtime.tokenHash = entry.tokenHash;
  runtime.configState = loadInitialProfileConfigState(ctx, runtime);
  return runtime;
}

/**
 * 应用已加载的 registry：重建 profiles / tokenIndex（tokenHash -> ProfileRuntime）。
 * 被移除的 profile 从索引中摘除（其 token 立即失效）；同 id 的保留运行态。
 */
function applyRegistryState(ctx, loaded) {
  const nextProfiles = new Map();
  const nextTokenIndex = new Map();
  for (const entry of loaded.entries) {
    const runtime = buildRegistryProfileRuntime(ctx, entry);
    nextProfiles.set(entry.id, runtime);
    if (entry.tokenHash) {
      nextTokenIndex.set(entry.tokenHash, runtime);
    }
  }
  ctx.profiles = nextProfiles;
  ctx.tokenIndex = nextTokenIndex;
  ctx.registry.dir = loaded.profilesDir;
  ctx.registry.appliedMtime = loaded.mtimeMs;
  try {
    ctx.registry.appliedSignature = getFileSignature(fs.statSync(ctx.registry.path));
  } catch (_) {
    ctx.registry.appliedSignature = null;
  }
}

/**
 * registry 热重载：每次请求前低成本 stat，mtime 变化则重新解析并重建 token 索引。
 * 解析失败保留上一份有效 registry 并记录错误（fail-closed，避免改坏文件后全部放行/失效）。
 */
function reloadRegistryIfChanged(ctx) {
  if (!ctx.registry.enabled) return;
  let stat;
  try {
    stat = fs.statSync(ctx.registry.path);
    ctx.registry.missingLogged = false;
  } catch {
    if (!ctx.registry.missingLogged) {
      ctx.registry.missingLogged = true;
      ctx.serverLogger.error('❌ registry 文件被移动或删除（保留上一份有效登记表）');
    }
    return;
  }
  const signature = getFileSignature(stat);
  if (
    ctx.registry.appliedSignature !== undefined && ctx.registry.appliedSignature !== null
      ? signature === ctx.registry.appliedSignature
      : stat.mtimeMs === ctx.registry.appliedMtime
  ) return;
  try {
    const loaded = loadRegistry(ctx.registry.dir);
    if (!loaded.exists) {
      ctx.serverLogger.error('❌ registry 文件被移动或删除（保留上一份有效登记表）');
      ctx.registry.appliedMtime = stat.mtimeMs;
      ctx.registry.appliedSignature = signature;
      return;
    }
    applyRegistryState(ctx, loaded);
    ctx.serverLogger.info(`🔄 账号登记表已热重载（${ctx.profiles.size} 个 profile）`);
  } catch (err) {
    ctx.registry.appliedMtime = stat.mtimeMs;
    ctx.registry.appliedSignature = signature;
    ctx.serverLogger.error(`❌ 账号登记表热重载失败（保留上一份有效登记表）：${err.message}`);
  }
}

module.exports = {
  createBuildHealthSnapshot,
  createProfileRuntime,
  effectiveProfileMaxSubscriptions,
  loadInitialProfileConfigState,
  buildRegistryProfileRuntime,
  applyRegistryState,
  reloadRegistryIfChanged
};
