/**
 * -----------------------------------------------------------------------------
 * Target: HTTP 订阅转换与策略构建服务端
 * -----------------------------------------------------------------------------
 */

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('yaml');
const {
  buildProfile,
  normalizeOutputMode,
  getProfileCacheStats,
  createIsolatedPipelineRuntime
} = require('../pipeline/engine');
const { createLogger, createRepeatGate, formatDuration } = require('../core/logger');
const { safeFetchText, SubStaleCacheMap } = require('../io/fetcher');
const { createResidentResilienceContext } = require('../pipeline/resilience');
const { isAllowedUrlAsync, redactUrl } = require('../io/ssrf');
const { validateRequestLimits, DEFAULT_REQUEST_LIMITS } = require('../io/limits');
const { hardenRemoteConfig } = require('../core/security/remote-config');
const { absolutizeMountPaths } = require('../config/mounts');
const { resolveUaVariantPatterns, matchUaVariant } = require('../config/ua-variant');
const { UA_OS_PARAM_VALUES, UA_OS_PARAM_TO_OSTYPE, UA_VARIANT_OS } = require('../data/ua-variants');
const { expandIncludes } = require('../config/include');
const {
  PROFILE_CACHE_MAX_ENTRIES,
  DEFAULT_PROFILE_LIMITS,
  resolveProfilesDir,
  loadRegistry,
  parseProfileConfigContent,
  hashToken,
  getFileSignature
} = require('../config/profiles');
const { handleManageRequest } = require('./manage');
const { normalizeSubDomains, normalizeProxyRules, isTrustedProxy, maskIpForLog } = require('../infra/ip');
const { renderDelivery } = require('../strategy/delivery-overlay');
const { chineseConvert } = require('../core/chinese-sync');
const pkg = require('../../package.json');

// 远程配置审计去重：按「配置来源 URL + 同一组被忽略字段」隔离计数；
// 加固与剥离行为始终执行，去重只影响日志级别。
const remoteConfigAuditGate = createRepeatGate(100);
// UA 匹配表告警去重：同一告警文案只完整输出一次，重复出现降级为计数提示
const uaPatternAuditGate = createRepeatGate(100);

/**
 * 把订阅标识编码为安全的响应头值。
 * 标识来自用户配置，可能含非 ASCII / 逗号 / 换行；统一 URI 编码后再拼接，
 * 既避免非法请求头导致 http 抛错，也避免分隔符注入。
 */
function encodeDeliveryTags(tags) {
  const encoded = Array.from(new Set(
    (Array.isArray(tags) ? tags : [])
      .filter(t => typeof t === 'string' && t.trim())
      .map(t => encodeURIComponent(t.trim()))
  ));
  const result = [];
  let length = 0;
  for (const tag of encoded) {
    const nextLen = length + (result.length > 0 ? 1 : 0) + tag.length;
    if (nextLen > 256) break;
    result.push(tag);
    length = nextLen;
  }
  return result.join(',');
}

/** 回环地址判定（仅这些地址可视为「本机可信接入」） */
function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || h.startsWith('127.');
}

/** 恒定时间字符串比较，避免 Token 被逐字节时序探测 */
function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ab.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

/**
 * 将引擎通知的缓存状态归一化为标准的 HTTP X-Cache 响应头值
 * @param {string} status 引擎通知的状态 (fresh | stale | miss | force | bypass)
 * @returns {string} HTTP X-Cache 响应头取值
 */
function mapCacheStatusToHeader(status) {
  switch (status) {
    case 'fresh': return 'HIT';
    case 'stale': return 'STALE';
    case 'miss':  return 'MISS';
    case 'force':
    case 'bypass':
    default:
      return 'BYPASS';
  }
}

/** 提取客户端真实 IP（优先读取反向代理投递的 X-Forwarded-For / X-Real-IP） */
function getClientIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  const realIp = req.headers && req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  const raw = req.socket?.remoteAddress || '';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  return raw || '127.0.0.1';
}

/** 归一化 socket 地址/IP 片段：仅接受合法 IP，丢弃 "unknown" 等无效值 */
function normalizeSocketAddress(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const mapped = text.startsWith('::ffff:') ? text.slice(7) : text;
  return net.isIP(mapped) ? mapped : '';
}

