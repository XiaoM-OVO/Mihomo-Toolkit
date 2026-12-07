/**
 * 策略组拓扑与分发结构生成器
 *
 * 负责大区智能折叠、功能策略组构建（AI、流媒体、游戏等）、节点入桶路由以及自定义分组注入。
 */

const { getEnhancedRegionDefs, CONTINENT_DEFS } = require('../core/shared/regions');
const { getTrustedProxyMetadata } = require('../core/node-trust');
const { FIELDS_BY_KEY } = require('../data');
const { ADS_GROUPS, DOWNLOAD_GROUPS, SKELETON_GROUP_DEFS } = require('../config/catalog');
const { evaluateCustomTopology, evaluateGroupDefinition, DEFAULT_MODE_MAP } = require('./topology-engine');
const { filterGroupsByDirection } = require('../config/groups');
const { resolvePoolDefinitions, createPoolMatchers } = require('./pools');
const { POOL_NAMES, BUILTIN_POOL_DEFS } = require('../data/default-pools');
const {
  GROUP_KEYS,
  groupName,
  groupKeyOfName
} = require('../data/catalog/identity');
// 目标组名归一化工具与展示层 (presentation) 共用同一实现，避免装饰剥离规则两侧漂移。
const { stripGroupDecoration, NON_CN_EXCLUDED_GROUPS, CN_CORE_PROXY_GROUPS } = require('./presentation');

// 组名唯一来源是身份表（池名再由池表投影），避免同一名字在两处各写一遍
const HIGH_MULTI_GROUP = groupName(GROUP_KEYS.highMulti);
const EXPERIMENTAL_GROUP = groupName(GROUP_KEYS.experimental);

// 由专用分支/策略独立维护的桶，通用 featurePools 遍历不重复入桶
const DEDICATED_FEATURE_POOLS = new Set(['residential', 'lowMulti', 'experimental']);

function dedupe(arr) {
  return [...new Set(arr)];
}

function addToBucket(bucket, item) {
  if (Array.isArray(bucket) && !bucket.includes(item)) {
    bucket.push(item);
  }
}

const buildSelect = (name, proxies, hidden = false) => ({
  name,
  type: 'select',
  proxies: dedupe(proxies),
  hidden
});

// 目标组名归一化：剥离前导 Emoji / 符号装饰后精确比对（既兼容「🤖 ChatGPT」这类带图标前缀的书写习惯，
// 又杜绝「节点」这类短目标名通过子串匹配误命中「香港节点」等多个无关策略组）。
// 具体实现 stripGroupDecoration 由展示层 (presentation) 提供，两处共用同一规则，避免漂移。

/**
 * 按「归一化精确匹配」解析目标策略组，禁止子串模糊命中。
 * @param {Array<object>} groups 现有策略组列表
 * @param {string} rawTarget 目标组名（允许带 Emoji/图标前缀）
 * @returns {object|null}
 */
function resolveTargetGroup(groups, rawTarget) {
  const target = stripGroupDecoration(rawTarget).toLowerCase();
  if (!target) return null;
  return groups.find(g => stripGroupDecoration(g.name).toLowerCase() === target) || null;
}

/** AI 大类偏好地区：用户全局覆写优先，其次条目默认值 */
function resolveAiPreferredRegions(entry, userConfig) {
  return Array.isArray(userConfig.aiPreferredRegions) && userConfig.aiPreferredRegions.length > 0
    ? userConfig.aiPreferredRegions
    : entry.preferredRegions;
}

function preferredRegionNames(entry, regionNames) {
  return (entry.preferredRegions || []).map(id => regionNames[id]).filter(Boolean);
}

/**
 * 内置应用策略组的分类配方来源（数据表）
 *
 * 每个分类只需登记四件事：从哪个注册表取条目、缺省 proxies 模板、是否回传
 * preferredRegions、以及必要的条目覆写。新增分类时在此表追加一项即可，
 * 不再复制 `recipes.push` 的字段组装逻辑。
 */
