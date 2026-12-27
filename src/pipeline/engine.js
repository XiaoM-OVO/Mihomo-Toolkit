/**
 * -----------------------------------------------------------------------------
 * Mihomo-Toolkit: 全流程总调度引擎 (Workflow / Pipeline Engine)
 * -----------------------------------------------------------------------------
 * 职责：
 * 1. 唯一掌握流水线生命周期的总调度器
 * 2. 调度 IO 拉取 ➔ 调度 nodes 清洗 ➔ 根据交付目标 (Checkpoint) 截断刹车
 * 3. 内存级 Profile SWR 缓存状态机、Single-Flight 任务合并与时序代际保护
 */

const crypto = require('crypto');
const yaml = require('yaml');
const stableStringify = require('fast-json-stable-stringify');
const { runNodesPipeline } = require('./nodes');
const { runConfigPipeline } = require('./config');
const { buildAuditReport } = require('./report');
const { validateRequestLimits } = require('../io/limits');
const { profileCache, ProfileCache, normalizeCacheDurations } = require('../io/cache');
const { processSubscriptionSources, isSubEnabled } = require('./ingestion');
const { chineseConvert } = require('../core/chinese-sync');
const { computeMountDigest, absolutizeMountPaths } = require('../config/mounts');
const { expandIncludes } = require('../config/include');
const { assertProfileConfigSafe } = require('../config/profiles');
const dashboard = require('../strategy/dashboard');
const { createLogger } = require('../core/logger');
const { ICONS, TERMS } = require('../core/log-copy');
const { resolveResilienceContext } = require('./resilience');

/** 合法交付形态：仅这三种，非法值必须 fail-closed，不得静默回退 config */
const VALID_OUTPUT_MODES = Object.freeze(['config', 'nodes', 'report']);

/**
 * 归一化交付形态（大小写不敏感），非法值抛错。
 *
 * 非法 mode 若被静默当作 config，会既产出错误形态的产物、又作为独立键污染缓存；
 * 因此这里采用 fail-closed：调用方必须显式处理错误（HTTP 400 / CLI 退出）。
 * @param {string} [rawMode]
 * @returns {'config'|'nodes'|'report'}
 */
function normalizeOutputMode(rawMode) {
  const mode = String(rawMode || 'config').toLowerCase();
  if (!VALID_OUTPUT_MODES.includes(mode)) {
    const err = new Error(`Invalid output mode "${rawMode}" (expected one of: ${VALID_OUTPUT_MODES.join(', ')})`);
    err.code = 'INVALID_OUTPUT_MODE';
    throw err;
  }
  return mode;
}

/**
 * 判断当前是否处于自动化测试环境 (Node.js test runner 或 NODE_ENV=test)
 */
function isTestEnvironment() {
  return (
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    (Array.isArray(process.execArgv) && process.execArgv.some(arg => typeof arg === 'string' && arg.startsWith('--test')))
  );
}

/**
 * 安全提取异常的错误消息字符串，防止非 Error 对象（如 null, undefined, string, plain object）
 * 在读取 .message 时二次抛出 TypeError
 * @param {any} err
 * @returns {string}
 */
function safeErrorMessage(err) {
  if (err instanceof Error) {
    return err.message || String(err);
  }
  if (typeof err === 'string') {
    return err;
  }
  if (err && typeof err === 'object') {
    try {
      return err.message ? String(err.message) : JSON.stringify(err);
    } catch (_) {
      return String(err);
    }
  }
  return String(err);
}

/**
 * 缓存键结构版本号：键的组成方式发生不兼容变化时递增，避免历史条目被误命中。
 */
const CACHE_KEY_VERSION = 'v3';

/**
 * 计算构建产物缓存键 (纯函数)
 *
 * @param {object} [userConfig={}] 用户全局配置
 * @param {object} [options={}] CLI / 运行时选项
 * @returns {string|null} 定长哈希键；无法确定性序列化时返回 null（放弃缓存，宁可不缓存也不脏读）
 */
function getCacheKey(userConfig = {}, options = {}) {
  try {
    userConfig = userConfig || {};
    options = options || {};
    const rawMode = options.mode || userConfig.outputMode || 'config';
    const outputMode = normalizeOutputMode(rawMode);

    // 订阅清单：仅纳入生效订阅的完整描述
    const subs = (userConfig.subscriptions || []).filter(isSubEnabled);

    // 配置主体：剔除 subscriptions 与 outputMode
    const configRest = { ...userConfig };
    delete configRest.subscriptions;
    delete configRest.outputMode;

    const mounts = computeMountDigest(configRest);

    // 对 customServices 中可能出现的原生 RegExp 实例做字符串化归一，防止 fast-json-stable-stringify 序列化为 {} 产生碰撞
    if (configRest.customServices && typeof configRest.customServices === 'object') {
      const safeCustomServices = {};
      for (const [cat, sMap] of Object.entries(configRest.customServices)) {
        if (!sMap || typeof sMap !== 'object') continue;
        safeCustomServices[cat] = {};
        for (const [k, v] of Object.entries(sMap)) {
          if (v && typeof v === 'object') {
            safeCustomServices[cat][k] = {
              ...v,
              ...(v.reg instanceof RegExp ? { reg: v.reg.toString() } : {})
            };
          } else {
            safeCustomServices[cat][k] = v;
          }
        }
      }
      configRest.customServices = safeCustomServices;
    }

    const profileId = options.profileId === undefined || options.profileId === null
      ? null
      : String(options.profileId);
    const profileSegment = profileId === null ? 'legacy' : `p:${profileId}`;

    const canonical = stableStringify({
      v: CACHE_KEY_VERSION,
      profileId,
      outputMode,
      subs,
      mounts,
      config: configRest
    });
    if (!canonical) return null;

    const digest = crypto.createHash('sha256').update(canonical).digest('hex');
    return `profile:${CACHE_KEY_VERSION}:${profileSegment}:${digest}`;
  } catch {
    return null;
  }
}

