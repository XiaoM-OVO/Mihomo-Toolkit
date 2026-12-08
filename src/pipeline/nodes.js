/**
 * 节点清洗流水线 (nodes pipeline)
 *
 * 专注节点过滤、去重、属性提取、重命名与无效/说明节点拦截，适用于 Sub-Store Operator 及轻量清洗场景。
 */

const { resolveConfig } = require('../config');
const { dedupeNodes } = require('../core/dedupe');
const { classifyNode, matchUserBlacklist, getFeatureRules } = require('../core/cleaner');
const { buildRenamePlan, applyRenamePlan } = require('../core/rename');
const {
  markTrustedCleanedNode,
  getTrustedProxyMetadata,
  isTrustedCleanedNode,
  isTrustedSynthetic,
  sanitizeExternalProxy
} = require('../core/node-trust');
const { sortNodes } = require('../core/sort');
const { getEnhancedRegionDefs } = require('../core/shared/regions');
const { getIsolationBucket } = require('../core/isolation');
const { REGEX_EXPLICIT_NOTICE } = require('../data/cleaner-rules');
const { POOL_SORT_ORDER } = require('../data/default-pools');
const { decorateGroupName } = require('../strategy/presentation');
const { GROUP_KEYS, groupName: resolveGroupName } = require('../data/catalog/identity');
// Name rendering and feature variables are owned by core/rename.
const { FEATURE_TEXT_MAP } = require('../core/shared/icons');
const { resolveProxiesDomains } = require('../io/dns-resolver');
const { resolveProxyUrl } = require('../io/fetcher');
const { fissionNodes } = require('../core/fission');
const { isIPv6 } = require('../infra/ip');
const { createEnvelopesBypass } = require('./envelope');

/**
 * 是否为纯 IPv6 字面量节点（server 为 IPv6 地址，不含域名与 IPv4）。
 * enableIPv6=false 时此类节点在本机必然不可用，需在清洗阶段剔除。
 * @param {object} proxy
 * @returns {boolean}
 */
function isPureIpv6Node(proxy) {
  const server = String(proxy?.server || '').trim();
  return server !== '' && isIPv6(server);
}

/**
 * 物理去重的低优先级判定：显式公告/横幅节点不得抢占真实节点的唯一指纹。
 * 只影响「同指纹谁胜出」，不改变是否保留；removeInfoNodes 的开关语义保持不变。
 * @param {object} proxy
 * @returns {boolean}
 */
function isLowPriorityForDedupe(proxy) {
  const rawName = getTrustedProxyMetadata(proxy, 'rawName') || proxy?.name || '';
  return REGEX_EXPLICIT_NOTICE.test(rawName);
}

/**
 * 阶段 0 · 旁路接入：只读 Envelope 与节点元数据提取（零副作用，单节点异常隔离）。
 * 批次级异常仅记录 debug 日志，不中断流水线。
 * @param {Array<object>} proxies 当前节点数组
 * @param {object} [logger] 日志器
 */
function runEnvelopeBypass(proxies, logger) {
  try {
    createEnvelopesBypass(proxies, { logger });
  } catch (bypassErr) {
    if (logger && typeof logger.debug === 'function') {
      logger.debug(`🗑️ [Envelope 旁路] 批次处理异常：${bypassErr?.message || bypassErr}`);
    }
  }
}

/**
 * 阶段 1 · 前置安全门禁：防御非法输入 + 用户黑名单检查。
 * 必须在物理去重前执行，确保黑名单节点不抢先去重掉后续正常节点。
 * 阻断计数与日志写入 counters sink。
 * @param {Array<object>} proxies 当前节点数组
 * @param {{ config: object, logger: object, counters: object }} ctx 阶段上下文
 * @returns {Array<object>} 未命中黑名单的合法候选节点
 */
function runSecurityGate(proxies, { config, logger, counters }) {
  const unblockedProxies = [];
  for (const p of proxies) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      counters.discardedCount++;
      if (logger) logger.debug(`🗑️ [阻断] 无效节点数据`);
      continue;
    }
    const rawName = getTrustedProxyMetadata(p, 'rawName') || p.name || '';
    const blacklistReason = matchUserBlacklist(p, rawName, config);
    if (blacklistReason) {
      counters.discardedCount++;
      if (logger) logger.debug(`🗑️ [阻断] 「${rawName}」· 原因：${blacklistReason}`);
      continue;
    }
    unblockedProxies.push(p);
  }
  return unblockedProxies;
}

/**
 * 阶段 2 · 物理特征去重：仅对未命中黑名单的合法候选节点去重。
 * @param {Array<object>} proxies 当前节点数组
 * @param {{ config: object, logger: object, counters: object }} ctx 阶段上下文
 * @returns {Array<object>} 去重后的节点数组
 */