const BUILTIN_RECIPE_SOURCES = [
  {
    entries: registries => Object.values(registries.ai || {}),
    preferredRegions: (entry, ctx) => resolveAiPreferredRegions(entry, ctx.userConfig),
    resolveProxies: (entry, ctx) => {
      if (entry.proxies) return entry.proxies;
      const prefList = resolveAiPreferredRegions(entry, ctx.userConfig);
      const servicePreferred = (prefList || []).map(id => ctx.regionNames[id]).filter(Boolean);
      // 自定义条目多半只给了 reg，回落「偏好地区 + 特征桶」内置模板
      return [
        '@residentialGroup',
        ...servicePreferred,
        ...(ctx.buckets[entry.tag] || ctx.buckets[entry.pool] || []),
        '@defaultProxy',
        'DIRECT'
      ];
    }
  },
  {
    entries: registries => Object.values(registries.streaming || {}),
    preferredRegions: entry => entry.preferredRegions,
    resolveProxies: (entry, ctx) => entry.proxies || [
      ...(ctx.buckets[entry.pool] || ctx.buckets[entry.tag] || []),
      ...preferredRegionNames(entry, ctx.regionNames),
      '@standardOptions',
      'DIRECT'
    ]
  },
  {
    entries: registries => Object.values(registries.social || {}),
    resolveProxies: (entry, ctx) => entry.proxies || [
      ...(ctx.buckets[entry.pool] || ctx.buckets[entry.tag] || []),
      ...preferredRegionNames(entry, ctx.regionNames),
      '@standardOptions',
      'DIRECT'
    ]
  },
  {
    entries: registries => Object.values(registries.aggregates || {})
      .filter(agg => agg && agg.category === 'game'),
    resolveProxies: entry => entry.proxies
  },
  {
    entries: registries => Object.values(registries.dev || {}),
    preferredRegions: entry => entry.preferredRegions,
    resolveProxies: (entry, ctx) => {
      if (entry.proxies) return entry.proxies;
      const pref = preferredRegionNames(entry, ctx.regionNames);
      return pref.length > 0 ? [...pref, '@defaultProxy', 'DIRECT'] : ['@standardOptions', 'DIRECT'];
    }
  },
  {
    entries: registries => Object.values(registries.specialized || {}),
    preferredRegions: entry => entry.preferredRegions,
    resolveProxies: (entry, ctx) => {
      // WebRTC 回国模式使用固定配方
      if (entry.key === 'webrtc' && ctx.userConfig.trafficDirection === 'return') {
        return [
          'DIRECT',
          '@defaultProxy',
          groupName(GROUP_KEYS.manual),
          groupName(GROUP_KEYS.auto),
          '@activeRegions'
        ];
      }
      return entry.proxies ? [...entry.proxies] : ['@standardOptions', 'DIRECT'];
    }
  },
  {
    entries: registries => Object.values(registries.system || {}),
    resolveProxies: entry => entry.proxies || ['DIRECT', '@standardOptions']
  },
  {
    entries: registries => {
      // ad-block / anti-ad 两条规则来源声明的是同一个组名
      const ads = (registries.groups || {})['ad-block'] || ADS_GROUPS['ad-block'];
      return ads ? [ads] : [];
    },
    resolveProxies: entry => entry.proxies
  }
];

/**
 * 声明式构建全量内置应用策略组配方 (Recipes)
 * @param {object} params
 * @param {object} params.userConfig
 * @param {object} params.effectiveRegistries
 * @param {object} params.regionNames
 * @param {Array<string>} params.activeRegionGroups
 * @param {object} params.buckets
 * @param {Set<string>} params.referencedTargets 被分流规则实际引用到的目标组名（去装饰）
 * @returns {Array<object>} 声明式策略组配方列表
 */
function buildBuiltinAppRecipes({
  userConfig = {},
  effectiveRegistries = {},
  regionNames = {},
  buckets = {},
  referencedTargets = new Set()
}) {
  const ctx = { userConfig, regionNames, buckets };
  const recipes = [];

  // 建组口径：只有「被规则引用到的目标」才建组，组不再由开关直接驱动。
  // 配方直接取自 catalog 条目，因此这里生成的组与用户 `groups: [{ ref: <键> }]`
  // 引用到的声明完全同构——同一份定义，不是两条路径。
  for (const source of BUILTIN_RECIPE_SOURCES) {
    for (const entry of source.entries(effectiveRegistries, ctx)) {
      if (!entry || !referencedTargets.has(entry.name)) continue;
      const recipe = {
        name: entry.name,
        type: entry.type || 'select',
        match: entry.match,
        exclude: entry.exclude,
        proxies: source.resolveProxies(entry, ctx)
      };
      if (source.preferredRegions) {
        recipe.preferredRegions = source.preferredRegions(entry, ctx);
      }
      recipes.push(recipe);
    }
  }

  return recipes;
}

/**
 * 节点路由入桶：按信息节点 / 特殊节点 / 专属组声明 / 特征池 / 节点池 / 地区桶的次序分发。
 * 池只描述身份，一份节点可同时属于多个池（多维事实保留，不互相截断）。
 */
