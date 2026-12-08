/**
 * -----------------------------------------------------------------------------
 * 目标注册表 (TargetRegistry)
 * -----------------------------------------------------------------------------
 * `routing` 的 `to` 有四类写法（内核内置目标 / `@pool:<池名>` / 目录 `ref` 键 / 组名），
 * 合法目标又来自十余个来源（骨架组、池、派生哈希组、地区、大洲、用户组、组目录、服务键）。
 * 本模块把这些来源**收敛成一张表**，让解析（`resolve`）、合法性判定（`isValid`）
 * 与剪枝（`prune.js` 的存活 / 池依赖判定）消费同一份事实，新增一类目标只需在此登记。
 *
 * 登记顺序 = 判定优先级：先登记者先命中（与历史实现逐源判定的顺序一致）。
 * 条目字段：
 *   - `name`           规范目标名
 *   - `aliases`        可命中的写法（原始名 + 去装饰名，ref 键单独登记）
 *   - `refKey`         来自 `registries.groups` 的目录键（用于 `disabled` 结算），否则为 null
 *   - `poolDependent`  池为空 / 未激活时不建组，指向它的规则按设计跳过
 */

'use strict';

const {
  getEnhancedRegionDefs,
  getHashLbGroupNames,
  getRoundRobinLbGroupNames,
  getResiRegionGroupNames,
  CONTINENT_DEFS
} = require('../core/shared/regions');
const { POOL_NAMES, GATED_POOL_NAMES } = require('../data/default-pools');
const {
  GROUP_KEYS,
  groupName,
  skeletonGroupNames,
  poolDependentGroupNames
} = require('../data/catalog/identity');
const { ADS_GROUPS } = require('../config/catalog');
const { filterGroupsByDirection } = require('../config/groups');
const { resolvePoolDefinitions } = require('./pools');
const { stripGroupDecoration } = require('./presentation');

/** 内核保留目标：`to` 可直接使用，不参与策略组物化与改名 */
const BUILTIN_TARGETS = Object.freeze([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'COMPATIBLE',
  'MUTE',
  'GLOBAL'
]);

const POOL_PREFIX = '@pool:';

/**
 * 骨架常驻组：由拓扑按开关产出，`routing` 可直接引用（未产出时由剪枝层按设计跳过）。
 * 名单与顺序来自 `data/catalog/identity.js` 的单一身份表；`广告拦截` 不在此列——
 * 它由 ads 预设派生，存在性取决于分组声明。
 */
const SKELETON_GROUP_NAMES = Object.freeze(skeletonGroupNames());

/** 池依赖的骨架组：成员来自节点池，池为空 / 未激活时不建组 */
const POOL_DEPENDENT_GROUP_NAMES = Object.freeze(poolDependentGroupNames());

/** 服务注册表分类（与 `findService` 的查找范围同源） */
const SERVICE_CATEGORIES = Object.freeze(['ai', 'streaming', 'social', 'game', 'dev', 'system']);

function uniqueAliases(name) {
  return [...new Set([name, stripGroupDecoration(name)].filter(Boolean))];
}

/**
 * 单条登记原语：非 refKey 目标按 `source:name` 去重，ref 键条目单独进 refIndex
 * @param {object} registry 累积状态（entries / refIndex / seen）
 * @param {string} name 规范目标名
 * @param {string} source 来源类别（用作去重键前缀）
 * @param {object} [flags] refKey（目录键登记）/ poolDependent（池依赖标记）
 * @returns {object|null}
 */
function registerEntry(registry, name, source, flags = {}) {
  if (!name || typeof name !== 'string') return null;
  const key = flags.refKey || `${source}:${name}`;
  if (!flags.refKey && registry.seen.has(key)) return null;
  registry.seen.add(key);
  const entry = {
    name,
    aliases: uniqueAliases(name),
    refKey: flags.refKey || null,
    poolDependent: flags.poolDependent === true
  };
  registry.entries.push(entry);
  if (entry.refKey) registry.refIndex.set(entry.refKey, entry);
  return entry;
}

/** 登记内核保留目标（DIRECT / REJECT 等） */
function registerBuiltinTargets(registry) {
  for (const name of BUILTIN_TARGETS) {
    registerEntry(registry, name, 'builtin');
  }
}

/** 登记骨架常驻组（池依赖的骨架组带 poolDependent 标记） */
function registerSkeletonGroups(registry) {
  for (const name of SKELETON_GROUP_NAMES) {
    registerEntry(registry, name, 'skeleton', {
      poolDependent: POOL_DEPENDENT_GROUP_NAMES.includes(name)
    });
  }
}