// ─── Single-Flight 并发任务表 ────────────────────────────────────────────────
// 严格区分普通构建任务与强制构建任务：
// normalFlights: Map<cacheKey, Promise<object>>  普通构建单飞表
// forceFlights:  Map<cacheKey, Promise<object>>  强制穿透构建单飞表
// fetchOnlyFlights: Map<cacheKey, Promise<object>> 仅拉取原始快照（启动预热）单飞表
//   预热不组装产物，其结果不能交付给客户端请求；因此必须与上面两张表隔离，
//   否则客户端请求会误复用预热任务、拿到空产物。
const normalFlights = new Map();
const forceFlights = new Map();
const fetchOnlyFlights = new Map();

// ─── 后台刷新失败退避表 ──────────────────────────────────────────────────────
// revalidateBackoffs: Map<cacheKey, { until: number, failures: number }>
// 仅针对后台 Revalidate 构建任务（options.isRevalidating: true），当其未能发布新缓存时
// 记录退避，防止连续回源风暴。单订阅级失败退避由 IO 层独立维护。
const revalidateBackoffs = new Map();
const BACKOFF_MAX_ENTRIES = 200;
const INITIAL_BACKOFF_MS = 10000; // 首次失败退避 10 秒
const MAX_BACKOFF_MS = 60000;     // 最大退避 60 秒

function recordRevalidateFailure(cacheKey, backoffs = revalidateBackoffs) {
  if (!cacheKey) return;
  const now = Date.now();
  const prev = backoffs.get(cacheKey) || { failures: 0, until: 0 };
  const failures = prev.failures + 1;
  const delayMs = Math.min(INITIAL_BACKOFF_MS * Math.pow(2, failures - 1), MAX_BACKOFF_MS);
  
  if (backoffs.size >= BACKOFF_MAX_ENTRIES && !backoffs.has(cacheKey)) {
    const oldestKey = backoffs.keys().next().value;
    backoffs.delete(oldestKey);
  }

  // 严格 LRU 容量控制：更新前先删后插，确保最新访问/更新的键排在 Map 末尾
  backoffs.delete(cacheKey);
  backoffs.set(cacheKey, {
    failures,
    until: now + delayMs
  });
}

function clearRevalidateFailure(cacheKey, backoffs = revalidateBackoffs) {
  if (cacheKey) backoffs.delete(cacheKey);
}

function isInRevalidateBackoff(cacheKey, backoffs = revalidateBackoffs) {
  if (!cacheKey || !backoffs.has(cacheKey)) return false;
  const entry = backoffs.get(cacheKey);
  // 保留 entry 记录（保持 failures 累积计数），仅判定当前时间戳是否在退避期内
  return Date.now() < entry.until;
}

/**
 * 共享的全局（单租户兼容）流水线运行态：缓存、单飞任务表与后台刷新退避表。
 * 未配置多租户 registry 时所有构建共享这一份，行为与历史版本一致。
 */
const LEGACY_PIPELINE_RUNTIME = Object.freeze({
  profileId: null,
  cache: profileCache,
  normalFlights,
  forceFlights,
  fetchOnlyFlights,
  revalidateBackoffs
});

/**
 * 创建按 profile 隔离的流水线运行态：独立缓存实例（默认每 profile 16 条）、
 * 单飞任务表与后台刷新退避表，杜绝跨租户串缓存/串单飞/互相退避。
 * @param {{ profileId?: string|null, maxEntries?: number }} [options]
 */
function createIsolatedPipelineRuntime({ profileId = null, maxEntries = 16 } = {}) {
  return {
    profileId: profileId === undefined ? null : profileId,
    cache: new ProfileCache({ maxEntries }),
    normalFlights: new Map(),
    forceFlights: new Map(),
    fetchOnlyFlights: new Map(),
    revalidateBackoffs: new Map()
  };
}

/**
 * 从构建 options 解析本次使用的流水线运行态；未显式传入时回退全局单例（兼容路径）。
 * @param {object} [options]
 */