function runDedupeStage(proxies, { config, logger, counters }) {
  if (!config.enableDedupe) return proxies;
  const beforeDedupe = proxies.length;
  const deduped = dedupeNodes(proxies, {
    isLowPriority: isLowPriorityForDedupe,
    onDuplicate: (dup, exist) => {
      if (logger) logger.debug(`🗑️ [去重] 「${dup.name}」与「${exist.name}」重复，已剔除`);
    }
  });
  counters.dedupeCount = beforeDedupe - deduped.length;
  return deduped;
}

/**
 * 阶段 3 · 域名多 IP 节点裂变（I/O 解析域名 -> Core 纯函数裂变），
 * 以及阶段 3.5 · 裂变后黑名单复查（防止域名解析为 IP 后绕过 blockServers）。
 * @param {Array<object>} proxies 当前节点数组
 * @param {{ config: object, logger: object, counters: object }} ctx 阶段上下文
 * @returns {Promise<Array<object>>} 裂变（并复查黑名单）后的节点数组
 */
async function runFissionStage(proxies, { config, logger, counters }) {
  if (!config.enableFission) return proxies;
  const beforeFission = proxies.length;
  // DoH 兜底与订阅拉取保持同一出口策略：仅当选择 proxy/auto 出口时经本地回环代理
  const proxyStrategy = config.fetchProxyStrategy || 'direct';
  const dohProxyUrl = (proxyStrategy === 'proxy' || proxyStrategy === 'auto') ? resolveProxyUrl(config) : '';
  const domainIpsMap = await resolveProxiesDomains(proxies, { ...config, dohProxyUrl });
  const fissioned = fissionNodes(proxies, domainIpsMap, config);
  counters.fissionCount = Math.max(0, fissioned.length - beforeFission);

  // 仅当本轮确实裂变出新节点时才执行复查
  if (counters.fissionCount > 0) {
    const postFissionProxies = [];
    for (const p of fissioned) {
      const rawName = getTrustedProxyMetadata(p, 'rawName') || p.name || '';
      const blacklistReason = matchUserBlacklist(p, rawName, config);
      if (blacklistReason) {
        counters.discardedCount++;
        if (logger) logger.debug(`🗑️ [阻断] 裂变节点「${rawName}」· 原因：${blacklistReason}`);
        continue;
      }
      postFissionProxies.push(p);
    }
    return postFissionProxies;
  }
  return fissioned;
}

/**
 * 阶段 4 · 深度清洗打标与硬结构校验。
 * classifyNode 内置自包含黑名单保护，针对独立调用提供兜底。
 * @param {Array<object>} proxies 当前节点数组
 * @param {object} config 生效配置
 * @returns {Array<object>} 分类结果项
 */
function classifyAllNodes(proxies, config) {
  const regionDefs = getEnhancedRegionDefs();
  const featureRules = getFeatureRules(config);
  return proxies.map(p => classifyNode(p, config, { regionDefs, featureRules }));
}

/**
 * 阶段 5 · 过滤被阻断或无效/说明节点，并执行纯 IPv6 剔除与未识别地区准入控制。
 * 各类丢弃/说明/未识别计数写入 counters sink。
 * @param {Array<object>} classified 分类结果项
 * @param {{ config: object, logger: object, counters: object }} ctx 阶段上下文
 * @returns {Array<object>} 通过过滤的节点项
 */
function filterValidNodes(classified, { config, logger, counters }) {
  return classified.filter(item => {
    if (item.skip) {
      counters.discardedCount++;
      if (logger) logger.debug(`🗑️ [阻断] 「${item.rawName}」· 原因：${item.blockReason}`);
      return false;
    }
    // enableIPv6=false：纯 IPv6 节点（含裂变产出的 IPv6 地址）在本机网络下不可达，直接剔除。
    // 位置放在裂变之后，保证 fissionStack=all 展开出的 IPv6 分身同样被清理。
    if (config.enableIPv6 !== true && isPureIpv6Node(item.proxy)) {
      counters.discardedCount++;
      if (logger) logger.debug(`🚫 [丢弃] 「${item.rawName}」· 原因：纯 IPv6 节点（enableIPv6=false）`);
      return false;
    }
    if (item.isInfo) {
      counters.infoCount++;
      if (config.removeInfoNodes && !item.isSyntheticInfo) {
        if (logger) logger.debug(`🗑️ [说明过滤] 「${item.rawName}」`);
        return false;
      }
    }
    if (!item.regionInfo || item.regionInfo.isUnknown) {
      // 准入控制：默认丢弃无法识别地区的节点（白名单/特殊/说明节点除外），
      // 避免未识别噪声进入交付物与业务策略组。
      const exemptFromAdmission = item.isSpecial || item.isInfo || item.keepName;
      if (!exemptFromAdmission && config.keepUnknownNodes !== true) {
        counters.discardedCount++;
        if (logger) logger.debug(`🗑️ [准入拒绝] 「${item.rawName}」· 原因：无法识别地区`);
        return false;
      }
      counters.unknownCount++;
      if (logger && !item.isInfo && !item.isSpecial) {
        logger.debug(`❓ [未识别地区] 「${item.rawName}」`);
      }
    }
    return true;
  });
}