/**
 * 解析并登记节点池：解析失败时退回内置池名，避免在剪枝阶段重复抛出配置期错误
 * @param {object} registry 累积状态
 * @param {object} config 用户配置（池定义）
 * @param {boolean} strictPools 池定义非法时是否抛错
 * @returns {Array<object>} 已生效的池定义（供 `@pool:` 解析）
 */
function registerPoolTargets(registry, config, strictPools) {
  let poolDefs = [];
  try {
    poolDefs = resolvePoolDefinitions(config);
  } catch (err) {
    if (strictPools) throw err;
  }
  for (const def of poolDefs) {
    registerEntry(registry, def.name, 'pool', { poolDependent: true });
  }
  for (const name of Object.values(POOL_NAMES)) {
    registerEntry(registry, name, 'pool', { poolDependent: true });
  }
  return poolDefs;
}

/** 登记派生组名：哈希 / 轮询负载均衡与家宽地区组（缺席由剪枝层按设计跳过） */
function registerDerivedGroups(registry) {
  for (const name of getHashLbGroupNames()) {
    registerEntry(registry, name, 'hashLb');
  }

  for (const name of getRoundRobinLbGroupNames()) {
    registerEntry(registry, name, 'rrLb');
  }

  for (const name of getResiRegionGroupNames()) {
    registerEntry(registry, name, 'resiRegion');
  }
}

/** 登记地区组与大洲组：展示名与简称各登记一条 */
function registerRegionGroups(registry) {
  for (const region of getEnhancedRegionDefs()) {
    if (region.groupName) registerEntry(registry, region.groupName, 'region');
    if (region.name) registerEntry(registry, region.name, 'region');
  }

  for (const continent of CONTINENT_DEFS) {
    if (continent.groupName) registerEntry(registry, continent.groupName, 'continent');
    if (continent.name) registerEntry(registry, continent.name, 'continent');
  }
}

/** 登记用户自定义策略组：按流量方向筛选声明 */
function registerUserGroups(registry, config, dir) {
  for (const group of filterGroupsByDirection(config.groups, dir)) {
    if (group && typeof group === 'object' && group.name) registerEntry(registry, group.name, 'user');
  }
}

/**
 * 登记目录组：ref 键单独登记（用于 disabled 结算与改名解析），
 * ref 键与规范名不同时补进别名（`{ ref: <键> }` 可直接命中）
 */
function registerDirectoryGroups(registry, registries) {
  for (const [refKey, group] of Object.entries(registries.groups || {})) {
    if (!group) continue;
    registerEntry(registry, group.name || refKey, 'directory', { refKey });
    const entry = registry.refIndex.get(refKey);
    if (entry && refKey !== entry.name) entry.aliases.push(refKey);
  }
}

/** 登记服务键：逐分类键、专项、聚合组与广告拦截（与 findService 的查找口径一致） */
function registerServiceTargets(registry, registries) {
  for (const category of SERVICE_CATEGORIES) {
    for (const key of Object.keys(registries[category] || {})) registerEntry(registry, key, 'service');
  }
  for (const key of Object.keys(registries.specialized || {})) registerEntry(registry, key, 'service');
  for (const item of Object.values(registries.aggregates || {})) {
    if (item) registerEntry(registry, item.refKey || item.key, 'service');
  }
  for (const key of Object.keys(ADS_GROUPS)) registerEntry(registry, key, 'service');
}

/**
 * 按登记顺序查找目标（原始名或去装饰名任一命中）
 * @param {Array<object>} entries 登记条目表
 * @param {string} value 目标写法
 * @returns {object|null}
 */
function lookupEntry(entries, value) {
  const clean = stripGroupDecoration(value);
  for (const entry of entries) {
    if (entry.aliases.includes(value) || entry.aliases.includes(clean)) return entry;
  }
  return null;
}

/** ref 键已在 groups 中关闭时 fail-closed 抛错 */
function ensureEnabledEntry(entry, raw, disabled) {
  if (entry && entry.refKey && disabled.has(entry.refKey)) {
    throw new Error(`routing: 目标组「${raw}」已在 groups 中被禁用 (disabled: true)`);
  }
}

/**
 * 解析 `@pool:` 写法为池的规范名：池名缺失 / 不存在 / 被门控分别给出指向原因的报错
 * @param {Array<object>} poolDefs 已生效的池定义
 * @param {string} value 以 `@pool:` 开头的目标写法
 * @returns {string}
 */