function routeNodesToBuckets(classifiedNodes, buckets, poolMatchers, regionDefs) {
  classifiedNodes.forEach(item => {
    if (item.skip) return;
    const finalName = item.proxy?.name || item.rawName;

    if (item.isInfo) {
      addToBucket(buckets.info, finalName);
      return;
    }

    if (item.isSpecial) {
      addToBucket(buckets.special, finalName);
      return;
    }

    // 节点专属策略组声明 (保持现有语义：groupTags 专用于目标定制组，不随大流进入常规地区桶与主力标准池)
    const groupTags = item.groupTags || getTrustedProxyMetadata(item.proxy, 'groupTags');
    const hasGroupTags = Array.isArray(groupTags) && groupTags.length > 0;
    if (hasGroupTags) {
      return;
    }

    // 业务特征池与专用池并行分发 (多维事实保留，不互相截断)
    // 🌟 将节点加入其命中的通用业务特征池 (AI, 流媒体, 游戏等)；跳过由专用分支独立维护的桶，避免重复入桶
    (item.featurePools || []).forEach(p => {
      if (DEDICATED_FEATURE_POOLS.has(p)) return;
      if (!buckets[p]) buckets[p] = [];
      addToBucket(buckets[p], finalName);
    });

    // 节点池分发：一份节点可以同时属于多个池（池只描述身份，不互相截断）
    const matchedPools = poolMatchers.filter(matcher => matcher.test(item));
    matchedPools.forEach(({ def }) => {
      if (!buckets[def.bucket]) buckets[def.bucket] = [];
      addToBucket(buckets[def.bucket], finalName);
    });

    // 家宽池按地区记录，供 residentialNodeGroups 注入使用
    if (matchedPools.some(({ def }) => def.name === POOL_NAMES.residential)) {
      const resiKey = item.regionInfo?.id || 'other';
      if (!buckets.resiRegionMap[resiKey]) buckets.resiRegionMap[resiKey] = [];
      addToBucket(buckets.resiRegionMap[resiKey], finalName);
    }

    // 主力地区组与全量标准池门禁判定 (Main Region & AllStandard Gating)
    if (item.isUnknownRegion) {
      addToBucket(buckets.unknown, finalName);
      return;
    }

    // 隔离门禁：命中隔离池的成员从主力地区桶与全量标准池中剔除（池桶里仍然保留）
    if (matchedPools.some(({ def }) => def.isolate)) {
      return;
    }

    // 正常合格进入大区桶与主力标准池
    const rKey = item.regionInfo
      ? (item.regionInfo.id || regionDefs.find(r => r.name === item.regionInfo.name)?.id || 'other')
      : 'other';
    if (!buckets[rKey]) buckets[rKey] = [];
    addToBucket(buckets[rKey], finalName);

    if (rKey !== 'cn') {
      addToBucket(buckets.allStandard, finalName);
    }
  });
}

/** 已登记地区与大洲的「身份 → 展示组名」映射（供下游 AI 偏好组等引用解析） */
function buildRegionNameMap(regionDefs) {
  const regionNames = {};
  regionDefs.forEach(r => {
    regionNames[r.id] = r.groupName;
  });
  CONTINENT_DEFS.forEach(c => {
    regionNames[c.id] = c.groupName;
  });
  return regionNames;
}

/**
 * 小众地区与大洲折叠：核心大区（coreRegions）或节点数达到 minorNodeThreshold 的
 * 保持独立建组，其余折叠进所属大洲组或 other。
 */
function foldMinorRegions(buckets, regionDefs, userConfig) {
  const defaultCoreList = FIELDS_BY_KEY.coreRegions ? FIELDS_BY_KEY.coreRegions.default : ['cn', 'hk', 'tw', 'jp', 'kr', 'sg', 'us'];
  const rawCoreList = Array.isArray(userConfig.coreRegions) ? userConfig.coreRegions : defaultCoreList;
  const coreRegionIds = new Set(rawCoreList.map(k => String(k).toLowerCase()));
  const threshold = userConfig.minorNodeThreshold ?? 3;

  regionDefs.forEach(r => {
    const isCore = coreRegionIds.has(r.id.toLowerCase()) || coreRegionIds.has(r.name.toLowerCase());
    const nodes = buckets[r.id];
    if (nodes && nodes.length > 0) {
      if (isCore || nodes.length >= threshold) {
        // 主力免折叠大区或节点数达到阈值：保持独立建组
      } else {
        // 小众地区节点折叠进大洲组或 other
        const targetContinent = r.foldGroup || r.group || 'other';
        if (!buckets[targetContinent]) buckets[targetContinent] = [];
        buckets[targetContinent].push(...nodes);
        buckets[r.id] = [];
      }
    }
  });

  // 处理大洲折叠
  CONTINENT_DEFS.forEach(continent => {
    const isCore = coreRegionIds.has(continent.id.toLowerCase());
    const nodes = buckets[continent.id];
    if (nodes && nodes.length > 0) {
      if (!isCore && nodes.length < threshold) {
        buckets.other.push(...nodes);
        buckets[continent.id] = [];
      }
    }
  });
}

/** 桶构成 debug 摘要：地区桶区分主力 / 低倍率，另列 other、特殊节点与各节点池 */
function logBucketComposition(buckets, regionNames, regionDefs, poolDefs, classifiedNodes, logger) {
  if (!logger || typeof logger.debug !== 'function') return;
  // 低倍率节点名集合一次性预构建，避免「每个桶 × 每个成员」的双重线性扫描
  const lowMultiNames = new Set(
    classifiedNodes
      .filter(n => n?.attrs?.isLowMulti)
      .map(n => n.proxy?.name || n.rawName)
  );
  Object.keys(regionNames).forEach(k => {
    const gName = regionNames[k];
    const list = buckets[k] || [];
    if (list.length > 0) {
      const rDef = regionDefs.find(r => r.id === k) || CONTINENT_DEFS.find(c => c.id === k);
      const iconPrefix = rDef?.icon ? `${rDef.icon} ` : '';
      const lowMultiCount = list.filter(name => lowMultiNames.has(name)).length;
      const mainCount = list.length - lowMultiCount;
      const detailParts = [`主力: ${mainCount}`];
      if (lowMultiCount > 0) detailParts.push(`低倍率: ${lowMultiCount}`);
      logger.debug(`📦 [${iconPrefix}${gName}] 汇入 ${list.length} 个节点（${detailParts.join(' · ')}）`);
    }
  });

  if (buckets.other?.length > 0) {
    logger.debug(`📦 [🌐 ${groupName(GROUP_KEYS.other)}] 汇入 ${buckets.other.length} 个节点`);
  }
  if (buckets.special?.length > 0) {
    logger.debug(`📦 [📌 特殊节点] 汇入 ${buckets.special.length} 个节点`);
  }
  poolDefs.forEach(def => {
    const members = buckets[def.bucket] || [];
    if (members.length > 0) {
      logger.debug(`📦 [节点池 ${def.name}] 汇入 ${members.length} 个节点`);
    }
  });
}