/**
 * 重命名阶段 · 统一计算动态序号与重命名计划，并完成两阶段冲突仲裁与最终名称提交。
 * 提交后为全部生效节点打信任标记。
 * @param {Array<object>} effectiveItems 排序后的节点项
 * @param {object} config 生效配置
 * @returns {{ isRenameEnabled: boolean, finalNames: Map<object, string> }} 重命名开关与最终名称表
 */
function applyRenameStage(effectiveItems, config) {
  const isRenameEnabled = config.enableNodeRename !== false;
  const renamePlan = buildRenamePlan(effectiveItems, isRenameEnabled ? config : { ...config, enableNodeRename: false });
  const finalNames = applyRenamePlan(effectiveItems, renamePlan);
  for (const item of effectiveItems) markTrustedCleanedNode(item.proxy);
  return { isRenameEnabled, finalNames };
}

/**
 * 合并目录业务池文案与内置图标文案，供归组明细行渲染使用。
 * @param {object} config 生效配置
 * @returns {Record<string, string>} 生效的业务池文案映射
 */
function buildEffectiveFeatureTexts(config) {
  let catalogTexts = {};
  if (config.catalog && typeof config.catalog.getFeatureMaps === 'function') {
    catalogTexts = config.catalog.getFeatureMaps().texts;
  } else if (config.catalog && typeof config.catalog.getCoreMatchers === 'function') {
    config.catalog.getCoreMatchers().forEach(m => {
      if (m.uiText) catalogTexts[m.tag] = m.uiText;
    });
  }
  return { ...FEATURE_TEXT_MAP, ...catalogTexts };
}

/**
 * 渲染单节点归组明细行：隔离池 / 地区归组 + 命中的业务池标签。
 * 仅展示命中并影响策略分流的业务池 (如 AI, 流媒体, 游戏, 家宽)，绝不重复已在节点名中呈现的协议与线路。
 * @param {object} item 分类结果项
 * @param {object} config 生效配置
 * @param {Record<string, string>} featureTexts 生效的业务池文案映射
 * @returns {string} 明细行文本
 */
function buildDestinationLine(item, config, featureTexts) {
  let groupName = '';
  let isolationNote = '';

  const isolateBucket = getIsolationBucket(item, config);
  if (isolateBucket) {
    const def = POOL_SORT_ORDER.find(entry => entry.bucket === isolateBucket);
    groupName = def ? decorateGroupName(def.name) : isolateBucket;
    isolationNote = def ? def.isolationNote : '隔离';
  } else if (item.regionInfo) {
    const icon = item.regionInfo.icon ? `${item.regionInfo.icon} ` : '';
    groupName = `${icon}${item.regionInfo.groupName || `${item.regionInfo.name}节点`}`;
  } else {
    groupName = `🌐 ${resolveGroupName(GROUP_KEYS.other)}`;
  }

  const parts = [`[归组]：${groupName}${isolationNote ? `（${isolationNote}）` : ''}`];

  const activePools = (item.featurePools || []).filter(p => p !== 'unknown');
  const poolLabels = activePools.map(p => featureTexts[p] || p);
  if (poolLabels.length > 0) {
    parts.push(`业务：${poolLabels.join(' · ')}`);
  }

  return `└─ ${parts.join(' · ')}`;
}

/**
 * 注入节点连接 IP 栈策略 (Mihomo 原生 ip-version 字段)。
 * @param {object} proxy 节点对象（原地修改）
 * @param {object} config 生效配置
 */
function applyNodeIpVersion(proxy, config) {
  if (config.nodeIpVersion && typeof config.nodeIpVersion === 'string') {
    const v = config.nodeIpVersion.trim().toLowerCase();
    const VALID_IP_VERSIONS = ['dual', 'ipv4', 'ipv6', 'ipv4-prefer', 'ipv6-prefer'];
    if (VALID_IP_VERSIONS.includes(v)) {
      proxy['ip-version'] = v;
    }
  }
}

