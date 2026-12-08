/**
 * -----------------------------------------------------------------------------
 * 展示层终末装配器 (Presentation Assembler)
 * -----------------------------------------------------------------------------
 * 职责：
 * 1. 终末单一职责：流水线内部全链路使用规范纯净中文（如 "自动选择"、"漏网之鱼"、"香港节点"），
 *    仅在最终交付前的最后一刻统一根据 groupIconMode ("emoji" | "both" | "icon") 渲染装饰。
 * 2. icon 模式：内部纯净名即最终交付名，零字符串替换，直接装配 g.icon。
 * 3. emoji / both 模式：依据统一字典一次性赋予徽标并安全更新 rules/proxies 引用。
 */

const { getEnhancedRegionDefs, getHashLbGroupNames, getRoundRobinLbGroupNames, getResiRegionGroupNames, CONTINENT_DEFS } = require('../core/shared/regions');
const { replaceRuleTarget } = require('../core/chinese-sync');
const { FIELDS_BY_KEY } = require('../data');
const {
  GROUP_KEYS,
  GROUP_DECORATION_PREFIX,
  stripGroupDecoration,
  groupName
} = require('../data/catalog/identity');

/**
 * 非中国大中华核心区组名集合：用于 `@nonCnRegions` 宏剔除。
 * 语义与 catalog.js 的 TikTok 组选点保持一致（含「未知识别」，不含澳门/台湾）。
 */
const NON_CN_EXCLUDED_GROUPS = ['香港节点', '大陆节点', '中国节点', groupName(GROUP_KEYS.unknown)];

/** 「中国分流」策略组引用的中国大中华核心地区组（含港澳台） */
const CN_CORE_PROXY_GROUPS = ['大陆节点', '香港节点', '澳门节点', '台湾节点'];

/**
 * 骨架组图标表：键为内部身份键，组名由身份表投影，避免图标表与组名两处各写一遍。
 * 对外仍导出以组名为键的 `SKELETON_GROUPS`（终末装配按名字消费）。
 */
const SKELETON_GROUP_ICONS = {
  [GROUP_KEYS.manual]:       { emoji: '📍', icon: 'Static.png', repo: 'orz' },
  [GROUP_KEYS.auto]:         { emoji: '🚀', icon: 'Urltest.png', repo: 'orz' },
  [GROUP_KEYS.fallback]:     { emoji: '♻️', icon: 'Available.png', repo: 'orz' },
  [GROUP_KEYS.download]:     { emoji: '⏬', icon: 'Roundrobin.png', repo: 'orz' },
  [GROUP_KEYS.roundRobin]:   { emoji: '🔄', icon: 'Roundrobin.png', repo: 'orz' },
  [GROUP_KEYS.highMulti]:    { emoji: '🚀', icon: 'Speedtest.png', repo: 'koolson' },
  [GROUP_KEYS.experimental]: { emoji: '🧪', icon: 'Lab.png', repo: 'koolson' },
  [GROUP_KEYS.residential]:  { emoji: '🏠', icon: '05icon/home.png', repo: 'lige47' },
  [GROUP_KEYS.domestic]:     { emoji: '🇨🇳', icon: 'China_Map.png', repo: 'koolson' },
  [GROUP_KEYS.adBlock]:      { emoji: '🚫', icon: 'Reject.png', repo: 'koolson' },
  [GROUP_KEYS.ipv6]:         { emoji: '🌐', icon: 'Direct.png', repo: 'koolson' },
  [GROUP_KEYS.dashboard]:    { emoji: '📊', icon: 'Airport.png', repo: 'koolson' },
  [GROUP_KEYS.final]:        { emoji: '🐟', icon: 'Final.png', repo: 'koolson' },
  [GROUP_KEYS.other]:        { emoji: '🌐', icon: 'Global.png', repo: 'koolson' },
  [GROUP_KEYS.unknown]:      { emoji: '🗑️', icon: 'Cydia.png', repo: 'koolson' }
};

const SKELETON_GROUPS = Object.freeze(
  Object.fromEntries(
    Object.entries(SKELETON_GROUP_ICONS).map(([key, def]) => [groupName(key), def])
  )
);