/** 池状态逐条写入激活摘要：未启用 / 按需未引用 / 已启用但为空 / 已建组，四态都不得静默 */
function tracePoolMaterialization(trace, poolDefs, buckets, isPoolMaterialized, poolMembers) {
  if (!trace) return;
  const activePoolNames = new Set(poolDefs.map(def => def.name));
  for (const def of BUILTIN_POOL_DEFS) {
    if (activePoolNames.has(def.name)) continue;
    trace.add({
      kind: 'pool',
      id: def.name,
      status: 'skipped',
      code: def.gated === true ? 'gated' : 'not-enabled',
      detail: def.gated === true
        ? '未启用（需 enableIsolation: true）'
        : '未启用（当前配置未包含该池）'
    });
  }
  for (const def of poolDefs) {
    const members = poolMembers(def).length;
    if (!isPoolMaterialized(def)) {
      trace.add({
        kind: 'pool',
        id: def.name,
        status: 'skipped',
        code: 'not-referenced',
        detail: '按需池：未被分流目标或组声明引用，未建组'
      });
    } else if (members === 0) {
      trace.add({
        kind: 'pool',
        id: def.name,
        status: 'empty',
        code: 'no-members',
        detail: '已启用但暂无成员，未建组'
      });
    } else {
      trace.add({
        kind: 'pool',
        id: def.name,
        status: 'active',
        code: 'materialized',
        members,
        detail: def.group === 'always' ? '恒在池：已建组' : '按需池：被引用后建组'
      });
    }
  }
}

/**
 * 🏠 家宽按地区派生（enableRegionResidential）：为每个有 ≥2 家宽节点的地区生成隐藏 fallback 组，
 * 并插入家宽优选组 proxies 头部（家宽优选成为目录组：点开先选地区再落节点）。
 * 双层 fallback 形成自动兜底链：地区内节点挂自动挪、地区恢复自动归位；
 * 派生组不进面板顶层，地区再多也不增加顶层行数。
 * 门槛守卫：单节点地区不派生（外层 fallback 直接兜住）；仅一个地区时不派生
 *（外层与派生组成员集相同，包装层无增益，家宽优选平铺即可）；需家宽池已启用且非空。
 */
function deriveRegionResidentialGroups(finalGroups, buckets, regionNames, residentialPool, userConfig, testURL, testInterval) {
  if (!residentialPool || !userConfig.enableRegionResidential) return;
  const resiRegionMap = buckets.resiRegionMap || {};
  const populatedResiRegionCount = Object.values(resiRegionMap)
    .filter(nodes => Array.isArray(nodes) && nodes.length > 0).length;
  if (populatedResiRegionCount < 2) return;
  const resiDerivedNames = [];
  Object.entries(resiRegionMap).forEach(([key, nodes]) => {
    if (!Array.isArray(nodes) || nodes.length < 2) return;
    const suffix = key === 'other' ? '其它' : (regionNames[key] || key).replace(/节点$/, '');
    const derivedName = `家宽 (${suffix})`;
    resiDerivedNames.push(derivedName);
    finalGroups.push({
      name: derivedName,
      type: 'fallback',
      url: testURL,
      interval: testInterval,
      lazy: true,
      proxies: dedupe(nodes),
      hidden: true
    });
  });
  if (resiDerivedNames.length > 0) {
    const resiGroup = finalGroups.find(g => g.name === POOL_NAMES.residential);
    if (resiGroup && Array.isArray(resiGroup.proxies)) {
      resiGroup.proxies.unshift(...resiDerivedNames);
    }
  }
}

/**
 * 地区轮询负载均衡派生（enableRegionRoundRobin）：成员 = 地区桶 ∩ 低倍率桶，
 * 与哈希派生同口径（成员 < 2 的地区跳过派生）；派生组为隐藏 load-balance 组，
 * 名字登记进 regionRrNamesById 供下载策略与地区组头部引用。
 */
function deriveRegionRoundRobin(buckets, regionNames, userConfig, testURL, testInterval) {
  const regionRrNamesById = {};
  const regionRrGroupsById = {};
  if (!userConfig.enableRegionRoundRobin) return { regionRrNamesById, regionRrGroupsById };
  const lowMultiSet = new Set(buckets.lowMulti);
  const rrPrefix = groupName(GROUP_KEYS.roundRobin);
  Object.entries(regionNames).forEach(([id, name]) => {
    const regionNodes = buckets[id];
    if (!regionNodes || regionNodes.length === 0) return;
    const rrMembers = dedupe(regionNodes.filter(n => lowMultiSet.has(n)));
    if (rrMembers.length < 2) return;
    const cleanRegionName = name.replace(/节点$/, '');
    const rrName = `${rrPrefix} (${cleanRegionName})`;
    regionRrNamesById[id] = rrName;
    regionRrGroupsById[id] = {
      name: rrName,
      type: 'load-balance',
      strategy: 'round-robin',
      url: testURL,
      interval: testInterval,
      lazy: true,
      proxies: rrMembers,
      hidden: true
    };
  });
  return { regionRrNamesById, regionRrGroupsById };
}