/**
 * 交付构建阶段：为识别命中的节点输出清洗/识别日志、注入 ip-version 策略并补打信任标记，
 * 返回最终交付的纯净节点数组。特殊/说明/白名单节点与无地区信息节点原样透传。
 * @param {Array<object>} items 排序后的节点项
 * @param {{ config: object, logger: object, finalNames: Map<object, string>,
 *          isRenameEnabled: boolean, featureTexts: object }} deps 阶段依赖
 * @returns {Array<object>} 交付节点数组
 */
function buildResultProxies(items, { config, logger, finalNames, isRenameEnabled, featureTexts }) {
  return items.map(item => {
    if (item.isSpecial || item.isInfo || item.keepName) return item.proxy;
    if (!item.regionInfo) return item.proxy;

    if (isRenameEnabled && config.renameTemplate) {
      const newName = finalNames.get(item) || item.proxy?.name || '';
      if (newName) {
        if (logger) {
          const detailLine = buildDestinationLine(item, config, featureTexts);
          if (newName !== item.rawName) {
            logger.debug(`✅ [清洗] 「${item.rawName}」 → 「${newName}」\n${detailLine}`);
          } else {
            logger.debug(`📌 [识别] 「${item.rawName}」\n${detailLine}`);
          }
        }
      }
    } else {
      if (logger) {
        const detailLine = buildDestinationLine(item, config, featureTexts);
        logger.debug(`📌 [识别] 「${item.proxy.name || item.rawName}」\n${detailLine}`);
      }
    }

    applyNodeIpVersion(item.proxy, config);
    markTrustedCleanedNode(item.proxy);
    return item.proxy;
  });
}

/**
 * 终态打包：汇总流水线统计并按交付模式返回产物。
 * withClassified=true 时返回 { proxies, classifiedNodes, meta.stats }，否则返回纯节点数组。
 * @param {Array<object>} resultProxies 交付节点数组
 * @param {Array<object>} effectiveItems 排序后的节点项
 * @param {object} counters 全流水线累积统计
 * @param {object} userConfig 用户自定义配置
 * @returns {Array<object>|{ proxies: Array<object>, classifiedNodes: Array<object>, meta: { stats: object } }} 交付产物
 */
function buildPipelineDelivery(resultProxies, effectiveItems, counters, userConfig) {
  const stats = {
    total: counters.total,
    outputCount: resultProxies.length,
    dedupeCount: counters.dedupeCount,
    discardedCount: counters.discardedCount,
    infoCount: counters.infoCount,
    unknownCount: counters.unknownCount,
    fissionCount: counters.fissionCount
  };

  if (userConfig.withClassified) {
    return {
      proxies: resultProxies,
      classifiedNodes: effectiveItems,
      meta: { stats }
    };
  }

  return resultProxies;
}

/**
 * 执行纯净节点清洗与标准化流水线
 *
 * 阶段划分：Envelope 旁路（0）→ 前置安全门禁（1）→ 物理去重（2）→
 * 域名裂变与裂变后黑名单复查（3 / 3.5）→ 深度清洗打标（4）→
 * 过滤无效与说明节点（5）→ 智能排序（4.5）→ 重命名提交 → 交付构建与打包。
 * 累积统计经 counters sink 由各阶段函数显式写入。
 * @param {Array<object>} proxies 原始节点数组
 * @param {object} [userConfig={}] 用户自定义配置
 * @returns {Promise<Array<object>>} 清洗后的纯净节点数组（withClassified 时返回对象包装）
 */