/**
 * 纯组名 → 展示名（emoji 前缀只由展示层提供）
 *
 * 数据层与调试输出只持有纯组名，不得各自再维护一份带 emoji 的文案，
 * 否则改图标时会漏改、或出现「调试里叫高倍率节点、实际组叫高倍率优选」这类漂移。
 */
function decorateGroupName(cleanName) {
  const def = SKELETON_GROUPS[cleanName];
  return def ? `${def.emoji} ${cleanName}` : String(cleanName || '');
}

/** 图标仓库前缀默认值取自字段注册表（单一真相源，避免与配置默认值漂移） */
function resolveIconUrl(iconFile, repo, userConfig = {}) {
  const iconOrz = userConfig.iconRepoOrz || FIELDS_BY_KEY.iconRepoOrz.default;
  const iconKoolson = userConfig.iconRepoKoolson || FIELDS_BY_KEY.iconRepoKoolson.default;
  const iconLige47 = userConfig.iconRepoLige47 || FIELDS_BY_KEY.iconRepoLige47.default;
  if (repo === 'orz') return `${iconOrz}${iconFile}`;
  if (repo === 'lige47') return `${iconLige47}${iconFile}`;
  return `${iconKoolson}${iconFile}`;
}

/**
 * 地区/大洲定义批次登记：两类条目同构（groupName + emoji 前缀图标 + koolson 仓库），
 * 图标缺省 Global.png，clean/full 双键挂载同一图标 URL。
 */
function registerIconPrefixedDefs(defs, emojiMap, iconMap, userConfig) {
  defs.forEach(def => {
    if (def.groupName && def.icon) {
      const cleanName = def.groupName;
      const fullName = `${def.icon} ${cleanName}`;
      emojiMap[cleanName] = fullName;
      const url = resolveIconUrl(def.iconFile || 'Global.png', 'koolson', userConfig);
      iconMap[cleanName] = url;
      iconMap[fullName] = url;
    }
  });
}

/** 1. 骨架组登记：`emoji + 纯净名` 作展示名，图标按骨架表声明的仓库解析，clean/full 双键挂载 */
function registerSkeletonGroups(emojiMap, iconMap, userConfig) {
  for (const [cleanName, def] of Object.entries(SKELETON_GROUPS)) {
    const fullName = `${def.emoji} ${cleanName}`;
    emojiMap[cleanName] = fullName;
    const url = resolveIconUrl(def.icon, def.repo, userConfig);
    iconMap[cleanName] = url;
    iconMap[fullName] = url;
  }
}

/** 2. 地区与大洲登记（条目同构，共用同一批次投影），其间兜底补齐「中国节点」别名 */
function registerRegionAndContinentGroups(emojiMap, iconMap, userConfig) {
  registerIconPrefixedDefs(getEnhancedRegionDefs(), emojiMap, iconMap, userConfig);

  // 兜底补齐：中国节点别名映射到大陆节点
  const cnEmoji = '🇨🇳';
  const cnIconUrl = resolveIconUrl('CN.png', 'koolson', userConfig);
  emojiMap['中国节点'] = `${cnEmoji} 大陆节点`;
  iconMap['中国节点'] = cnIconUrl;
  iconMap[`${cnEmoji} 中国节点`] = cnIconUrl;

  registerIconPrefixedDefs(CONTINENT_DEFS, emojiMap, iconMap, userConfig);
}

/**
 * 2.5-2.7 哈希 / 轮询负载均衡与家宽按地区派生组登记：
 * 组名后缀来自地区/大洲元数据的统一派生规则（与 routing 目标白名单同源），
 * 故在此按同一份清单补登记：emoji/both 模式追加徽标，icon 模式剥离并挂载图标。
 */
