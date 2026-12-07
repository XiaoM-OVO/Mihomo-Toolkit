/**
 * -----------------------------------------------------------------------------
 * Mihomo-Toolkit: 声明式策略组拓扑装配引擎 (Topology Engine)
 * -----------------------------------------------------------------------------
 * 职责：
 * 1. 解析用户声明式策略组 DSL 配置 (groups)；
 * 2. 严格透传 Mihomo 原生配置字段 (type, url, interval, tolerance, strategy 等)；
 * 3. 驱动 matcher 进行节点筛选与黑名单剔除，求值计算各策略组节点清单；
 * 4. 解析策略组引用宏符号 (@matchedNodes, @residential, @allStandard, @defaultProxy 等)；
 * 5. 执行拓扑有向图环路检测 (Cycle Detection)，防范死循环与配置死锁；
 * 6. 支持出厂内置组的声明式覆盖 (Override) 与全新策略组追加 (Append)。
 */

const { filterNodes, SUPPORTED_GROUP_TYPES } = require('./matcher');
const { resolveMacro, formatMacroHints } = require('./macros');
const { stripGroupDecoration } = require('./presentation');
const { FIELDS_BY_KEY } = require('../data');
const { GROUP_KEYS, groupName } = require('../data/catalog/identity');

/** Mihomo 内置代理目标，非组引用，不参与悬空目标告警 */
const BUILTIN_PROXY_TARGETS = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'COMPATIBLE', 'PASS', 'GLOBAL']);

/** 默认测速参数取自字段注册表（单一真相源，避免与配置默认值多处漂移） */
const DEFAULT_TEST_URL = FIELDS_BY_KEY.testURL.default;
const DEFAULT_INTERVAL = FIELDS_BY_KEY.testInterval.default;
const DEFAULT_TOLERANCE = FIELDS_BY_KEY.testTolerance.default;

/**
 * 模式与默认代理目标映射表
 */
const DEFAULT_MODE_MAP = {
  auto: groupName(GROUP_KEYS.auto),
  manual: groupName(GROUP_KEYS.manual),
  fallback: groupName(GROUP_KEYS.fallback),
  direct: 'DIRECT',
  reject: 'REJECT'
};

/**
 * 数组去重且保序
 * @param {Array<any>} arr
 * @returns {Array<any>}
 */
function dedupe(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter(Boolean))];
}

/**
 * 检测策略组之间的循环依赖 (DAG Cycle Detection)
 * @param {Array<object>} groups 策略组列表
 * @returns {{ hasCycle: boolean, cycles: Array<Array<string>> }}
 */
function detectGroupCycles(groups = []) {
  if (!Array.isArray(groups) || groups.length === 0) {
    return { hasCycle: false, cycles: [] };
  }

  const groupNames = new Set(groups.map(g => g?.name).filter(Boolean));
  // 建立规范化组名映射 (支持去装饰匹配)
  const canonicalMap = new Map();
  for (const g of groups) {
    if (!g || !g.name) continue;
    canonicalMap.set(g.name, g.name);
    const stripped = stripGroupDecoration(g.name);
    if (!canonicalMap.has(stripped)) {
      canonicalMap.set(stripped, g.name);
    }
    canonicalMap.set(stripped.toLowerCase(), g.name);
  }

  // 建立邻接表：仅记录组与组之间的引用边
  const adj = new Map();
  for (const g of groups) {
    if (!g || !g.name) continue;
    const targets = [];
    for (const p of (Array.isArray(g.proxies) ? g.proxies : [])) {
      if (typeof p !== 'string') continue;
      const strippedP = stripGroupDecoration(p);
      const targetGroup = canonicalMap.get(p) || canonicalMap.get(strippedP) || canonicalMap.get(strippedP.toLowerCase());
      if (targetGroup && targetGroup !== g.name && stripGroupDecoration(targetGroup) !== stripGroupDecoration(g.name)) {
        targets.push(targetGroup);
      }
    }
    adj.set(g.name, dedupe(targets));
  }

  const visited = new Set();
  const inStack = new Set();
  const cycles = [];

  function dfs(curr, path) {
    visited.add(curr);
    inStack.add(curr);
    path.push(curr);

    const neighbors = adj.get(curr) || [];
    for (const n of neighbors) {
      if (!visited.has(n)) {
        dfs(n, path);
      } else if (inStack.has(n)) {
        const startIdx = path.indexOf(n);
        if (startIdx !== -1) {
          cycles.push(path.slice(startIdx).concat(n));
        }
      }
    }

    path.pop();
    inStack.delete(curr);
  }

  for (const name of groupNames) {
    if (!visited.has(name)) {
      dfs(name, []);
    }
  }

  return {
    hasCycle: cycles.length > 0,
    cycles
  };
}