function resolvePipelineRuntime(options = {}) {
  const runtime = options && options.pipelineRuntime;
  if (runtime && runtime.cache && runtime.normalFlights && runtime.forceFlights && runtime.fetchOnlyFlights && runtime.revalidateBackoffs) {
    return runtime;
  }
  return LEGACY_PIPELINE_RUNTIME;
}

// ─── 构建流水线阶段函数 (executeBuildPipeline 的拆解单元) ─────────────────────

/**
 * 前置准备阶段：交付形态解析 (config | nodes | report)、资源安全配额防御、
 * 简繁转换预处理与生产环境脱敏红线。所有 fail-closed 校验不通过都直接抛出异常，
 * 不得进入后续流水线；启用简繁转换时返回的 userConfig 已被深转换改写。
 */
function prepareBuildContext({ userConfig, options, logger }) {
  // 1. 交付形态解析: config | nodes | report
  const outputMode = normalizeOutputMode(options.mode || userConfig.outputMode || 'config');

  // 2. 资源安全配额防御
  const securityLimits = userConfig.security || {};
  const limitErr = validateRequestLimits({
    subscriptionUrls: (userConfig.subscriptions || []).filter(isSubEnabled).map(s => s.url).filter(Boolean),
    limits: securityLimits
  });
  if (limitErr) throw limitErr;

  // 3. 简繁转换预处理
  const isOpenccReady = !!(chineseConvert.isAvailable && chineseConvert.isAvailable());
  if (userConfig.enableChineseConvert) {
    if (!isOpenccReady) {
      logger.warn('⚠️ 已启用简繁转换（enableChineseConvert=true），但可选依赖 opencc-js 未就绪，已跳过；执行：npm install opencc-js');
    } else {
      const modeText = userConfig.chineseConvertMode === 's2t' ? '简体 ➔ 繁体' : '繁体 ➔ 简体';
      if (logger.isLevelEnabled('debug')) {
        logger.debug(`🔤 简繁转换就绪：opencc-js（${modeText}）`);
      }
      const convertFn = userConfig.chineseConvertMode === 's2t'
        ? chineseConvert.toTraditional
        : chineseConvert.toSimplified;
      userConfig = chineseConvert.deepConvertStrings(userConfig, convertFn);
    }
  } else if (logger.isLevelEnabled('debug')) {
    logger.debug(`🔤 简繁转换插件：opencc-js ${isOpenccReady ? '已安装' : '未安装（可选）'}`);
  }

  const redactLevel = userConfig.redactLevel || 'partial';
  const isProd = (typeof process !== 'undefined' && process?.env?.NODE_ENV === 'production') || !!options.production;
  if (redactLevel === 'off' && isProd) {
    throw new Error('[Security] redactLevel=off 不允许在生产环境使用！');
  }

  return { userConfig, outputMode, securityLimits };
}

/**
 * 订阅拉取与预处理网关阶段 (IO 阶段)：拉取全部订阅源后完成摄入收尾 ——
 * 归并逐订阅健康快照（仅保留标识用于监控/日志，严禁携带订阅 URL）、
 * 推导降级语义与 Profile 缓存发布许可、按「旧缓存兜底输入」的 LKG 到期时刻
 * 收敛快照寿命单一时钟，并执行节点量配额二次校验。
 * 返回 ingest 摄入快照（源骨架 / DNS 资产 / 订阅信息 + 健康度语义 + 发布许可），
 * 供下游清洗阶段与各 Checkpoint 收口使用。
 */
async function runIngestionStage({ userConfig, options, outputMode, logger, enableCache, cacheKey, generation, securityLimits }) {
  const {
    sourceSkeleton,
    dnsAssets,
    collectedSubInfos,
    hasFailedSub,
    hasTerminalFailure,
    perSubCounts,
    subStatuses = [],
    usableSubCount = 0
  } = await processSubscriptionSources({
    subscriptions: userConfig.subscriptions,
    userConfig,
    options,
    logger,
    dashboard,
    outputMode
  });

  // 逐订阅健康快照：仅保留标识用于监控/日志，严禁携带订阅 URL
  const failedTags = subStatuses
    .filter(s => s && (s.status === 'failed' || s.status === 'terminal'))
    .map(s => s.tag)
    .filter(Boolean);
  const staleTags = subStatuses
    .filter(s => s && s.status === 'stale')
    .map(s => s.tag)
    .filter(Boolean);
  // 降级交付：只要有订阅非 ok（失败 / 终态失效 / 旧缓存兜底），本次结果即为降级结果
  const degraded = hasFailedSub === true;
  // 只有产出可用内容（ok + stale）时才允许写入 Profile 缓存；全部失败时保留旧缓存
  const canPublish = enableCache && !!cacheKey && usableSubCount > 0;
  // 单一时钟：快照寿命不得超过「旧缓存兜底输入」的 LKG 到期时刻。
  // 只有 stale 输入存在这个约束：其内容来自上一次成功拉取，最多还能用到 lastSuccessAt + fetchStaleTtl。
  // 这里取所有 stale 输入的最小值，避免出现「快照还剩 19h、输入早已失效」的空窗。
  const inputDeadlines = subStatuses
    .filter(s => s && s.status === 'stale')
    .map(s => s.validUntil)
    .filter(v => Number.isFinite(v) && v > 0);
  const validUntil = inputDeadlines.length > 0 ? Math.min(...inputDeadlines) : 0;
  const cacheMeta = {
    generation,
    degraded,
    failedTags,
    staleTags,
    usableSubCount,
    validUntil
  };

  // 4.1 资源配额二次校验：节点总量与单订阅节点量
  const nodeLimitErr = validateRequestLimits({
    totalNodes: (sourceSkeleton.proxies || []).length,
    perSubCounts,
    limits: securityLimits
  });
  if (nodeLimitErr) throw nodeLimitErr;

  return {
    sourceSkeleton,
    dnsAssets,
    collectedSubInfos,
    hasFailedSub,
    hasTerminalFailure,
    usableSubCount,
    failedTags,
    staleTags,
    degraded,
    canPublish,
    cacheMeta
  };
}