/**
 * 解析请求的真实来源 IP（带反代信任边界）。
 *
 * X-Forwarded-For / X-Real-IP 属于客户端可伪造的头，只有当「直连 socket 地址」本身
 * 命中 trustedProxies 时才会被采信；否则一律使用直连地址，避免日志与后续限流被伪造。
 * 采信时从右向左跳过受信代理，返回第一个不可信地址（即最接近真实客户端的节点）。
 *
 * @param {object} req
 * @param {string[]} [trustedProxies] 已归一化的受信代理规则（见 normalizeProxyRules）
 * @returns {string}
 */
function resolveClientIp(req, trustedProxies = []) {
  const rules = Array.isArray(trustedProxies) ? trustedProxies : [];
  const direct = normalizeSocketAddress(req.socket?.remoteAddress) || '127.0.0.1';
  if (rules.length === 0 || !isTrustedProxy(direct, rules)) return direct;

  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const hops = xff.split(',').map(part => normalizeSocketAddress(part)).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (isTrustedProxy(hops[i], rules)) continue;
      return hops[i];
    }
  }

  const realIp = normalizeSocketAddress(req.headers && req.headers['x-real-ip']);
  if (realIp && !isTrustedProxy(realIp, rules)) return realIp;

  return direct;
}

/** 提取客户端请求的目标 Host（仅依据经过反向代理绑定的标准 Host 请求头，防止外部通过 X-Forwarded-Host 伪造投毒） */
function getRequestHost(req) {
  const host = req.headers && req.headers['host'];
  if (typeof host === 'string' && host.trim()) {
    return host.trim();
  }
  return null;
}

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

/** 通配规则（`*.` / `+.`）按 DOMAIN-SUFFIX 语义匹配：含裸域与任意级子域 */
function hostMatchesAllowedHost(host, rule) {
  if (!host || !rule) return false;
  const h = String(host).trim().toLowerCase();
  const r = String(rule).trim().toLowerCase();
  if (!h || !r) return false;
  if (r.startsWith('*.') || r.startsWith('+.')) {
    const suffix = r.slice(2);
    return h === suffix || h.endsWith(`.${suffix}`);
  }
  return h === r;
}

/** 判定单个主机名是否命中白名单 */
function isHostAllowed(host, allowedHosts) {
  return Array.isArray(allowedHosts) && allowedHosts.some(rule => hostMatchesAllowedHost(host, rule));
}

 /**
 * 解析本次请求可信的 Host 派生 subDomain。
 *
 * 信任层级（从高到低）：
 *   1. 配置了 allowedHosts → 仅命中白名单的 Host；
 *   2. 已通过 authToken 鉴权 → 请求方是持票人，允许自动嗅探 Host（保持原有直连规则自适应）；
 *   3. 监听回环地址 → 本机请求视为可信；
 *   4. 其余（非回环监听 + 未鉴权）→ 一律忽略，fail-closed 防缓存投毒。
 *
 * @param {object} params
 * @param {string|null} params.rawHost 原始 Host 请求头
 * @param {string[]} [params.allowedHosts] 已归一化的白名单规则
 * @param {boolean} [params.boundLoopback] 服务是否监听回环地址
 * @param {boolean} [params.authenticated] 本次请求是否已通过 authToken 鉴权
 * @returns {{ hosts: string[], rejected: string[], reason: string|null }}
 *   reason='not-allowed' 表示命中白名单拒绝；'untrusted-host' 表示非回环监听且请求未鉴权、未配置白名单
 */
function resolveRequestHosts({ rawHost, allowedHosts = [], boundLoopback = true, authenticated = false }) {
  const candidates = normalizeSubDomains(rawHost).sort();
  if (candidates.length === 0) return { hosts: [], rejected: [], reason: null };
  if (allowedHosts.length > 0) {
    const hosts = candidates.filter(h => isHostAllowed(h, allowedHosts));
    const rejected = candidates.filter(h => !isHostAllowed(h, allowedHosts));
    return { hosts, rejected, reason: rejected.length > 0 ? 'not-allowed' : null };
  }
  if (!boundLoopback && !authenticated) {
    return { hosts: [], rejected: candidates, reason: 'untrusted-host' };
  }
  return { hosts: candidates, rejected: [], reason: null };
}