function resolvePoolTarget(poolDefs, value) {
  const poolName = value.slice(POOL_PREFIX.length).trim();
  if (!poolName) {
    throw new Error('routing: `@pool:` 后缺少池名');
  }
  const def = poolDefs.find(item => item.name === poolName);
  if (def) return def.name;
  const available = poolDefs.filter(item => item.builtin).map(item => item.name).join(' / ') || '无';
  // 已知但被门控的池：用户不是拼错了名字，而是没开开关，报出开关而不是让他翻文档
  if (GATED_POOL_NAMES.includes(poolName)) {
    throw new Error(
      `routing: 节点池「${poolName}」未启用：内置隔离池需开启 \`enableIsolation: true\` 才生效` +
      `（当前可用内置池：${available}）`
    );
  }
  throw new Error(`routing: 节点池「${poolName}」不存在（当前可用内置池：${available}；自定义池见 pools）`);
}

/**
 * 判定目标写法是否合法（不合法返回 false，已禁用则 fail-closed 抛错）
 * @param {object} registry 累积状态
 * @param {Set<string>} disabled 已关闭的目录 ref 键
 * @param {string} value 目标写法
 * @returns {boolean}
 */
function isValidTarget(registry, disabled, value) {
  const entry = lookupEntry(registry.entries, value);
  if (!entry) return false;
  ensureEnabledEntry(entry, value, disabled);
  return true;
}

/**
 * 解析 `to` 为目标名：内置目标 → `@pool:` → 目录 ref 键 → 注册表命中
 * @param {Array<object>} poolDefs 已生效的池定义
 * @param {object} registry 累积状态
 * @param {Set<string>} disabled 已关闭的目录 ref 键
 * @param {string} raw 原始写法
 * @returns {string}
 */
function resolveTarget(poolDefs, registry, disabled, raw) {
  const value = String(raw).trim();
  const upper = value.toUpperCase();
  if (BUILTIN_TARGETS.includes(upper)) return upper;

  if (value.startsWith(POOL_PREFIX)) return resolvePoolTarget(poolDefs, value);

  // 目录 ref 键优先：解析为组的规范名（改名不断链）
  const refEntry = registry.refIndex.get(value);
  if (refEntry) {
    ensureEnabledEntry(refEntry, value, disabled);
    return refEntry.name;
  }

  if (isValidTarget(registry, disabled, value)) return value;

  throw new Error(`routing: 目标组「${value}」未声明或不存在（可用内置目标: DIRECT / REJECT 等，或现有策略组/地区组名）`);
}

/**
 * 目标是否属于「池依赖组」（池为空 / 未激活时允许缺席）
 * @param {object} registry 累积状态
 * @param {string} value 目标写法
 * @returns {boolean}
 */
function isPoolDependentTarget(registry, value) {
  const entry = lookupEntry(registry.entries, value);
  return Boolean(entry && entry.poolDependent);
}

/**
 * 构建目标注册表
 *
 * @param {object} [params]
 * @param {object} [params.config={}] 用户配置（池定义 / 用户组 / 方向）
 * @param {object} [params.registries={}] `ServiceCatalog#toRegistries()` 的投影
 * @param {string} [params.direction] split / return（缺省按 config.trafficDirection）
 * @param {Set<string>|string[]} [params.disabledRefs] 已关闭的目录 ref 键
 * @param {boolean} [params.strictPools=true] 池定义非法时是否抛错（剪枝层不重复报错）
 * @returns {object} 注册表查询接口
 */
function createTargetRegistry({
  config = {},
  registries = {},
  direction,
  disabledRefs,
  strictPools = true
} = {}) {
  const dir = direction === 'return' ? 'return' : 'split';
  const disabled = disabledRefs instanceof Set
    ? disabledRefs
    : new Set(Array.isArray(disabledRefs) ? disabledRefs : []);

  const registry = { entries: [], refIndex: new Map(), seen: new Set() };

  // 登记顺序 = 判定优先级：先登记者先命中（与历史实现逐源判定的顺序一致）
  registerBuiltinTargets(registry);
  registerSkeletonGroups(registry);
  // 下载策略已从骨架组身份表移出，但仍是可解析的内置业务组
  registerEntry(registry, groupName(GROUP_KEYS.download), 'download');
  const poolDefs = registerPoolTargets(registry, config, strictPools);
  registerDerivedGroups(registry);
  registerRegionGroups(registry);
  registerUserGroups(registry, config, dir);
  registerDirectoryGroups(registry, registries);
  registerServiceTargets(registry, registries);

  return {
    builtinNames: BUILTIN_TARGETS,
    resolve: raw => resolveTarget(poolDefs, registry, disabled, raw),
    isValid: value => isValidTarget(registry, disabled, value),
    isPoolDependent: value => isPoolDependentTarget(registry, value)
  };
}

module.exports = {
  createTargetRegistry,
  BUILTIN_TARGETS,
  SKELETON_GROUP_NAMES,
  POOL_PREFIX
};