/**
 * 节点标准化清洗与打标阶段 (Core 纯算法阶段)：
 * 执行 nodes 管线并输出清洗统计日志（去重 / 过滤 / 裂分明细仅在非零时展开）。
 */
async function runCleaningStage({ sourceSkeleton, userConfig, logger }) {
  const {
    proxies: cleanProxies,
    classifiedNodes,
    meta
  } = await runNodesPipeline(sourceSkeleton.proxies, {
    ...userConfig,
    withClassified: true,
    logger
  });

  const stats = meta?.stats;
  if (stats) {
    const details = [];
    if (stats.dedupeCount > 0) details.push(`去重 ${stats.dedupeCount}`);
    if (stats.discardedCount > 0) details.push(`过滤 ${stats.discardedCount}`);
    if (stats.fissionCount > 0) details.push(`裂变 ${stats.fissionCount}`);
    const detailStr = details.length > 0 ? `（${details.join(' · ')}）` : '';
    logger.info(`✅ 节点清洗完成：${stats.total} 输入 ➔ ${cleanProxies.length} 有效${detailStr}`);
  }

  return { cleanProxies, classifiedNodes, meta };
}

/**
 * 交付收口：按发布许可写入 Profile 缓存（严格代际防护；仅当有可用订阅时才发布，
 * 全部失败时保留旧快照），并组装统一的 outcome 元数据（result + published + 健康度）。
 * delivered 缺省与缓存产物为同一引用；config + explain 模式下交付产物与缓存产物不同。
 */
function finalizeBuildOutcome({ result, delivered = result, ingest, cacheKey, cache = profileCache }) {
  let published = false;
  if (ingest.canPublish) {
    published = cache.set(cacheKey, result, ingest.cacheMeta) === true;
  }
  const {
    hasFailedSub,
    hasTerminalFailure,
    usableSubCount,
    degraded,
    failedTags,
    staleTags
  } = ingest;
  return {
    result: delivered,
    hasFailedSub,
    hasTerminalFailure,
    published,
    usableSubCount,
    degraded,
    failedTags,
    staleTags
  };
}

/**
 * config 交付路径 (Checkpoint 3)：跑完策略装配管线产出完整配置产物并收口。
 * explain 激活摘要只对本次调用有意义：不进缓存，避免后续命中缓存时返回过期决策。
 */
function deliverConfigResult({ options, ingest, userConfig, cleanProxies, classifiedNodes, meta, logger, cacheKey, cache }) {
  const explainEnabled = options.explain === true;
  const { yamlStr, banner, outputData, userInfo, invariantViolations, explain } = runConfigPipeline({
    sourceSkeleton: ingest.sourceSkeleton,
    dnsAssets: ingest.dnsAssets,
    cleanProxies,
    classifiedNodes,
    collectedSubInfos: ingest.collectedSubInfos,
    userConfig,
    explain: explainEnabled,
    logger
  });

  const configResult = {
    yamlStr,
    banner,
    meta,
    proxies: cleanProxies,
    outputData,
    invariantViolations,
    userInfo
  };

  // 激活摘要只对本次调用有意义：不进缓存，避免后续命中缓存时返回过期决策
  const delivered = explainEnabled
    ? { ...configResult, explain: Array.isArray(explain) ? explain : [] }
    : configResult;

  return finalizeBuildOutcome({ result: configResult, delivered, ingest, cacheKey, cache });
}

/**
 * 实际流水线执行函数 (内部核心工作单元)
 * 必须在开始异步工作前由调用方分配 generation
 *
 * 阶段串联：前置准备 → 订阅摄入 (IO) → 节点清洗 (Core) → 按交付形态 Checkpoint 截断刹车
 * （fetchOnly 预热 / nodes / report 三类早退与 config 全程交付共用同一收口）
 */