// ─── 配置装载与热重载 ──────────────────────────────────────────────────────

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

/** 解析并展开配置内容（legacy / 根配置：允许 mounts + include） */
function parseConfigContent(content, configPath) {
  const parsed = (configPath.endsWith('.yaml') || configPath.endsWith('.yml'))
    ? (yaml.parse(content) || {})
    : JSON.parse(content);
  const absolutized = absolutizeMountPaths(parsed, path.dirname(configPath));
  return expandIncludes(absolutized, path.dirname(configPath));
}

/**
 * 读取本地配置文件。
 *
 * 两点与旧行为不同：
 *   1. 外挂配置路径（servicesConfigFile 等）以**配置文件所在目录**为基准转绝对路径，
 *      否则服务从别的工作目录启动时相对路径会静默失效；
 *   2. 解析失败**抛出**，由调用方决定是致命（启动）还是保住上一份有效配置（热重载），
 *      不再用 `catch (e) {}` 把错误吞掉。
 */
function readLocalConfig(configPath) {
  if (!fs.existsSync(configPath)) return {};
  const content = fs.readFileSync(configPath, 'utf-8');
  return parseConfigContent(content, configPath);
}

/**
 * 装载启动期配置快照；启动阶段配置即损坏时 fail-closed，直接拒绝带病启动（抛出）。
 *
 * @returns {{ localConfig: object, lastConfigMtime: number }}
 */
function loadInitialConfigState(options, configPath) {
  if (!fs.existsSync(configPath)) return { localConfig: {}, lastConfigMtime: 0 };
  try {
    const stat = fs.statSync(configPath);
    const localConfig = readLocalConfig(configPath);
    return { localConfig, lastConfigMtime: stat.mtimeMs };
  } catch (e) {
    const message = `❌ 配置文件无法解析：${configPath}：${e.message}`;
    if (options.logger && typeof options.logger.error === 'function') {
      options.logger.error(message);
    } else {
      console.error(message);
    }
    throw e;
  }
}

/**
 * 创建服务日志器：注入的 options.logger（须支持 child）优先，否则按
 * 测试环境静音约定与 debug / silent / logLevel 开关、环境变量推导日志级别。
 */
function createServerLogger(options, localConfig) {
  const isTest = (
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    (Array.isArray(process.execArgv) && process.execArgv.some(arg => typeof arg === 'string' && arg.startsWith('--test')))
  );
  const envLogLevel = process.env.LOG_LEVEL || (process.env.DEBUG ? 'debug' : '');
  const defaultLogLevel = (isTest && !envLogLevel) ? 'silent' : 'info';

  return (options.logger && typeof options.logger.child === 'function')
    ? options.logger
    : createLogger({
        tag: 'Server',
        level: options.debug
          ? 'debug'
          : (options.silent
              ? 'silent'
              : (options.logLevel || localConfig.logLevel || envLogLevel || defaultLogLevel))
      });
}

/**
 * 安全获取或热重载配置文件（读写 ctx.configState：localConfig / lastConfigMtime / reloadFlight）。
 * 包含：
 * 1. 单飞并发控制 (Single-flight)：并发请求共享重载 Promise，避免重复读盘与解析；
 * 2. 防抖与写盘中间态容错：对 0 字节、未写完的内容进行微小延迟重试 (最多 2 次，每次 60ms)；
 * 3. 稳健降级：重试耗尽后若依然无法解析，保留上一份正常配置并记录错误日志。
 *
 * @returns {Promise<object>} 当前生效的配置对象（即 ctx.configState.localConfig）
 */