/**
 * 地区组建装与哈希负载均衡派生：开启 enableRegionHashLB 且成员 > 1 的地区
 * 先生成隐藏哈希负载均衡组，轮询派生组（若有）随后，地区组成员头部引用两个派生组。
 * 内部一律使用纯净中文名，Emoji 徽标由展示层 (presentation) 在终末统一渲染，
 * 避免硬编码 ⚖️/🔄 在 groupIconMode: "icon" 下无法剥离。
 */
function buildRegionAndLoadBalanceGroups(buckets, regionNames, regionRrGroupsById, regionRrNamesById, userConfig, buildRegionGroup, testURL, testInterval) {
  const groups = [];
  Object.entries(regionNames).forEach(([id, name]) => {
    const regionNodes = buckets[id];
    if (regionNodes && regionNodes.length > 0) {
      const cleanRegionName = name.replace(/节点$/, '');
      const hashGroupName = (userConfig.enableRegionHashLB && regionNodes.length > 1)
        ? `负载均衡-哈希 (${cleanRegionName})`
        : null;
      if (hashGroupName) {
        groups.push({
          name: hashGroupName,
          type: 'load-balance',
          strategy: 'consistent-hashing',
          url: testURL,
          interval: testInterval,
          lazy: true,
          proxies: dedupe(regionNodes),
          hidden: true
        });
      }
      const rrGroup = regionRrGroupsById[id];
      if (rrGroup) groups.push(rrGroup);
      groups.push(buildRegionGroup(id, name, [hashGroupName, regionRrNamesById[id], ...regionNodes].filter(Boolean)));
    }
  });
  return groups;
}

/** 节点专属策略组注入：把带 groupTags 声明的节点插入目标定制组头部，目标组不存在时动态创建 */
function injectGroupTagNodes(classifiedNodes, finalGroups) {
  classifiedNodes.forEach(item => {
    if (item.skip || item.isInfo) return;
    const groupTags = item.groupTags || getTrustedProxyMetadata(item.proxy, 'groupTags');
    if (!Array.isArray(groupTags) || groupTags.length === 0) return;
    const nodeName = item.proxy?.name || item.rawName;

    for (const rawTarget of groupTags) {
      if (!rawTarget || typeof rawTarget !== 'string') continue;
      const tName = rawTarget.trim();
      const group = resolveTargetGroup(finalGroups, tName);
      if (group && Array.isArray(group.proxies)) {
        if (!group.proxies.includes(nodeName)) {
          group.proxies.unshift(nodeName);
        }
      } else if (!group) {
        // 若目标组不存在，动态自动创建新策略组（名称剥离图标前缀，维持纯名称基线）
        finalGroups.push(buildSelect(stripGroupDecoration(tName), [nodeName, 'DIRECT']));
      }
    }
  });
}

/** 🏠 家宽节点注入：将指定地区的家宽节点追加到目标应用组（家宽池已打开时才生效） */
function injectResidentialNodes(userConfig, residentialPool, buckets, finalGroups) {
  if (!residentialPool || !userConfig.residentialNodeGroups) return;
  const resiGroups = userConfig.residentialNodeGroups;
  const allResiNodes = buckets[residentialPool.bucket] || [];
  const resiRegionMap = buckets.resiRegionMap || {};
  for (const [regionKey, targetGroups] of Object.entries(resiGroups)) {
    if (!regionKey || !Array.isArray(targetGroups)) continue;
    let nodesToInject = allResiNodes;
    if (regionKey !== 'all') {
      nodesToInject = resiRegionMap[regionKey] || [];
    }
    if (nodesToInject.length === 0) continue;
    for (const targetName of targetGroups) {
      const group = resolveTargetGroup(finalGroups, targetName);
      if (group && group.proxies) {
        const existing = new Set(group.proxies);
        nodesToInject.forEach(n => { if (!existing.has(n)) group.proxies.push(n); });
      }
    }
  }
}

/** 声明式 groups 求值结果写入激活摘要；增量来源取自求值记录本身，不按声明下标回查（非法声明被跳过时下标必然错位） */
function traceDeclaredGroups(trace, evaluated) {
  if (!trace) return;
  for (const { decl, group } of evaluated) {
    const members = Array.isArray(group.proxies) ? group.proxies.length : 0;
    const prependCount = Array.isArray(decl.prepend) ? decl.prepend.length : 0;
    const appendCount = Array.isArray(decl.append) ? decl.append.length : 0;
    const injection = (prependCount > 0 || appendCount > 0)
      ? `；成员增量：头部声明 ${prependCount} 项 / 尾部声明 ${appendCount} 项`
      : '';
    trace.add({
      kind: 'group',
      id: group.name,
      status: members > 0 ? 'active' : 'empty',
      code: members > 0 ? 'declared' : 'no-members',
      members,
      detail: (members > 0 ? 'groups 显式声明' : 'groups 显式声明，但当前配方未匹配到任何成员') + injection
    });
  }
}