function registerDerivedLoadBalanceGroups(emojiMap, iconMap, userConfig) {
  // 2.5 哈希负载均衡组（enableRegionHashLB 派生）
  const hashLbIconUrl = resolveIconUrl('Roundrobin.png', 'orz', userConfig);
  for (const cleanName of getHashLbGroupNames()) {
    const fullName = `⚖️ ${cleanName}`;
    emojiMap[cleanName] = fullName;
    iconMap[cleanName] = hashLbIconUrl;
    iconMap[fullName] = hashLbIconUrl;
  }

  // 2.6 轮询负载均衡组（enableRegionRoundRobin 派生），与哈希派生同机制
  const rrLbIconUrl = resolveIconUrl('Roundrobin.png', 'orz', userConfig);
  for (const cleanName of getRoundRobinLbGroupNames()) {
    const fullName = `🔄 ${cleanName}`;
    emojiMap[cleanName] = fullName;
    iconMap[cleanName] = rrLbIconUrl;
    iconMap[fullName] = rrLbIconUrl;
  }

  // 2.7 家宽按地区派生组（enableRegionResidential），与骨架家宽组同款图标
  const resiRegionIconUrl = resolveIconUrl('05icon/home.png', 'lige47', userConfig);
  for (const cleanName of getResiRegionGroupNames()) {
    const fullName = `🏠 ${cleanName}`;
    emojiMap[cleanName] = fullName;
    iconMap[cleanName] = resiRegionIconUrl;
    iconMap[fullName] = resiRegionIconUrl;
  }
}

/**
 * 解析生效注册表：显式传入的 registries 优先，其次用户目录投影 (catalog.toRegistries)，
 * 再次用户自带 registries 字典，最后回落出厂目录构建（失败时降级为空表）。
 */
function resolveEffectiveRegistries(userConfig, registries) {
  let effectiveRegistries = (registries && Object.keys(registries).length > 0) ? registries : null;
  if (!effectiveRegistries && userConfig.catalog && typeof userConfig.catalog.toRegistries === 'function') {
    effectiveRegistries = userConfig.catalog.toRegistries();
  }
  if (!effectiveRegistries && userConfig.registries && Object.keys(userConfig.registries).length > 0) {
    effectiveRegistries = userConfig.registries;
  }
  if (!effectiveRegistries) {
    try {
      const { buildServiceCatalog } = require('../config/catalog');
      effectiveRegistries = buildServiceCatalog(userConfig).toRegistries();
    } catch {
      effectiveRegistries = {};
    }
  }
  return effectiveRegistries;
}

/**
 * 聚合组与专项组元数据保底挂载 (如外部传入了精简的自定义 registries 字典)：
 * 展示名取 fullName / uiIcon 前缀投影，图标显式 iconUrl 优先、其次 def.icon 解析。
 */
function registerAggregatesAndSpecialized(effectiveRegistries, emojiMap, iconMap, userConfig) {
  const { SPECIAL_SERVICES } = require('../config/catalog');

  const aggregateSources = effectiveRegistries.aggregates || {};
  for (const [cleanName, def] of Object.entries(aggregateSources)) {
    const fullName = def.fullName || (def.uiIcon ? `${def.uiIcon} ${cleanName}` : cleanName);
    emojiMap[cleanName] = fullName;
    emojiMap[fullName] = fullName;
    const iconUrl = def.iconUrl || (def.icon ? resolveIconUrl(def.icon.file || def.icon, def.icon.repo || def.repo || 'koolson', userConfig) : null);
    if (iconUrl) {
      iconMap[cleanName] = iconUrl;
      iconMap[fullName] = iconUrl;
    }
  }

  const specialSources = effectiveRegistries.specialized || SPECIAL_SERVICES;
  for (const def of Object.values(specialSources)) {
    const cleanName = def.cleanName || def.name;
    if (!cleanName) continue;
    const fullName = def.fullName || (def.uiIcon ? `${def.uiIcon} ${cleanName}` : cleanName);
    emojiMap[cleanName] = fullName;
    emojiMap[fullName] = fullName;
    const iconUrl = def.iconUrl || (def.icon ? resolveIconUrl(def.icon.file || def.icon, def.icon.repo || def.repo || 'koolson', userConfig) : null);
    if (iconUrl) {
      iconMap[cleanName] = iconUrl;
      iconMap[fullName] = iconUrl;
    }
  }
}