async function getOrReloadConfig(ctx, runtime = null) {
  if (runtime && runtime.profileMode) {
    return getOrReloadProfileConfig(ctx, runtime);
  }
  const { configPath, configState, serverLogger } = ctx;
  if (!fs.existsSync(configPath)) {
    return configState.localConfig;
  }

  let stat;
  try {
    stat = await fs.promises.stat(configPath);
  } catch {
    return configState.localConfig;
  }

  if (stat.mtimeMs === configState.lastConfigMtime) {
    return configState.localConfig;
  }

  if (configState.reloadFlight) {
    return configState.reloadFlight;
  }

  configState.reloadFlight = (async () => {
    const MAX_RETRIES = 2;
    const RETRY_DELAY_MS = 60;
    let lastErr = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const statNow = await fs.promises.stat(configPath);
        // 0 字节防抖：若原配置非空但当前文件大小为 0，大概率是编辑器清空重写阶段
        if (statNow.size === 0 && configState.localConfig && Object.keys(configState.localConfig).length > 0) {
          throw new Error('配置文件大小为 0 字节 (疑似编辑器正在写入中)');
        }

        const raw = await fs.promises.readFile(configPath, 'utf-8');
        if (!raw.trim() && configState.localConfig && Object.keys(configState.localConfig).length > 0) {
          throw new Error('配置文件内容为空 (疑似未写完)');
        }

        const parsed = parseConfigContent(raw, configPath);

        // 结构完整性防御：如果原配置包含 subscriptions，但解析结果完全无 subscriptions 且文件极短
        if (Array.isArray(configState.localConfig.subscriptions) && configState.localConfig.subscriptions.length > 0 &&
            (!parsed.subscriptions || (Array.isArray(parsed.subscriptions) && parsed.subscriptions.length === 0 && statNow.size < 60))) {
          if (attempt < MAX_RETRIES) {
            throw new Error('配置文件 subscriptions 结构疑似未写完');
          }
        }

        configState.localConfig = parsed;
        configState.lastConfigMtime = statNow.mtimeMs;
        serverLogger.info('🔄 配置文件变动，已平滑重载');
        return configState.localConfig;
      } catch (err) {
        lastErr = err;
        if (attempt < MAX_RETRIES) {
          await new Promise(r => { setTimeout(r, RETRY_DELAY_MS); });
        }
      }
    }

    // 重试耗尽后仍无法正常解析：更新 mtime 避免后续每个请求都反复进入重试延时
    try {
      const fallbackStat = await fs.promises.stat(configPath);
      configState.lastConfigMtime = fallbackStat.mtimeMs;
    } catch (_) {}

    serverLogger.error(`❌ 配置文件热重载失败（保留上一份有效配置）：${lastErr?.message || lastErr}`);
    return configState.localConfig;
  })().finally(() => {
    configState.reloadFlight = null;
  });

  return configState.reloadFlight;
}

/**
 * profile 用户层配置热重载（不展开 include / 不解析挂载，仅做 scope 白名单校验）。
 * 与根配置相同的单飞 / 0 字节防抖 / 失败保底语义；错误日志带 profile id。
 */
async function getOrReloadProfileConfig(ctx, runtime) {
  const { configPath } = runtime;
  const configState = runtime.configState;
  if (!fs.existsSync(configPath)) {
    return configState.localConfig;
  }
  let stat;
  try {
    stat = await fs.promises.stat(configPath);
  } catch {
    return configState.localConfig;
  }
  const currentSignature = getFileSignature(stat);
  if (
    configState.lastConfigSignature !== undefined && configState.lastConfigSignature !== null
      ? currentSignature === configState.lastConfigSignature
      : stat.mtimeMs === configState.lastConfigMtime
  ) {
    return configState.localConfig;
  }
  if (configState.reloadFlight) {
    return configState.reloadFlight;
  }

  configState.reloadFlight = (async () => {
    const MAX_RETRIES = 2;
    const RETRY_DELAY_MS = 60;
    let lastErr = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const statNow = await fs.promises.stat(configPath);
        if (statNow.size === 0 && configState.localConfig && Object.keys(configState.localConfig).length > 0) {
          throw new Error('配置文件大小为 0 字节 (疑似编辑器正在写入中)');
        }
        const raw = await fs.promises.readFile(configPath, 'utf-8');
        if (!raw.trim() && configState.localConfig && Object.keys(configState.localConfig).length > 0) {
          throw new Error('配置文件内容为空 (疑似未写完)');
        }
        const parsed = parseProfileConfigContent(raw, {
          maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
        });
        configState.localConfig = parsed;
        configState.lastConfigMtime = statNow.mtimeMs;
        configState.lastConfigSignature = getFileSignature(statNow);
        configState.loadError = null;
        ctx.serverLogger.info(`🔄 profile「${runtime.id}」配置变动，已平滑重载`);
        return configState.localConfig;
      } catch (err) {
        lastErr = err;
        if (attempt < MAX_RETRIES) {
          await new Promise(r => { setTimeout(r, RETRY_DELAY_MS); });
        }
      }
    }
    try {
      const fallbackStat = await fs.promises.stat(configPath);
      configState.lastConfigMtime = fallbackStat.mtimeMs;
      configState.lastConfigSignature = getFileSignature(fallbackStat);
    } catch (_) {}
    ctx.serverLogger.error(`❌ profile「${runtime.id}」配置热重载失败（保留上一份有效配置）：${lastErr?.message || lastErr}`);
    return configState.localConfig;
  })().finally(() => {
    configState.reloadFlight = null;
  });
  return configState.reloadFlight;
}