async function runNodesPipeline(proxies = [], userConfig = {}) {
  const config = resolveConfig(userConfig);
  const logger = userConfig.logger;
  const initialProxies = Array.isArray(proxies) ? proxies : [];

  /** 全流水线累积统计（显式 sink）：由各阶段函数写入，最终随 meta.stats 原样输出 */
  const counters = {
    total: initialProxies.length,
    discardedCount: 0,
    dedupeCount: 0,
    fissionCount: 0,
    infoCount: 0,
    unknownCount: 0
  };

  // 0. 旁路接入: 只读 Envelope 与节点元数据提取 (零副作用，单节点异常隔离)
  runEnvelopeBypass(initialProxies, logger);

  // 1. 前置安全门禁：防御非法输入 + 用户黑名单检查 (必须在物理去重前执行，确保黑名单节点不抢先去重掉后续正常节点)
  let currentProxies = runSecurityGate(initialProxies, { config, logger, counters });

  // 2. 物理特征去重 (仅对未命中黑名单的合法候选节点去重)
  currentProxies = runDedupeStage(currentProxies, { config, logger, counters });

  // 3. 域名多 IP 节点裂变 (I/O 解析域名 -> Core 纯函数裂变)；3.5 裂变后黑名单复查 (防止域名解析为 IP 后绕过 blockServers)
  currentProxies = await runFissionStage(currentProxies, { config, logger, counters });

  // 4. 深度清洗打标与硬结构校验 (classifyNode 内置自包含黑名单保护，针对独立调用提供兜底)
  const classified = classifyAllNodes(currentProxies, config);

  // 5. 过滤被阻断或无效/说明节点
  const validItems = filterValidNodes(classified, { config, logger, counters });

  // 4.5 多维智能排序 (Core 纯函数)
  const effectiveItems = config.enableNodeSort
    ? sortNodes(validItems, config)
    : validItems;

  // 5. 统一计算动态序号与重命名计划，并完成两阶段冲突仲裁与最终名称提交
  const { isRenameEnabled, finalNames } = applyRenameStage(effectiveItems, config);

  // 交付构建：归组明细日志、ip-version 注入与最终打包
  const featureTexts = buildEffectiveFeatureTexts(config);
  const resultProxies = buildResultProxies(effectiveItems, {
    config, logger, finalNames, isRenameEnabled, featureTexts
  });

  return buildPipelineDelivery(resultProxies, effectiveItems, counters, userConfig);
}

/**
 * 同步节点清洗与打标流水线（供无异步 I/O 要求的场景或独立脚本使用）
 * 消除 strategy.js 中对清洗、去重、排序、重命名的重复实现。
 * @param {Array<object>} rawProxies 原始节点数组
 * @param {object} [userConfig={}] 用户配置参数
 * @returns {Array<object>} classifiedNodes (含已清洗的 proxy 引用)
 */
function cleanAndClassifyNodesSync(rawProxies = [], userConfig = {}) {
  const config = userConfig;
  const entries = [];

  rawProxies.forEach((rawProxy, index) => {
    if (!rawProxy || typeof rawProxy !== 'object' || Array.isArray(rawProxy)) return;
    const trustedCleaned = isTrustedCleanedNode(rawProxy);
    const trustedInternal = trustedCleaned || isTrustedSynthetic(rawProxy);
    const proxy = trustedInternal ? rawProxy : sanitizeExternalProxy(rawProxy);
    const rawName = getTrustedProxyMetadata(proxy, 'rawName') || proxy.name || '';
    if (matchUserBlacklist(proxy, rawName, config)) return;
    entries.push({ proxy, trustedCleaned, index });
  });

  if (config.enableDedupe && entries.some(entry => !entry.trustedCleaned)) {
    const preferred = [
      ...entries.filter(entry => entry.trustedCleaned),
      ...entries.filter(entry => !entry.trustedCleaned)
    ];
    const deduped = dedupeNodes(preferred.map(entry => entry.proxy), {
      isLowPriority: isLowPriorityForDedupe
    });
    const counts = new Map();
    for (const proxy of deduped) counts.set(proxy, (counts.get(proxy) || 0) + 1);
    const kept = new Set(deduped);
    const used = new Map();
    for (let i = entries.length - 1; i >= 0; i--) {
      const proxy = entries[i].proxy;
      const count = used.get(proxy) || 0;
      if (!kept.has(proxy) || count >= (counts.get(proxy) || 0)) entries.splice(i, 1);
      else used.set(proxy, count + 1);
    }
  }

  const regionDefs = getEnhancedRegionDefs();
  const featureRules = getFeatureRules(config);
  const classifiedEntries = entries.map(entry => ({
    ...entry,
    item: classifyNode(entry.proxy, config, { regionDefs, featureRules })
  })).filter(entry => !entry.item.skip);

  const existingItems = classifiedEntries
    .filter(entry => entry.trustedCleaned)
    .map(entry => ({ ...entry.item, preserveExistingName: true }));
  let newItems = classifiedEntries.filter(entry => !entry.trustedCleaned).map(entry => entry.item);
  if (config.enableNodeSort && newItems.length > 1) {
    newItems = sortNodes(newItems, config);
  }
  const classifiedNodes = [...existingItems, ...newItems];

  const isRenameEnabled = config.enableNodeRename !== false;
  const renamePlan = buildRenamePlan(classifiedNodes, isRenameEnabled ? config : { ...config, enableNodeRename: false });
  applyRenamePlan(classifiedNodes, renamePlan);
  for (const item of classifiedNodes) {
    markTrustedCleanedNode(item.proxy);
  }

  return classifiedNodes;
}

module.exports = {
  runNodesPipeline,
  cleanAndClassifyNodesSync
};