async function executeBuildPipeline({
  userConfig,
  options,
  logger,
  cacheKey,
  enableCache,
  generation,
  cache = profileCache
}) {
  const ioLogger = typeof logger.child === 'function' ? logger.child('IO') : logger;
  const cleanLogger = typeof logger.child === 'function' ? logger.child('Cleaner') : logger;
  const stratLogger = typeof logger.child === 'function' ? logger.child('Strategy') : logger;

  // 1-3. 前置准备：交付形态解析、资源安全配额防御、简繁转换预处理、生产环境脱敏红线
  const prepared = prepareBuildContext({ userConfig, options, logger });
  userConfig = prepared.userConfig;
  const { outputMode, securityLimits } = prepared;

  // 4. Step 1: 订阅拉取与预处理网关 (IO 阶段)，含健康快照归并与节点量配额二次校验
  const ingest = await runIngestionStage({
    userConfig,
    options,
    outputMode,
    logger: ioLogger,
    enableCache,
    cacheKey,
    generation,
    securityLimits
  });

  // ─── 🛑 Checkpoint 0: 仅拉取原始订阅快照（启动预热专用早退截断） ───
  // 预热阶段尚无客户端真实请求，无需提前生成具体交付视图。
  // 这里只保留 processSubscriptionSources 刚写入的原始订阅快照（L1，按订阅 URL 共享），
  // 既不组装产物也不写 Profile 缓存（L2）；客户端首次请求时直接命中新鲜的 L1 内容，
  // 跳过网络拉取，组装出与 Host 解耦的 L2 内容产物，后续跨 Host 请求均可共享复用。
  if (options.fetchOnly === true) {
    ioLogger.debug('🔥 预热模式：仅回源并写入 L1 原始订阅快照，跳过节点清洗与产物组装');
    return {
      result: { yamlStr: '', proxies: [], meta: null },
      hasFailedSub: ingest.hasFailedSub,
      hasTerminalFailure: ingest.hasTerminalFailure,
      published: false,
      usableSubCount: ingest.usableSubCount,
      degraded: ingest.degraded,
      failedTags: ingest.failedTags,
      staleTags: ingest.staleTags,
      fetchOnly: true
    };
  }

  // 5. Step 2: 节点标准化清洗与打标 (Core 纯算法阶段)
  const { cleanProxies, classifiedNodes, meta } = await runCleaningStage({
    sourceSkeleton: ingest.sourceSkeleton,
    userConfig,
    logger: cleanLogger
  });

  // ─── 🛑 Checkpoint 1: 交付纯净节点 (nodes 模式早退截断) ───
  if (outputMode === 'nodes') {
    const nodesResult = {
      yamlStr: yaml.stringify({ proxies: cleanProxies }),
      proxies: cleanProxies,
      meta,
      outputData: { proxies: cleanProxies }
    };
    return finalizeBuildOutcome({ result: nodesResult, ingest, cacheKey, cache });
  }

  // ─── 🛑 Checkpoint 2: 交付审计报告 (report 模式早退截断) ───
  if (outputMode === 'report') {
    const reportData = buildAuditReport(meta, cleanProxies);
    const reportResult = {
      yamlStr: JSON.stringify(reportData, null, 2),
      proxies: cleanProxies,
      meta,
      report: reportData
    };
    return finalizeBuildOutcome({ result: reportResult, ingest, cacheKey, cache });
  }

  // ─── 🛑 Checkpoint 3: 交付完整配置 (config 模式跑完全程) ───
  return deliverConfigResult({
    options,
    ingest,
    userConfig,
    cleanProxies,
    classifiedNodes,
    meta,
    logger: stratLogger,
    cacheKey,
    cache
  });
}

/**
 * 触发 Single-Flight 封装的实际构建任务
 * @param {object} ctx
 * @returns {Promise<object>} 返回最终纯净 result
 */