// ─── 构建健康快照与后台刷新 ────────────────────────────────────────────────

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

// ─── 订阅请求处理阶段：熔断 / 鉴权 / 构建输入 / 变体 / Host / 冷却 ─────────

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

/**
 * 执行本轮 Profile 构建，并捕获引擎实际采用的缓存状态与产物健康元数据。
 * localOnly（本地配置构建）时把构建结果同步进服务级健康快照，
 * 供 /healthz 与后续请求的降级提示复用。
 *
 * @returns {Promise<{result: object, actualCacheStatus: string, servedMeta: object}>}
 */
async function runProfileBuild(ctx, { userConfig, outputMode, forceRefresh, debugMode, localOnly, runtime = null }) {
  const activeRuntime = runtime || ctx.legacyProfile;
  const isProfile = activeRuntime && activeRuntime.profileMode === true;
  const buildLogger = isProfile
    ? ctx.serverLogger.child(`Server:${activeRuntime.id}`)
    : ctx.serverLogger.child('Server');

  // 捕获引擎本次实际采用的缓存状态与产物健康元数据
  let actualCacheStatus = 'bypass';
  let servedMeta = { degraded: false, failedTags: [], staleTags: [] };
  const buildOptions = {
    production: true,
    debug: debugMode,
    mode: outputMode,
    forceRefresh,
    logger: buildLogger,
    onCacheStatus: (status, payload) => {
      actualCacheStatus = status;
      if (payload && typeof payload.degraded === 'boolean') {
        servedMeta = {
          degraded: payload.degraded,
          failedTags: Array.isArray(payload.failedTags) ? payload.failedTags : [],
          staleTags: Array.isArray(payload.staleTags) ? payload.staleTags : []
        };
      }
    },
    onBuildOutcome: (outcome) => {
      if (localOnly) {
        recordBuildHealth(activeRuntime.buildHealth, outcome);
      }
      if (outcome) {
        servedMeta = {
          degraded: outcome.degraded === true,
          failedTags: Array.isArray(outcome.failedTags) ? outcome.failedTags : [],
          staleTags: Array.isArray(outcome.staleTags) ? outcome.staleTags : []
        };
      }
    }
  };
  if (isProfile) {
    buildOptions.profileMode = true;
    buildOptions.pipelineRuntime = activeRuntime.pipelineRuntime;
    buildOptions.profileId = activeRuntime.id;
    if (activeRuntime.resilience) buildOptions.resilience = activeRuntime.resilience;
  }
  const result = await buildProfile(userConfig, buildOptions);
  return { result, actualCacheStatus, servedMeta };
}

/**
 * 交付期组装：在缓存产物（Host 无关）的克隆副本上叠加请求 Host 的直连规则 /
 * fake-ip-filter、简繁转换与「当前服务旧缓存」提示，并生成响应头。
 *
 * @returns {{yamlStr: string, headers: object}}
 */