/**
 * 构建完整的策略组拓扑
 * @param {object} params
 * @param {Array<object>} params.classifiedNodes 已打标的节点列表
 * @param {object} params.userConfig 用户配置参数
 * @param {object} params.registries 服务注册表
 * @returns {object} { proxyGroups, buckets }
 */
function buildProxyTopology({
  classifiedNodes = [],
  userConfig = {},
  registries = {},
  ruleTargets = [],
  logger = null,
  trace = null
}) {
  // 声明式策略组（groups）的字段 / 配方 / 宏合法性已在装载期统一校验
  // （pipeline/config-schema.js），装配层只消费已通过校验的对象。

  // 方向只筛选声明，不做同名仲裁：同名组各写一个方向，激活哪个由 trafficDirection 决定
  const direction = userConfig.trafficDirection === 'return' ? 'return' : 'split';

  // 确保 registries 优先从 catalog 获取单一事实来源

  const effectiveRegistries = (registries && Object.keys(registries).length > 0)
    ? registries
    : (userConfig.catalog ? userConfig.catalog.toRegistries() : {});

  // 规则引用到的目标组名：内置应用组与「中国分流」是否存在，由它决定（引用即激活）
  const referencedTargets = new Set(Array.isArray(ruleTargets) ? ruleTargets : []);
  // 需要按“身份”判断的激活口径一律走身份键，不再比较中文字面量
  const referencedKeys = new Set();
  for (const target of referencedTargets) {
    const key = groupKeyOfName(target);
    if (key) referencedKeys.add(key);
  }
  const isReferenced = key => referencedKeys.has(key);

  const regionDefs = getEnhancedRegionDefs();
  const mixedRegionIds = [...CONTINENT_DEFS.map(c => c.id), 'other'];

  // 1. 初始化分发桶
  // 节点池由数据表 + 用户 `pools` 声明决定：低倍率池恒在，三个隔离池由 `enableIsolation` 打开。
  const poolDefs = resolvePoolDefinitions(userConfig);
  const poolMatchers = createPoolMatchers(poolDefs);

  const buckets = {
    unknown: [],
    info: [],
    allStandard: [],
    special: [],
    other: [],
    resiRegionMap: {}
  };

  poolDefs.forEach(def => {
    buckets[def.bucket] = [];
  });

  regionDefs.forEach(r => {
    const key = r.id || r.name;
    if (!buckets[key]) buckets[key] = [];
    if (r.group && !buckets[r.group]) buckets[r.group] = [];
  });

  // 2. 节点路由入桶
  routeNodesToBuckets(classifiedNodes, buckets, poolMatchers, regionDefs);

  // 3. 处理小众地区与大洲折叠
  const regionNames = buildRegionNameMap(regionDefs);
  foldMinorRegions(buckets, regionDefs, userConfig);

  // 4. 构建策略组
  const activeRegionGroups = Object.keys(regionNames)
    .filter(k => buckets[k]?.length > 0)
    .map(k => regionNames[k]);
  if (buckets.other?.length > 0) activeRegionGroups.push(groupName(GROUP_KEYS.other));

  logBucketComposition(buckets, regionNames, regionDefs, poolDefs, classifiedNodes, logger);

  // 池的建组条件：`always` 池直接物化；`onDemand` 池要等某条分流规则把它当目标（引用即激活）
  const isPoolMaterialized = def => def.group === 'always' || referencedTargets.has(def.name);
  const poolMembers = def => buckets[def.bucket] || [];
  const activePool = name => {
    const def = poolDefs.find(d => d.name === name);
    return (def && isPoolMaterialized(def) && poolMembers(def).length > 0) ? def : null;
  };

  const residentialPool = activePool(POOL_NAMES.residential);
  const highMultiPool = activePool(POOL_NAMES.highMulti);
  const experimentalPool = activePool(POOL_NAMES.experimental);

  // 池状态逐条写入激活摘要：未启用 / 按需未引用 / 已启用但为空 / 已建组，四态都不得静默
  tracePoolMaterialization(trace, poolDefs, buckets, isPoolMaterialized, poolMembers);

  const resiPrefix = residentialPool ? [POOL_NAMES.residential] : [];
  const proxyTarget = DEFAULT_MODE_MAP[userConfig.defaultProxyMode] || groupName(GROUP_KEYS.auto);

  const highMultiRef = highMultiPool ? [HIGH_MULTI_GROUP] : [];
  const experimentalRef = experimentalPool ? [EXPERIMENTAL_GROUP] : [];

  const baseOptions = [
    groupName(GROUP_KEYS.manual),
    groupName(GROUP_KEYS.auto),
    groupName(GROUP_KEYS.fallback),
    ...highMultiRef,
    ...experimentalRef,
    ...resiPrefix,
    ...activeRegionGroups
  ];
  const standardOptions = dedupe([proxyTarget, ...baseOptions]);
  const coreSelectProxies = [
    groupName(GROUP_KEYS.auto),
    groupName(GROUP_KEYS.fallback),
    ...resiPrefix,
    ...highMultiRef,
    ...experimentalRef,
    ...buckets.special,
    ...activeRegionGroups,
    'DIRECT'
  ];

  const testURL = userConfig.testURL || FIELDS_BY_KEY.testURL.default;
  const testInterval = userConfig.testInterval || FIELDS_BY_KEY.testInterval.default;
  const testTolerance = userConfig.testTolerance || FIELDS_BY_KEY.testTolerance.default;

  const buildRegionGroup = (id, name, proxies) => {
    let type = userConfig.regionGroupType || 'url-test';
    if (mixedRegionIds.includes(id)) type = 'select';
    const base = { name, type, proxies: dedupe(proxies) };
    if (type !== 'select') {
      Object.assign(base, { url: testURL, interval: testInterval, lazy: true, ...(type === 'url-test' && { tolerance: testTolerance }) });
    }
    return base;
  };

  const engineContext = {
    classifiedNodes,
    buckets,
    userConfig,
    activeRegionGroups,
    regionNames,
    standardOptions,
    residentialGroup: resiPrefix,
    domesticGroup: isReferenced(GROUP_KEYS.domestic)
      ? [groupName(GROUP_KEYS.domestic)]
      : ['DIRECT'],
    nonCnRegions: activeRegionGroups.filter(g => !NON_CN_EXCLUDED_GROUPS.includes(g))
  };

  const appRecipes = buildBuiltinAppRecipes({
    userConfig,
    effectiveRegistries,
    regionNames,
    activeRegionGroups,
    buckets,
    referencedTargets
  });

  const appGroups = appRecipes
    .map(recipe => evaluateGroupDefinition(recipe, engineContext))
    .filter(Boolean);

  // 内置应用组只在「被分流规则引用」时才建组：激活与空壳都要能在摘要里看见
  if (trace) {
    for (const group of appGroups) {
      const members = Array.isArray(group.proxies) ? group.proxies.length : 0;
      trace.add({
        kind: 'group',
        id: group.name,
        status: members > 0 ? 'active' : 'empty',
        code: members > 0 ? 'rule-referenced' : 'no-members',
        members,
        detail: members > 0 ? '内置组：被分流规则引用后建组' : '内置组已激活但暂无成员'
      });
    }
  }

  // 5. 核心骨架组整合
  const finalGroups = [];

  if (userConfig.enableDashboard !== false && buckets.info.length > 0) {
    // 看板成员本身即 type:direct 的合成节点，无需再追加 DIRECT 占位出口
    finalGroups.push(buildSelect(groupName(GROUP_KEYS.dashboard), [...buckets.info]));
  }

  finalGroups.push(
    buildSelect(groupName(GROUP_KEYS.manual), coreSelectProxies),
    {
      name: groupName(GROUP_KEYS.auto),
      type: 'url-test',
      url: testURL,
      interval: testInterval,
      tolerance: testTolerance,
      proxies: buckets.allStandard
    },
    {
      name: groupName(GROUP_KEYS.fallback),
      type: 'fallback',
      url: testURL,
      interval: testInterval,
      proxies: activeRegionGroups
    }
  );

  // 池 → 组：规格（type / hidden）一律取自池声明，装配层只决定建组顺序与「空池不建组」。
  // 内置池、自定义池共用这一条物化路径，避免同一种组在代码里出现第二份配方。
  const materializePool = (def) => {
    if (!def) return null;
    const members = poolMembers(def);
    if (members.length === 0) return null;
    if (def.type === 'fallback') {
      return {
        name: def.name,
        type: 'fallback',
        url: testURL,
        interval: testInterval,
        proxies: members,
        ...(def.hidden === true ? { hidden: true } : {})
      };
    }
    return buildSelect(def.name, members, def.hidden === true);
  };

  // 内置池按声明顺序物化，装配层不再手工决定先后
  poolDefs
    .filter(def => def.builtin && def.group === 'always')
    .forEach(def => {
      const group = materializePool(def);
      if (group) finalGroups.push(group);
    });

  // 🏠 家宽按地区派生（enableRegionResidential）：为每个有 ≥2 家宽节点的地区生成隐藏 fallback 组，
  // 并插入家宽优选组 proxies 头部（家宽优选成为目录组：点开先选地区再落节点）。
  deriveRegionResidentialGroups(finalGroups, buckets, regionNames, residentialPool, userConfig, testURL, testInterval);

  // 汇集全量节点池成员字典，供 DSL 中的 @pool:<池名> 统一展开
  const allPoolMembers = {};
  poolDefs.forEach(def => {
    allPoolMembers[def.name] = poolMembers(def);
  });

  // 拓扑求值上下文：骨架组 / 下载组 / 自定义 groups 三处求值共用同一份参数，
  // 新增 context 字段只需改这一处。existingGroups 传的是数组引用，
  // 每次求值时读取的是当时的组列表，与逐处传参的时序语义一致。
  const topologyContext = {
    ...engineContext,
    poolMembers: allPoolMembers,
    existingGroups: finalGroups,
    logger
  };
  // 方向语义骨架组：成员顺序写在各方向的数据声明里（data/catalog/groups.js），
  // 此处只按 trafficDirection 取对应变体并交给统一求值器，不再现场推导顺序。
  const assembleSkeleton = (def) => evaluateGroupDefinition(def, {
    ...topologyContext,
    groups: [],
    cnCoreGroups: CN_CORE_PROXY_GROUPS.filter(name => activeRegionGroups.includes(name)),
    downloadGroup: isReferenced(GROUP_KEYS.download) ? [groupName(GROUP_KEYS.download)] : []
  });

  // 地区轮询负载均衡预计算（enableRegionRoundRobin 派生）：成员 = 地区桶 ∩ 低倍率桶，
  // 下载策略装配时在全局轮询组之后追加派生组名，支持下载定向到特定地区。
  const { regionRrNamesById, regionRrGroupsById } = deriveRegionRoundRobin(buckets, regionNames, userConfig, testURL, testInterval);

  // 下载相关组（下载策略 / 负载均衡-轮询）：出厂声明在 data/catalog/groups.js，
  // 下载策略被规则引用时装配；轮询组由低倍率成员裁剪决定是否保留（空组由 prune 剪除）。
  if (isReferenced(GROUP_KEYS.download)) {
    const { evaluatedGroups } = evaluateCustomTopology({
      ...topologyContext,
      groups: DOWNLOAD_GROUPS
    });
    // 地区轮询派生名插入下载策略：紧跟全局轮询组之后（找不到轮询组时追加尾部兜底）
    const rrNames = Object.values(regionRrNamesById);
    if (rrNames.length > 0) {
      const dlGroup = evaluatedGroups.find(g => g.name === groupName(GROUP_KEYS.download));
      if (dlGroup && Array.isArray(dlGroup.proxies)) {
        const rrToken = groupName(GROUP_KEYS.roundRobin);
        const at = dlGroup.proxies.indexOf(rrToken);
        dlGroup.proxies.splice(at === -1 ? dlGroup.proxies.length : at + 1, 0, ...rrNames);
      }
    }
    finalGroups.push(...evaluatedGroups);
  }

  // 自定义池：与内置池同一条物化路径，按声明顺序追加
  poolDefs
    .filter(def => !def.builtin && isPoolMaterialized(def))
    .forEach(def => {
      const group = materializePool(def);
      if (group) finalGroups.push(group);
    });

  // 中国分流组：只有某条生效规则把它当目标时才生成（引用即激活）
  if (isReferenced(GROUP_KEYS.domestic)) {
    const domesticGroup = assembleSkeleton(SKELETON_GROUP_DEFS.domestic[direction]);
    if (domesticGroup) finalGroups.push(domesticGroup);
  }

  finalGroups.push(...appGroups);

  if (userConfig.enableIPv6) {
    // IPv6 出口三态开关：默认跟随最终策略（既不静默泄漏 v6，也不误伤），
    // 用户可在面板切 REJECT（彻底防泄漏）或 DIRECT（原生 v6 直连）。
    // 组内引用「漏网之鱼」按名字解析，与定义先后无关。
    finalGroups.push(buildSelect(
      groupName(GROUP_KEYS.ipv6),
      [groupName(GROUP_KEYS.final), 'REJECT', groupName(GROUP_KEYS.manual), 'DIRECT']
    ));
  }

  // 兜底组：成员顺序同样由方向声明给出（split 以默认代理起头，return 以 DIRECT 起头）
  const finalGroup = assembleSkeleton(SKELETON_GROUP_DEFS.final[direction]);
  if (finalGroup) finalGroups.push(finalGroup);

  // 地区组与哈希/轮询负载均衡派生
  finalGroups.push(...buildRegionAndLoadBalanceGroups(
    buckets, regionNames, regionRrGroupsById, regionRrNamesById, userConfig, buildRegionGroup, testURL, testInterval
  ));

  finalGroups.push(
    buildSelect(groupName(GROUP_KEYS.other), buckets.other),
    buildSelect(groupName(GROUP_KEYS.unknown), buckets.unknown, userConfig.hideUnknownGroup)
  );

  // 声明式自定义策略组装配 (groups DSL 引擎)
  if (Array.isArray(userConfig.groups) && userConfig.groups.length > 0) {
    const activeDecls = filterGroupsByDirection(userConfig.groups, direction);
    const { evaluated, evaluatedGroups } = evaluateCustomTopology({
      ...topologyContext,
      groups: activeDecls
    });
    traceDeclaredGroups(trace, evaluated);
    for (const eg of evaluatedGroups) {
      const idx = finalGroups.findIndex(g => stripGroupDecoration(g.name).toLowerCase() === stripGroupDecoration(eg.name).toLowerCase());
      if (idx !== -1) {
        // 同名策略组覆盖/合并现有骨架组
        const existing = finalGroups[idx];
        const mergedProxies = (Array.isArray(eg.proxies) && eg.proxies.length > 0)
          ? eg.proxies
          : existing.proxies;
        finalGroups[idx] = {
          ...existing,
          ...eg,
          name: existing.name,
          proxies: mergedProxies
        };
      } else {
        finalGroups.push(eg);
      }
    }
  }

  // 节点专属策略组注入 (来自 subscriptions 中的 groups 声明)
  injectGroupTagNodes(classifiedNodes, finalGroups);

  // 🏠 家宽节点注入：将指定地区的家宽节点追加到目标应用组（家宽池已打开时才生效）
  injectResidentialNodes(userConfig, residentialPool, buckets, finalGroups);

  return {
    proxyGroups: finalGroups,
    buckets
  };
}

module.exports = {
  HIGH_MULTI_GROUP,
  EXPERIMENTAL_GROUP,
  buildBuiltinAppRecipes,
  buildProxyTopology
};