/**
 * 展开策略组引用宏符号与节点列表
 * @param {object} params
 * @param {Array<string>} params.declaredProxies 用户声明的 proxies 列表
 * @param {Array<string>} params.matchedNodeNames 通过 match/exclude 筛选出的节点名列表
 * @param {object} params.macroContext 宏替换上下文
 * @returns {Array<string>}
 */
function resolveGroupProxies({
  declaredProxies = [],
  matchedNodeNames = [],
  macroContext = {},
  knownGroups = null,
  physicalNodeNames = null,
  logger = null
}) {
  const resolved = [];

  // 若用户未声明 proxies，默认交付所有匹配到的节点
  if (!Array.isArray(declaredProxies) || declaredProxies.length === 0) {
    return matchedNodeNames.length > 0 ? [...matchedNodeNames] : [];
  }

  const macroCtx = { ...macroContext, matchedNodeNames };

  for (const item of declaredProxies) {
    if (!item || typeof item !== 'string') continue;
    const token = item.trim();
    const tokenLower = token.toLowerCase();

    // 0. 节点池引用：`@pool:<池名>` 展开为池成员（load-balance 需要节点列表，不能只给池组名）
    //    池名存在性已在装载期 fail-closed；此处只处理「已声明但当前为空 / 未启用」的合法跳过
    if (tokenLower.startsWith('@pool:')) {
      const poolName = token.slice('@pool:'.length).trim();
      const members = macroCtx.pools ? macroCtx.pools[poolName] : null;
      if (Array.isArray(members) && members.length > 0) {
        resolved.push(...members);
      }
      continue;
    }

    // 1. 已登记宏：别名与求值口径统一来自 ./macros（与配方校验器共用同一真相源）
    const macroValues = resolveMacro(tokenLower, macroCtx);
    if (macroValues !== null) {
      resolved.push(...macroValues);
      continue;
    }

    // 2. 未命中任何已知宏的 `@` 符号：配置错误，fail-closed（禁止退化为字面组名或静默跳过）
    if (token.startsWith('@')) {
      throw new Error(
        `[groups] 未知宏「${token}」，可用宏：${formatMacroHints()}（完整别名与含义见 docs/CONFIGURATION.md）`
      );
    }

    // 3. 非宏 token：按「物理节点 / 已知组 / 内置目标」归一化
    let target = token;
    const isPhysical = physicalNodeNames && physicalNodeNames.has(token);
    if (!isPhysical) {
      const stripped = stripGroupDecoration(token);
      const knownTarget = knownGroups && (
        knownGroups.get(token) ||
        knownGroups.get(tokenLower) ||
        knownGroups.get(stripped) ||
        knownGroups.get(stripped.toLowerCase())
      );
      if (knownTarget) {
        target = knownTarget;
      } else if (token !== stripped) {
        target = stripped;
      } else if (!BUILTIN_PROXY_TARGETS.has(token.toUpperCase()) && logger && typeof logger.warn === 'function') {
        // 既非物理节点、也非已知组或内置目标：保留 token 交由 prune 兜底，但显式告警（避免静默悬空）
        logger.warn(`⚠️ 目标「${token}」不是物理节点、已知策略组或内置目标，可能在生成配置中悬空`);
      }
    }
    resolved.push(target);
  }

  return dedupe(resolved);
}