function composeDeliveryResponse(ctx, { result, userConfig, outputMode, actualCacheStatus, servedMeta, localOnly, requestHosts, runtime = null }) {
  const activeRuntime = runtime || ctx.legacyProfile;
  const buildHealth = activeRuntime.buildHealth;
  const { userInfo } = result;
  let yamlStr = result.yamlStr;

  const effectiveFailedTags = Array.from(new Set([
    ...servedMeta.failedTags,
    ...(localOnly && !servedMeta.degraded ? buildHealth.failedTags : [])
  ]));
  const effectiveStaleTags = Array.from(new Set([
    ...servedMeta.staleTags,
    ...(localOnly && !servedMeta.degraded ? buildHealth.staleTags : [])
  ]));

  // 交付期叠加：请求 Host 的直连规则 / fake-ip-filter，以及「当前服务旧缓存」提示。
  // 缓存产物保持 Host 无关，叠加只发生在克隆副本上。
  if (outputMode === 'config') {
    const noticeTags = (localOnly && buildHealth.degraded && !servedMeta.degraded)
      ? [...buildHealth.failedTags, ...buildHealth.staleTags]
      : [];
    yamlStr = renderDelivery(result, {
      hosts: requestHosts,
      noticeTags,
      enableDashboard: userConfig.enableDashboard !== false,
      convertText: (userConfig.enableChineseConvert && chineseConvert.isAvailable())
        ? (userConfig.chineseConvertMode === 's2t' ? chineseConvert.toTraditional : chineseConvert.toSimplified)
        : null
    });
  }

  const isReport = outputMode === 'report';
  const headers = {
    'Content-Type': isReport ? 'application/json; charset=utf-8' : 'text/yaml; charset=utf-8',
    'Profile-Update-Interval': '24',
    'Profile-Web-Page-Url': 'https://github.com/XiaoM-OVO/Mihomo-Toolkit',
    'Server': `Mihomo-Toolkit/v${pkg.version}`,
    'X-Cache': mapCacheStatusToHeader(actualCacheStatus)
  };

  if (servedMeta.degraded || (localOnly && buildHealth.degraded)) {
    headers['X-Degraded'] = '1';
  }
  if (effectiveFailedTags.length > 0) {
    headers['X-Failed-Subs'] = encodeDeliveryTags(effectiveFailedTags);
  }
  if (effectiveStaleTags.length > 0) {
    headers['X-Stale-Subs'] = encodeDeliveryTags(effectiveStaleTags);
  }

  if (userInfo && (userInfo.total > 0 || userInfo.expire > 0)) {
    headers['Subscription-Userinfo'] = `upload=${userInfo.upload}; download=${userInfo.download}; total=${userInfo.total}; expire=${userInfo.expire}`;
  }

  return { yamlStr, headers };
}

// ─── HTTP 端点 ─────────────────────────────────────────────────────────────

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

/**
 * 订阅转换端点（/sub 与 /）主处理流程。
 * 阶段划分：访问日志配对注册 → 关停/并发过载熔断 → 鉴权 → 构建输入解析 →
 * 客户端变体 → Host 白名单 → 刷新冷却 → Profile 构建与交付组装。
 */