/**
 * 分类服务条目登记：aggregates / specialized / groups 与分类投影同源，
 * 展示信息已由上方各自的投影给出；其中 groups 是「可引用组目录」，
 * 其条目与分类条目完全同构，重复处理只会引入歧义，故一并跳过。
 */
function registerCategoryServices(effectiveRegistries, emojiMap, iconMap) {
  for (const [catName, catServices] of Object.entries(effectiveRegistries)) {
    if (catName === 'aggregates' || catName === 'specialized' || catName === 'groups') continue;
    if (catServices && typeof catServices === 'object') {
      Object.values(catServices).forEach(item => {
        if (item && item.cleanName) {
          const cleanName = item.cleanName;
          const fullName = item.fullName || (item.uiIcon ? `${item.uiIcon} ${cleanName}` : cleanName);
          emojiMap[cleanName] = fullName;
          emojiMap[fullName] = fullName;
          if (item.iconUrl) {
            iconMap[cleanName] = item.iconUrl;
            iconMap[fullName] = item.iconUrl;
          }
        }
      });
    }
  }
}

/** 4. 用户全局组图标与 Emoji 自定义覆盖 (groupIcons)：显式声明图标的组登记进 explicitIcons */
function applyGroupIconOverrides(userConfig, emojiMap, iconMap, explicitIcons) {
  if (userConfig.groupIcons && typeof userConfig.groupIcons === 'object') {
    for (const [declaredName, iconConf] of Object.entries(userConfig.groupIcons)) {
      if (!declaredName || !iconConf) continue;
      const cleanName = stripGroupDecoration(declaredName);

      if (typeof iconConf === 'string') {
        if (/\p{Extended_Pictographic}/u.test(iconConf)) {
          const emoji = iconConf.trim();
          const fullName = `${emoji} ${cleanName}`;
          emojiMap[cleanName] = fullName;
          emojiMap[declaredName] = fullName;
          emojiMap[fullName] = fullName;
        } else {
          const iconUrl = iconConf.startsWith('http') ? iconConf : resolveIconUrl(iconConf, 'koolson', userConfig);
          iconMap[cleanName] = iconUrl;
          explicitIcons.add(cleanName);
          iconMap[declaredName] = iconUrl;
          if (emojiMap[cleanName]) iconMap[emojiMap[cleanName]] = iconUrl;
        }
      } else if (typeof iconConf === 'object') {
        if (iconConf.emoji) {
          const emoji = String(iconConf.emoji).trim();
          const fullName = `${emoji} ${cleanName}`;
          emojiMap[cleanName] = fullName;
          emojiMap[declaredName] = fullName;
          emojiMap[fullName] = fullName;
        }
        if (iconConf.icon) {
          let iconUrl = '';
          if (typeof iconConf.icon === 'string') {
            iconUrl = iconConf.icon.startsWith('http') ? iconConf.icon : resolveIconUrl(iconConf.icon, 'koolson', userConfig);
          } else if (typeof iconConf.icon === 'object' && iconConf.icon.file) {
            iconUrl = resolveIconUrl(iconConf.icon.file, iconConf.icon.repo || 'koolson', userConfig);
          }
          if (iconUrl) {
            iconMap[cleanName] = iconUrl;
            explicitIcons.add(cleanName);
            iconMap[declaredName] = iconUrl;
            if (emojiMap[cleanName]) iconMap[emojiMap[cleanName]] = iconUrl;
          }
        }
      }
    }
  }
}