async function launchSingleFlightBuild(ctx) {
  const { cacheKey, isForce, enableCache, options = {} } = ctx;
  const isRevalidating = !!options.isRevalidating;
  const pipelineRuntime = resolvePipelineRuntime({ pipelineRuntime: ctx.pipelineRuntime || options.pipelineRuntime });
  const cache = pipelineRuntime.cache;

  // 统一的构建执行器：分配 generation，处理终态失效淘汰（单一职责点并带代次保护）
  const runBuildTask = async (taskGeneration) => {
    const outcome = await executeBuildPipeline({ ...ctx, cache, generation: taskGeneration });
    // 终态失效保护（单一职责点）：仅当本次构建「可用订阅为 0 且全部订阅均为终态失效」时，
    // 原 Profile 快照才真正失去可交付内容，必须物理淘汰 profileCache 中的条目。
    // 部分订阅终态失效但仍有健康订阅时，保留并覆盖为降级快照，避免一条 401 拖垮多订阅缓存。
    // 代际保护：若较新的构建已经成功发布了更高代际的缓存，禁止较旧的失败任务误删新缓存。
    if (outcome.hasTerminalFailure && outcome.usableSubCount === 0 && cacheKey) {
      cache.delete(cacheKey, taskGeneration);
    }
    return outcome;
  };

  // 不可缓存或未生成有效 key 时不进 Single-Flight 任务表，独立执行
  if (!enableCache || !cacheKey) {
    const generation = cache.nextGeneration();
    return runBuildTask(generation)
      .then((outcome) => {
        if (typeof options.onBuildOutcome === 'function') {
          try {
            options.onBuildOutcome({
              published: outcome.published === true,
              hasFailedSub: outcome.hasFailedSub === true,
              hasTerminalFailure: outcome.hasTerminalFailure === true,
              usableSubCount: outcome.usableSubCount,
              degraded: outcome.degraded === true,
              failedTags: outcome.failedTags,
              staleTags: outcome.staleTags
            });
          } catch (_) {}
        }
        return outcome.result;
      });
  }

  // 构建开始前分配 generation
  const generation = cache.nextGeneration();
  // 仅拉取模式使用独立单飞表：其结果不可交付，绝不能被客户端请求复用
  const flightTable = options.fetchOnly === true
    ? pipelineRuntime.fetchOnlyFlights
    : (isForce ? pipelineRuntime.forceFlights : pipelineRuntime.normalFlights);

  const flightPromise = (async () => {
    try {
      const outcome = await runBuildTask(generation);
      // 成功发布新缓存后清除退避状态：降级发布（仍有可用订阅）同样视为有效发布，
      // 单订阅级失败退避已在 IO 层独立控制，不会再造成回源风暴。
      if (outcome.published) {
        clearRevalidateFailure(cacheKey, pipelineRuntime.revalidateBackoffs);
      } else if (isRevalidating) {
        // 仅在后台 Revalidate 模式下：若构建完成但未能发布（无可用订阅或 Generation 拒绝），记录退避
        recordRevalidateFailure(cacheKey, pipelineRuntime.revalidateBackoffs);
      }
      return outcome;
    } catch (err) {
      // 仅在后台 Revalidate 模式下抛出异常时记录退避
      if (isRevalidating) {
        recordRevalidateFailure(cacheKey, pipelineRuntime.revalidateBackoffs);
      }
      throw err;
    } finally {
      // 任务完成清理，校验当前记录仍指向自身才删除，防止新任务被误删
      if (flightTable.get(cacheKey) === flightPromise) flightTable.delete(cacheKey);
    }
  })();

  flightTable.set(cacheKey, flightPromise);

  // 统一解包：向当前调用方安全分发 outcome 元数据（published / 健康度 / 降级订阅标识），
  // 并严格只返回纯净的 result 业务产物，杜绝内部元数据泄漏到客户端交付结果
  const finalOutcome = await flightPromise;

  if (typeof options.onBuildOutcome === 'function') {
    try {
      options.onBuildOutcome({
        published: finalOutcome.published,
        hasFailedSub: finalOutcome.hasFailedSub,
        hasTerminalFailure: finalOutcome.hasTerminalFailure === true,
        usableSubCount: finalOutcome.usableSubCount,
        degraded: finalOutcome.degraded === true,
        failedTags: finalOutcome.failedTags,
        staleTags: finalOutcome.staleTags
      });
    } catch (_) {}
  }
  return finalOutcome.result;
}

/**
 * 异步触发后台 Revalidate (Stale 触发)
 */
function triggerBackgroundRevalidate(userConfig, options, logger, cacheKey, pipelineRuntime = LEGACY_PIPELINE_RUNTIME) {
  // 1. 若处于失败退避期，直接放弃本次触发，避免连续回源风暴
  if (isInRevalidateBackoff(cacheKey, pipelineRuntime.revalidateBackoffs)) {
    if (logger.isLevelEnabled('debug')) {
      logger.debug(`⏳ 后台刷新退避中，跳过回源 [${cacheKey}]`);
    }
    return;
  }

  // 2. 若已有正在进行的强制刷新，直接复用该任务，不重复开工
  if (pipelineRuntime.forceFlights.has(cacheKey)) {
    if (logger.isLevelEnabled('debug')) {
      logger.debug(`⏳ 同键强制构建进行中，共享等待 [${cacheKey}]`);
    }
    return;
  }

  // 3. 启动后台 Revalidate (以 isForce: true 方式穿透，以 isRevalidating: true 区分语义)
  const revalidateLogger = (typeof logger.child === 'function')
    ? logger.child('SWR')
    : logger;

  // 陈旧缓存的「命中 + 启动刷新」由调用方统一记录 info，这里只补充内部任务标识，避免同一事件重复出现
  revalidateLogger.debug(`🔄 后台刷新已启动 [${cacheKey}]`);

  launchSingleFlightBuild({
    userConfig,
    options: { ...options, forceRefresh: true, isRevalidating: true },
    logger: revalidateLogger,
    cacheKey,
    enableCache: true,
    isForce: true,
    pipelineRuntime
  }).catch((err) => {
    // 捕获所有后台异常并使用 safeErrorMessage 安全格式化，严禁二次抛错与未捕获的 Promise rejection
    revalidateLogger.warn(`⚠️ 后台异步更新失败（保留当前缓存）：${safeErrorMessage(err)}`);
  });
}