async function handleSubscriptionRequest(ctx, req, res, reqUrl) {
  const reqStartedAt = Date.now();
  // 请求访问日志序号：用于把「收到 / 完成」成对关联，避免并发请求日志交错后无法匹配
  const reqNo = ++ctx.runtime.requestSeq;
  const reqId = `#${String(reqNo % 10000).padStart(4, '0')}`;
  // writeHead 之后 res.getHeader 不可用，缓存状态需在响应前显式记录供结束行输出
  let responseCacheStatus = '';
  // 访问日志成对输出：请求行（鉴权通过后） + 结束行（状态码 · 耗时 · 缓存命中）
  res.on('finish', () => {
    const elapsedMs = Date.now() - reqStartedAt;
    const detail = `${res.statusCode} · ${elapsedMs}ms${responseCacheStatus ? ` · X-Cache=${responseCacheStatus}` : ''}`;
    if (res.statusCode >= 400) {
      // 失败原因已由对应分支单独记录，结束行仅作配对，避免重复刷屏
      ctx.serverLogger.debug(`📤 请求结束 ${reqId}：${detail}`);
    } else {
      ctx.serverLogger.info(`📤 请求完成 ${reqId}：${detail}`);
    }
  });

  if (ctx.runtime.isShuttingDown) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Connection': 'close' });
    res.end('Service Unavailable: server is shutting down.');
    return;
  }

  if (rejectIfOverloaded(ctx, req, res, reqId)) return;
  ctx.runtime.activeBuilds++;
  let countedProfileRuntime = null;
  try {
    // 热重载：registry 优先于鉴权（账号增删改即时生效），根配置持续维护服务端级策略
    reloadRegistryIfChanged(ctx);
    ctx.configState.localConfig = await getOrReloadConfig(ctx);

    const clientIp = resolveClientIp(req, normalizeProxyRules(ctx.configState.localConfig.trustedProxies));
    // 例行 INFO 日志只落盘脱敏地址；安全事件（WARN/ERROR）与 debug 仍用完整地址
    const clientIpForLog = maskIpForLog(clientIp);
    const userAgent = (req.headers && req.headers['user-agent']) || 'unknown';
    const safeUrl = describeRequestUrl(reqUrl);

    let activeRuntime = ctx.legacyProfile;
    let authenticated = false;
    if (ctx.registry.enabled) {
      // 多租户：始终要求凭据；哈希索引命中启用的 profile，旧 authToken 映射隐藏管理员
      activeRuntime = rejectUnauthorizedRegistryRequest(ctx, req, reqUrl, res, reqId, safeUrl, clientIp);
      if (!activeRuntime) return;
      authenticated = true;
    } else {
      const authToken = process.env.AUTH_TOKEN || ctx.configState.localConfig.authToken;
      if (authToken && rejectUnauthorizedRequest(ctx, req, reqUrl, res, reqId, safeUrl, clientIp, authToken)) return;
      authenticated = !!authToken;
    }

    // 每 profile 并发上限（隐藏管理员仅受全局上限约束，不重复设卡）
    if (activeRuntime.profileMode) {
      if (rejectIfProfileOverloaded(ctx, activeRuntime, req, res, reqId)) return;
      activeRuntime.activeBuilds++;
      countedProfileRuntime = activeRuntime;
    }

    // 鉴权通过后才输出请求行：未授权请求只保留一条拒绝日志，避免被扫描器刷屏
    ctx.serverLogger.info(`🌐 收到订阅请求 ${reqId}：${req.method} ${safeUrl}（来自 ${clientIpForLog}）`);
    if (ctx.configState.localConfig.logLevel === 'debug' || reqUrl.searchParams.has('debug')) {
      ctx.serverLogger.debug(`🔍 客户端信息 ${reqId}：${clientIp} · User-Agent: ${userAgent}`);
    }

    // 非 admin profile 的参数收窄：仅允许 ?os=（UA 变体），参数化入口一律 403
    if (ctx.registry.enabled && activeRuntime.role !== 'admin') {
      const restrictedParam = findRestrictedProfileParam(reqUrl);
      if (restrictedParam) {
        rejectProfileRestrictedParams(res, restrictedParam);
        return;
      }
    }

    // profile 用户层配置热重载 + fail-closed 拒绝坏配置 / 超配额
    if (activeRuntime.profileMode) {
      await getOrReloadProfileConfig(ctx, activeRuntime);
      if (activeRuntime.configState.loadError) {
        ctx.serverLogger.warn(`⚠️ profile「${activeRuntime.id}」配置无效，已拒绝请求 ${reqId}`);
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' });
        res.end('Service Unavailable: profile configuration is invalid. See server logs for details.');
        return;
      }
      const profileConfig = activeRuntime.configState.localConfig || {};
      if (Array.isArray(profileConfig.subscriptions) &&
          profileConfig.subscriptions.length > effectiveProfileMaxSubscriptions(ctx, activeRuntime)) {
        ctx.serverLogger.warn(`⚠️ profile「${activeRuntime.id}」订阅数超过生效配额，已拒绝请求 ${reqId}`);
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' });
        res.end('Service Unavailable: profile configuration is invalid. See server logs for details.');
        return;
      }
    }

    // 参数化请求属于「外部可控输入」入口：非回环监听且未鉴权时一律 fail-closed
    const enableUrlParams = ctx.configState.localConfig.enableUrlParams !== false;
    const paramsAllowed = enableUrlParams && (ctx.boundLoopback || authenticated);

    const configUrl = reqUrl.searchParams.get('config');
    const subUrls = reqUrl.searchParams.getAll('url');
    const configResolution = await resolveRequestUserConfig(ctx, res, configUrl, subUrls, {
      enableUrlParams,
      paramsAllowed,
      runtime: activeRuntime
    });
    if (configResolution.handled) return;
    let userConfig = configResolution.userConfig;

    const osResolution = resolveOsVariantPatch(ctx, res, reqUrl, {
      enableUrlParams,
      paramsAllowed,
      userAgent,
      clientIpForLog,
      runtime: activeRuntime
    });
    if (osResolution.handled) return;
    if (osResolution.osTypePatch !== null && osResolution.osTypePatch !== userConfig.osType) {
      userConfig = { ...userConfig, osType: osResolution.osTypePatch };
    }

    // 请求 Host 不进入构建输入，也不进入 L2 缓存键：
    // 缓存产物保持 Host 无关（cron / 预热 / 各客户端共享同一内容键），
    // Host 派生的直连规则与 fake-ip-filter 在交付期由 delivery-overlay 叠加。
    const requestHosts = resolveRequestHostPolicy(ctx, req, authenticated);

    const debugMode = reqUrl.searchParams.get('debug') === '1';
    const forceRefresh = resolveForceRefresh(ctx, reqUrl, configUrl, subUrls, clientIpForLog, activeRuntime);

    const modeResolution = resolveOutputMode(res, reqUrl.searchParams.get('mode') || userConfig.outputMode);
    if (modeResolution.handled) return;
    const outputMode = modeResolution.outputMode;

    const localOnly = !configUrl && subUrls.length === 0;
    const { result, actualCacheStatus, servedMeta } = await runProfileBuild(ctx, {
      userConfig,
      outputMode,
      forceRefresh,
      debugMode,
      localOnly,
      runtime: activeRuntime
    });

    const delivery = composeDeliveryResponse(ctx, {
      result,
      userConfig,
      outputMode,
      actualCacheStatus,
      servedMeta,
      localOnly,
      requestHosts,
      runtime: activeRuntime
    });
    responseCacheStatus = delivery.headers['X-Cache'];
    res.writeHead(200, delivery.headers);
    res.end(outputMode === 'report' && result.report ? JSON.stringify(result.report, null, 2) : delivery.yamlStr);
  } catch (err) {
    // 仅记录日志，不回显内部错误细节（避免泄漏本地路径、上游状态等实现信息）
    if (err && err.isBackoff) {
      // 退避期主动跳过请求，不是真实回源失败；响应语义保持不变
      ctx.serverLogger.warn(`⏳ 配置构建因订阅退避而跳过回源 ${reqId}：${err.message}`);
    } else {
      ctx.serverLogger.error(`❌ 配置构建异常 ${reqId}：${err.message}`);
    }
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Server Internal Error: profile build failed. See server logs for details.');
  } finally {
    ctx.runtime.activeBuilds--;
    if (countedProfileRuntime) countedProfileRuntime.activeBuilds--;
  }
}

/**
 * 创建 HTTP 请求分发器：
 *   /healthz · /ping → 探活；/sub · / → 订阅转换；其余 → 用法说明。
 */
function createRequestHandler(ctx) {
  return async (req, res) => {
    const reqUrl = new URL(req.url, `http://localhost:${ctx.port}`);
    const pathname = reqUrl.pathname;

    if (pathname === '/manage' || pathname.startsWith('/manage/')) {
      if (ctx.registry && ctx.registry.enabled) reloadRegistryIfChanged(ctx);
      await handleManageRequest(ctx, req, res, reqUrl);
      return;
    }

    if (pathname === '/healthz' || pathname === '/ping') {
      handleHealthCheck(ctx, req, res, reqUrl);
      return;
    }

    if (pathname === '/sub' || pathname === '/') {
      await handleSubscriptionRequest(ctx, req, res, reqUrl);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Mihomo-Toolkit v${pkg.version} Server is running.\n\nUsage:\n  /sub?url=<subscription_url>\n  /sub?config=<remote_config_url>\n`);
  };
}

// ─── 服务生命周期：平滑退出 / 信号 / 启动任务 ──────────────────────────────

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