/** 5. 声明式策略组 (groups) 图标与 Emoji 注册 (防双重 Emoji 拼接)，显式图标登记进 explicitIcons */
function registerDeclaredGroupDecorations(userConfig, emojiMap, iconMap, explicitIcons) {
  if (Array.isArray(userConfig.groups)) {
    for (const g of userConfig.groups) {
      if (!g || !g.name) continue;
      const cleanName = stripGroupDecoration(g.name);
      const extractedEmoji = g.name.match(GROUP_DECORATION_PREFIX)?.[0]?.trim() || '';
      const emoji = (g.emoji ? String(g.emoji).trim() : '') || extractedEmoji;
      const fullName = emoji ? `${emoji} ${cleanName}` : cleanName;
      if (emoji) {
        emojiMap[cleanName] = fullName;
        emojiMap[g.name] = fullName;
        emojiMap[fullName] = fullName;
      }
      if (g.icon) {
        let iconUrl = '';
        if (typeof g.icon === 'string') {
          iconUrl = g.icon.startsWith('http') ? g.icon : resolveIconUrl(g.icon, 'koolson', userConfig);
        } else if (typeof g.icon === 'object' && g.icon.file) {
          iconUrl = resolveIconUrl(g.icon.file, g.icon.repo || 'koolson', userConfig);
        }
        if (iconUrl) {
          iconMap[cleanName] = iconUrl;
          explicitIcons.add(cleanName);
          iconMap[g.name] = iconUrl;
          iconMap[fullName] = iconUrl;
        }
      }
    }
  }
}

/**
 * 组装全量映射表 (emojiMap 与 iconMap)
 *
 * 各阶段按登记顺序写入：骨架组 → 地区/大洲 → 派生负载均衡与家宽组 →
 * 业务服务注册表 → 用户 groupIcons 覆盖 → 声明式 groups 注册；
 * 用户显式声明的图标 (explicitIcons) 由后两个阶段累积。
 * @param {object} [userConfig={}] 用户全局配置
 * @param {object} [registries={}] 服务注册表
 * @returns {{ emojiMap: object, iconMap: object, explicitIcons: Set<string> }}
 */
function buildPresentationMaps(userConfig = {}, registries = {}) {
  const emojiMap = {};
  const iconMap = {};
  const explicitIcons = new Set();

  // 1. 骨架组
  registerSkeletonGroups(emojiMap, iconMap, userConfig);

  // 2. 地区与大洲
  registerRegionAndContinentGroups(emojiMap, iconMap, userConfig);

  // 2.5-2.7 哈希 / 轮询负载均衡与家宽按地区派生组
  registerDerivedLoadBalanceGroups(emojiMap, iconMap, userConfig);

  // 3. 业务服务注册表 (AI, Streaming, Dev, System, 聚合组及专项组等)
  const effectiveRegistries = resolveEffectiveRegistries(userConfig, registries);
  registerAggregatesAndSpecialized(effectiveRegistries, emojiMap, iconMap, userConfig);
  registerCategoryServices(effectiveRegistries, emojiMap, iconMap);

  // 4. 用户全局组图标与 Emoji 自定义覆盖 (groupIcons)
  applyGroupIconOverrides(userConfig, emojiMap, iconMap, explicitIcons);

  // 5. 声明式策略组 (groups) 图标与 Emoji 注册 (防双重 Emoji 拼接)
  registerDeclaredGroupDecorations(userConfig, emojiMap, iconMap, explicitIcons);

  return { emojiMap, iconMap, explicitIcons };
}

/**
 * 在流水线终末执行展示层装配
 * @param {object} config 待交付的 Mihomo 配置对象
 * @param {object} [userConfig={}] 用户全局配置
 * @param {object} [registries={}] 服务注册表
 */