/**
 * 全流程流水线总调度入口 (Pipeline Engine)
 * @param {object} [userConfig={}] 用户全局配置
 * @param {object} [options={}] CLI 或运行时覆盖参数 (baseDir 可显式指定相对挂载路径基准目录)
 * @returns {Promise<object>} 构建交付结果
 */
async function runPipelineEngine(userConfig = {}, options = {}) {
  // 入口统一兜底：与 CLI / server 装载现场保持同一套处理顺序（先 absolutize 挂载路径，再展开 include）。
  // 基准目录优先取调用方显式传入的 options.baseDir —— SDK 跨目录调用时 cwd 不可信；
  // 装载现场已转过绝对路径的配置在此为幂等空操作，行为不变。
  // 多租户用户层（profileMode）半可信：不展开 include、不解析挂载路径，仅做 scope 白名单校验。
  const configBaseDir = options.baseDir || process.cwd();
  if (options.profileMode === true) {
    assertProfileConfigSafe(userConfig || {});
  } else {
    userConfig = expandIncludes(absolutizeMountPaths(userConfig || {}, configBaseDir), configBaseDir);
  }

  const isTest = isTestEnvironment();
  const envLogLevel = process.env.LOG_LEVEL || (process.env.DEBUG ? 'debug' : '');
  const defaultLogLevel = (isTest && !envLogLevel) ? 'silent' : 'info';

  const effectiveLogLevel = options.debug
    ? 'debug'
    : (options.silent
        ? 'silent'
        : (options.logLevel || userConfig.logLevel || envLogLevel || defaultLogLevel));
  const logger = (options.logger && typeof options.logger.child === 'function')
    ? options.logger
    : createLogger({
        tag: 'CLI',
        level: effectiveLogLevel,
        colors: options.colors,
        timestamps: options.timestamps !== false
      });

  const resilience = resolveResilienceContext(options);
  const effectiveOptions = { ...options, resilience };
  const pipelineRuntime = resolvePipelineRuntime(effectiveOptions);
  effectiveOptions.pipelineRuntime = pipelineRuntime;

  const enableCache = userConfig.enableCache !== false && !options.noCache;
  // 交付形态进入缓存/构建之前的 fail-closed 校验：非法值不得产生缓存键，也不得进入任何流水线。
  const outputMode = normalizeOutputMode(options.mode || userConfig.outputMode || 'config');
  const effectiveProfileId = options.profileId !== undefined && options.profileId !== null
    ? String(options.profileId)
    : (pipelineRuntime.profileId !== undefined && pipelineRuntime.profileId !== null ? String(pipelineRuntime.profileId) : null);
  const cacheKey = getCacheKey(userConfig, { ...options, profileId: effectiveProfileId, mode: outputMode });
  const isForce = !!options.forceRefresh;

  // 状态感知回调：旧调用方未传时为空调用
  const notifyCacheStatus = (status, payload = {}) => {
    if (typeof options.onCacheStatus === 'function') {
      try { options.onCacheStatus(status, payload); } catch (_) {}
    }
  };

  // ─── 缓存三态判定与分流 (Fresh / Stale 优先裁决) ──────────────────────────
  if (enableCache && cacheKey) {
    if (isForce) {
      logger.debug(options.fetchOnly === true
        ? '🔥 启动预热：后台拉取订阅快照'
        : '🔄 强制刷新：绕过缓存直接回源并重新构建');
      notifyCacheStatus('force', { cacheKey });
    } else {
      const durations = normalizeCacheDurations(userConfig);
      const cacheEntry = pipelineRuntime.cache.getWithStatus(cacheKey, durations);

      const formatDegradedSummary = (entry) => {
        const details = [];
        if (Array.isArray(entry.staleTags) && entry.staleTags.length > 0) {
          details.push(`兜底 ${entry.staleTags.length} 个: [${entry.staleTags.join(', ')}]`);
        }
        if (Array.isArray(entry.failedTags) && entry.failedTags.length > 0) {
          details.push(`失败 ${entry.failedTags.length} 个: [${entry.failedTags.join(', ')}]`);
        }
        return details.join(' · ') || '部分订阅异常';
      };

      // Case 1: Fresh 绝对新鲜（优先返回，即使后台有强制刷新在跑也不阻塞，直接秒回）
      if (cacheEntry.status === 'fresh') {
        if (cacheEntry.degraded) {
          logger.warn(`${ICONS.FALLBACK_STALE} 命中降级缓存（${formatDegradedSummary(cacheEntry)} · 剩余 ${cacheEntry.remainingSec}s）`);
        } else {
          logger.info(`${ICONS.CACHE_HIT} ${TERMS.CACHE_HIT}（剩余 ${cacheEntry.remainingSec}s）`);
        }
        notifyCacheStatus('fresh', {
          remainingSec: cacheEntry.remainingSec,
          cacheKey,
          degraded: cacheEntry.degraded,
          failedTags: cacheEntry.failedTags,
          staleTags: cacheEntry.staleTags,
          usableSubCount: cacheEntry.usableSubCount
        });
        return cacheEntry.result;
      }

      // Case 2: Stale 陈旧可用（优先返回旧快照，不阻塞客户端，后台静默启动 Revalidate）
      if (cacheEntry.status === 'stale') {
        if (cacheEntry.degraded) {
          logger.warn(`${ICONS.FALLBACK_STALE} 命中降级陈旧缓存（${formatDegradedSummary(cacheEntry)} · ${cacheEntry.remainingSec}s 后失效 · 后台异步刷新中）`);
        } else {
          logger.info(`${ICONS.CACHE_HIT} 命中陈旧缓存（${cacheEntry.remainingSec}s 后失效 · 后台异步刷新中）`);
        }
        notifyCacheStatus('stale', {
          remainingSec: cacheEntry.remainingSec,
          cacheKey,
          degraded: cacheEntry.degraded,
          failedTags: cacheEntry.failedTags,
          staleTags: cacheEntry.staleTags,
          usableSubCount: cacheEntry.usableSubCount
        });
        // 启动后台静默更新（仅常驻服务模式；一次性运行进程即将退出，不得触发后台悬挂重验）
        if (resilience.isStateful) {
          triggerBackgroundRevalidate(userConfig, effectiveOptions, logger, cacheKey, pipelineRuntime);
        }
        // 立即返回陈旧快照
        return cacheEntry.result;
      }

      // Case 3: Miss / Expired（无缓存或超过最大总寿命，必须进入任务表等待现场构建）
      notifyCacheStatus('miss', { cacheKey });
    }
  } else {
    notifyCacheStatus('bypass', { cacheKey });
  }

  // ─── Single-Flight 并发任务调度 (仅对 Miss / Expired 或 Force 请求生效) ──────
  // 辅助函数：解包复用的 Single-Flight Promise，并向当前复用方安全分发 outcome 元数据
  const awaitFlightAndNotify = async (flightPromise) => {
    const finalOutcome = await flightPromise;
    if (typeof options.onBuildOutcome === 'function') {
      try {
        options.onBuildOutcome({
          published: finalOutcome.published === true,
          hasFailedSub: finalOutcome.hasFailedSub === true,
          hasTerminalFailure: finalOutcome.hasTerminalFailure === true,
          usableSubCount: finalOutcome.usableSubCount,
          degraded: finalOutcome.degraded === true,
          failedTags: finalOutcome.failedTags,
          staleTags: finalOutcome.staleTags
        });
      } catch (_) {}
    }
    return finalOutcome.result;
  };

  if (isForce) {
    // 强制请求：规则 3 & 4
    // 若已有正在执行的强制构建，直接共享；不得共享普通构建
    if (cacheKey && pipelineRuntime.forceFlights.has(cacheKey)) {
      logger.info('⏳ 同键强制构建进行中，共享等待');
      return await awaitFlightAndNotify(pipelineRuntime.forceFlights.get(cacheKey));
    }
  } else {
    // 普通请求 (Miss / Expired)：规则 1 & 2
    // 优先：若已有同键强制构建正在跑，直接复用等待强制构建
    if (cacheKey && pipelineRuntime.forceFlights.has(cacheKey)) {
      logger.info('⏳ 同键强制构建进行中，共享等待');
      return await awaitFlightAndNotify(pipelineRuntime.forceFlights.get(cacheKey));
    }
    // 其次：若已有同键普通构建正在跑，直接共享
    if (cacheKey && pipelineRuntime.normalFlights.has(cacheKey)) {
      logger.info('⏳ 同键构建进行中，共享等待');
      return await awaitFlightAndNotify(pipelineRuntime.normalFlights.get(cacheKey));
    }
  }

  // 启动全新的 Single-Flight 构建
  return await launchSingleFlightBuild({
    userConfig,
    options: effectiveOptions,
    logger,
    cacheKey,
    enableCache,
    isForce,
    pipelineRuntime
  });
}

module.exports = {
  runPipelineEngine,
  buildProfile: runPipelineEngine,
  buildProfileCacheKey: getCacheKey,
  createIsolatedPipelineRuntime,
  /** 导出 Profile SWR 缓存运行指标（hits/misses/hitRate），供 targets 层 /healthz 监控消费 */
  getProfileCacheStats: (cache = profileCache) => cache.getStats(),
  normalizeOutputMode,
  VALID_OUTPUT_MODES,
  createLogger,
  safeErrorMessage,
  // 导出单测可控接口
  _internal: {
    normalFlights,
    forceFlights,
    fetchOnlyFlights,
    revalidateBackoffs,
    recordRevalidateFailure,
    clearRevalidateFailure,
    isInRevalidateBackoff,
    LEGACY_PIPELINE_RUNTIME
  }
};