/**
 * 求解单个声明式策略组配置
 * @param {object} groupDef 声明式策略组定义
 * @param {object} context 求解上下文
 * @returns {object|null} Mihomo 标准 proxy-group 对象
 */
function evaluateGroupDefinition(groupDef, context = {}) {
  if (!groupDef || typeof groupDef !== 'object') return null;

  const rawName = String(groupDef.name || '').trim();
  if (!rawName) return null;
  const name = rawName;
  const cleanName = stripGroupDecoration(rawName);

  const {
    classifiedNodes = [],
    buckets = {},
    userConfig = {},
    activeRegionGroups = [],
    existingGroups = [],
    groups = []
  } = context;

  // 1. 规范化组类型 (Mihomo 原生类型，支持继承已有骨架组类型)
  //    非法类型已在装载期 fail-closed，引擎内不再静默降级为 select。
  const existingGroup = context.existingGroupMap?.get(cleanName.toLowerCase());
  const rawType = groupDef.type
    ? String(groupDef.type).toLowerCase().trim()
    : (existingGroup?.type || 'select');
  if (!SUPPORTED_GROUP_TYPES.has(rawType)) {
    throw new Error(`[groups] 策略组「${groupDef.name || cleanName}」.type: 未知策略组类型「${rawType}」`);
  }

  // 2. 节点匹配与筛选 (声明式 DSL 仅支持 match/exclude 配方，不再提供 pool/tag 组级捷径)
  let matchedNodeNames = [];
  if (groupDef.match || groupDef.exclude) {
    const matched = filterNodes(classifiedNodes, {
      match: groupDef.match,
      exclude: groupDef.exclude
    });
    matchedNodeNames = matched.map(item => item.proxy?.name || item.rawName).filter(Boolean);
  }

  // 3. 构建宏上下文 (地区/家宽/中国分流等口径一律由调用方显式传入，禁止在此启发式推断)
  const defaultProxy = DEFAULT_MODE_MAP[userConfig.defaultProxyMode] || groupName(GROUP_KEYS.auto);
  const resiGroup = context.residentialGroup
    || ((userConfig.enableIsolation && buckets.residential?.length) ? [groupName(GROUP_KEYS.residential)] : []);
  const domesticGroup = context.domesticGroup || [];
  const nonCnRegions = context.nonCnRegions || [];

  // `@preferredRegions` 口径：组声明中的地区 id 经调用方显式传入的 regionNames 映射为地区组名，
  // 与内置配方 (AI/Crypto 等) 的「preferredRegions → regionNames」展开保持同一事实源。
  const regionNames = context.regionNames || {};
  const preferredRegions = Array.isArray(groupDef.preferredRegions)
    ? groupDef.preferredRegions.map(id => regionNames[id] || id)
    : [];

  const macroContext = {
    residential: buckets.residential || [],
    residentialGroup: resiGroup,
    allStandard: buckets.allStandard || [],
    highMulti: buckets.highMulti || [],
    special: buckets.special || [],
    activeRegions: activeRegionGroups || [],
    defaultProxy,
    standardOptions: context.standardOptions || [],
    domesticGroup,
    cnCoreGroups: context.cnCoreGroups || [],
    downloadGroup: context.downloadGroup || [],
    nonCnRegions,
    preferredRegions,
    pools: context.poolMembers || {}
  };

  const physicalNodeNames = new Set(
    (classifiedNodes || []).map(item => item.proxy?.name || item.rawName).filter(Boolean)
  );

  // 已知组名注册表：原始名 / 小写名 / 去装饰名 / 去装饰小写名 四种键统一映射到真实组名
  // 全部键按小写归一，修复 `proxies: ['chatgpt']` 无法命中「ChatGPT」组的大小写问题。
  const knownGroups = new Map();
  const registerKnownGroup = (candidate) => {
    if (!candidate) return;
    const realName = candidate;
    const stripped = stripGroupDecoration(candidate);
    knownGroups.set(candidate, realName);
    knownGroups.set(candidate.toLowerCase(), realName);
    knownGroups.set(stripped, realName);
    knownGroups.set(stripped.toLowerCase(), realName);
  };
  if (Array.isArray(existingGroups)) {
    existingGroups.forEach(g => registerKnownGroup(g?.name));
  }
  if (Array.isArray(groups)) {
    groups.forEach(g => registerKnownGroup(g?.name));
  }
  (activeRegionGroups || []).forEach(registerKnownGroup);

  // 4. 组装并去重 proxies
  let proxies = resolveGroupProxies({
    declaredProxies: groupDef.proxies,
    matchedNodeNames,
    macroContext,
    knownGroups,
    physicalNodeNames,
    logger: context.logger || null
  });

  // 4.1 成员增量注入 (prepend / append)
  //     基础成员 = 声明自带的成员来源（proxies / match / exclude）解析结果；
  //     若声明自身不提供成员来源，则沿用同名既有组（内置组或清单中此前已求值的同名组）的成员，
  //     从而支持「只写增量、不重抄模板」的嵌套写法。
  const prependTokens = Array.isArray(groupDef.prepend) ? groupDef.prepend : [];
  const appendTokens = Array.isArray(groupDef.append) ? groupDef.append : [];
  if (prependTokens.length > 0 || appendTokens.length > 0) {
    const ownsMembers = (
      (Array.isArray(groupDef.proxies) && groupDef.proxies.length > 0) ||
      Boolean(groupDef.match) || Boolean(groupDef.exclude)
    );
    const baseGroup = existingGroup || context.resolvedGroupMap?.get(cleanName.toLowerCase());
    if (!ownsMembers && baseGroup && Array.isArray(baseGroup.proxies)) {
      proxies = [...baseGroup.proxies];
    }
    const resolveIncrement = (tokens) => resolveGroupProxies({
      declaredProxies: tokens,
      matchedNodeNames,
      macroContext,
      knownGroups,
      physicalNodeNames,
      logger: context.logger || null
    });
    if (prependTokens.length > 0) {
      proxies = dedupe([...resolveIncrement(prependTokens), ...proxies]);
    }
    if (appendTokens.length > 0) {
      proxies = dedupe([...proxies, ...resolveIncrement(appendTokens)]);
    }
  }

  // 5. 组装基础 proxy-group 对象 (零字段丢失)
  const result = {
    name,
    type: rawType,
    proxies
  };

  // 6. 原生测速与调度属性透传
  const testURL = groupDef.url || userConfig.testURL || DEFAULT_TEST_URL;
  const testInterval = groupDef.interval || userConfig.testInterval || DEFAULT_INTERVAL;
  const testTolerance = groupDef.tolerance || userConfig.testTolerance || DEFAULT_TOLERANCE;

  if (rawType === 'url-test') {
    Object.assign(result, {
      url: testURL,
      interval: testInterval,
      tolerance: testTolerance,
      lazy: groupDef.lazy !== undefined ? Boolean(groupDef.lazy) : true
    });
  } else if (rawType === 'fallback') {
    Object.assign(result, {
      url: testURL,
      interval: testInterval,
      lazy: groupDef.lazy !== undefined ? Boolean(groupDef.lazy) : true
    });
  } else if (rawType === 'load-balance') {
    Object.assign(result, {
      strategy: groupDef.strategy || 'consistent-hashing',
      url: testURL,
      interval: testInterval,
      lazy: groupDef.lazy !== undefined ? Boolean(groupDef.lazy) : true
    });
  }

  // 7. 其它原生布尔与扩展字段透传
  //    注：icon / emoji / rules 一律不透传——icon 与 emoji 由展示层 (presentation) 统一解析渲染，
  //    rules 由分流流水线读取 userConfig.groups 原始声明；禁止在策略组对象上挂 _ 前缀隐式通道。
  if (typeof groupDef.hidden === 'boolean') result.hidden = groupDef.hidden;
  if (groupDef.filter) result.filter = groupDef.filter;
  if (groupDef['exclude-filter']) result['exclude-filter'] = groupDef['exclude-filter'];

  return result;
}