function applyPresentation(config, userConfig = {}, registries = {}) {
  const mode = userConfig.groupIconMode || 'emoji';
  const { emojiMap, iconMap, explicitIcons } = buildPresentationMaps(userConfig, registries);

  // 模式 0: 纯文本无图标模式 (none) - 保持纯净中文组名，零 Emoji 装饰，零 g.icon 挂载
  if (mode === 'none') {
    const stripMap = {};
    (config['proxy-groups'] || []).forEach(g => {
      const rawName = g.name;
      const clean = stripGroupDecoration(rawName);
      if (rawName !== clean) {
        g.name = clean;
        stripMap[rawName] = clean;
      }
      delete g.icon;
    });
    if (Object.keys(stripMap).length > 0) {
      (config['proxy-groups'] || []).forEach(g => {
        if (Array.isArray(g.proxies)) {
          g.proxies = g.proxies.map(p => stripMap[p] || p);
        }
      });
      if (Array.isArray(config.rules)) {
        config.rules = config.rules.map(rule => replaceRuleTarget(rule, stripMap));
      }
      if (config['rule-providers'] && typeof config['rule-providers'] === 'object') {
        Object.values(config['rule-providers']).forEach(rp => {
          if (rp && rp.proxy && stripMap[rp.proxy]) {
            rp.proxy = stripMap[rp.proxy];
          }
        });
      }
    }
    return;
  }

  // 模式 1: 纯图标模式 (icon) - 内部纯净中文即最终名字，零字符串替换，仅挂载 g.icon
  if (mode === 'icon') {
    const stripMap = {};
    (config['proxy-groups'] || []).forEach(g => {
      const rawName = g.name;
      const clean = stripGroupDecoration(rawName);
      if (rawName !== clean) {
        g.name = clean;
        stripMap[rawName] = clean;
      }
      const iconUrl = iconMap[g.name] || iconMap[clean] || iconMap[rawName];
      if (iconUrl && !g.icon) {
        g.icon = iconUrl;
      }
    });
    if (Object.keys(stripMap).length > 0) {
      (config['proxy-groups'] || []).forEach(g => {
        if (Array.isArray(g.proxies)) {
          g.proxies = g.proxies.map(p => stripMap[p] || p);
        }
      });
      if (Array.isArray(config.rules)) {
        config.rules = config.rules.map(rule => replaceRuleTarget(rule, stripMap));
      }
      if (config['rule-providers'] && typeof config['rule-providers'] === 'object') {
        Object.values(config['rule-providers']).forEach(rp => {
          if (rp && rp.proxy && stripMap[rp.proxy]) {
            rp.proxy = stripMap[rp.proxy];
          }
        });
      }
    }
    return;
  }

  // 模式 2 & 3: emoji 或 both 模式 - 统一追加 Emoji 徽标，both 额外注入在线图标
  const needIcons = mode === 'both';

  // 1. 策略组更名与内部代理更名
  (config['proxy-groups'] || []).forEach(g => {
    const rawName = g.name;
    const clean = stripGroupDecoration(rawName);
    const targetName = emojiMap[clean] || emojiMap[rawName];
    if (targetName) {
      g.name = targetName;
    }
    const shouldMount = needIcons || (explicitIcons && (explicitIcons.has(clean) || explicitIcons.has(rawName)));
    const iconUrl = iconMap[g.name] || iconMap[clean] || iconMap[rawName];
    if (shouldMount && iconUrl && !g.icon) {
      g.icon = iconUrl;
    }
    if (Array.isArray(g.proxies)) {
      g.proxies = g.proxies.map(p => emojiMap[stripGroupDecoration(p)] || emojiMap[p] || p);
    }
  });

  // 2. 规则组按 TARGET 字段精准替换（杜绝误伤规则类型、参数或域名关键字）
  if (Array.isArray(config.rules)) {
    const fullRenameMap = { ...emojiMap };
    for (const [k, v] of Object.entries(emojiMap)) {
      const clean = stripGroupDecoration(k);
      if (clean && !fullRenameMap[clean]) fullRenameMap[clean] = v;
    }
    config.rules = config.rules.map(rule => replaceRuleTarget(rule, fullRenameMap));
  }

  // 3. Rule-Providers 的 proxy 引用更新
  if (config['rule-providers'] && typeof config['rule-providers'] === 'object') {
    Object.values(config['rule-providers']).forEach(rp => {
      if (rp && rp.proxy) {
        const clean = stripGroupDecoration(rp.proxy);
        if (emojiMap[clean]) {
          rp.proxy = emojiMap[clean];
        } else if (emojiMap[rp.proxy]) {
          rp.proxy = emojiMap[rp.proxy];
        }
      }
    });
  }
}

module.exports = {
  SKELETON_GROUPS,
  NON_CN_EXCLUDED_GROUPS,
  CN_CORE_PROXY_GROUPS,
  stripGroupDecoration,
  decorateGroupName,
  buildPresentationMaps,
  applyPresentation
};