/**
 * 批量求解与装配自定义策略组
 * @param {object} params
 * @param {Array<object>} params.groups 用户声明式策略组配置列表
 * @param {Array<object>} [params.existingGroups=[]] 已存在的骨架策略组列表
 * @param {Array<object>} [params.classifiedNodes=[]] 已打标清洗的节点列表
 * @param {object} [params.buckets={}] 现有分发桶
 * @param {object} [params.userConfig={}] 用户配置对象
 * @param {object} [params.logger=null] 日志记录器
 * @returns {{
 *   evaluated: Array<{ decl: object, group: object }>,
 *   evaluatedGroups: Array<object>,
 *   cycles: Array<Array<string>>
 * }} `evaluated` 保留「声明 → 求值结果」的一一对应（跳过的非法声明不占位），
 *    `evaluatedGroups` 为同一批结果的组对象视图，供只关心成员的调用方使用。
 */
function evaluateCustomTopology({
  groups = [],
  existingGroups = [],
  classifiedNodes = [],
  buckets = {},
  userConfig = {},
  standardOptions = [],
  residentialGroup = [],
  activeRegionGroups = [],
  regionNames = {},
  nonCnRegions = [],
  domesticGroup = [],
  poolMembers = {},
  logger = null
} = {}) {
  if (!Array.isArray(groups) || groups.length === 0) {
    return { evaluated: [], evaluatedGroups: [], cycles: [] };
  }

  const existingGroupMap = new Map();
  // 已求值组注册表：既包含既有骨架组，也随循环累积本批次先前求值的组，
  // 供「只写 prepend/append、不写成员来源」的条目解析基础成员。
  const resolvedGroupMap = new Map();
  for (const g of existingGroups) {
    if (!g || !g.name) continue;
    existingGroupMap.set(g.name.toLowerCase(), g);
    existingGroupMap.set(stripGroupDecoration(g.name).toLowerCase(), g);
    resolvedGroupMap.set(g.name.toLowerCase(), g);
    resolvedGroupMap.set(stripGroupDecoration(g.name).toLowerCase(), g);
  }

  const context = {
    classifiedNodes,
    buckets,
    userConfig,
    activeRegionGroups,
    regionNames,
    standardOptions,
    residentialGroup,
    domesticGroup,
    nonCnRegions,
    existingGroups,
    existingGroupMap,
    resolvedGroupMap,
    poolMembers,
    groups,
    logger
  };

  // 「声明 → 求值结果」成对保留：非法声明会被跳过，若调用方按下标自行配对必然错位
  const evaluated = [];

  for (const def of groups) {
    // 组声明已在装载期通过 schema 校验，构建异常直接上抛（不再 warn + skip 软失败）
    const group = evaluateGroupDefinition(def, context);
    if (group) {
      evaluated.push({ decl: def, group });
      resolvedGroupMap.set(group.name.toLowerCase(), group);
      resolvedGroupMap.set(stripGroupDecoration(group.name).toLowerCase(), group);
    }
  }

  const evaluatedGroups = evaluated.map(entry => entry.group);

  // 环路检测 (包含已存在策略组与新增策略组的全景图)
  const combinedAll = [...existingGroups, ...evaluatedGroups];
  const { hasCycle, cycles } = detectGroupCycles(combinedAll);
  if (hasCycle) {
    const cycleDesc = cycles.map(c => c.join(' -> ')).join(' | ');
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`⚠️ 检测到策略组存在循环依赖：${cycleDesc}`);
    }
    throw new Error(`[groups] 检测到策略组存在循环依赖 (Cycle Dependency): ${cycleDesc}`);
  }


  return {
    evaluated,
    evaluatedGroups,
    cycles
  };
}

module.exports = {
  DEFAULT_MODE_MAP,
  detectGroupCycles,
  resolveGroupProxies,
  evaluateGroupDefinition,
  evaluateCustomTopology
};
