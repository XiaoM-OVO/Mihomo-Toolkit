/**
 * Target /manage: routing DSL 编辑器只读速查数据
 */

'use strict';

const yaml = require('yaml');
const { GROUP_KEYS, groupName } = require('../../data/catalog/identity');
const { PRESET_DEFINITIONS, DEFAULT_ROUTING } = require('../../data/default-routing');
const { POOL_NAMES } = require('../../data/default-pools');
const { buildServiceCatalog, ADS_GROUPS } = require('../../config/catalog');
const { BUILTIN_TARGETS } = require('../../strategy/target-registry');
const { resolvePoolDefinitions } = require('../../strategy/pools');

const ROUTING_SERVICE_CATEGORIES = Object.freeze([
  ['ai', 'AI 助手'],
  ['streaming', '流媒体'],
  ['social', '社交平台'],
  ['game', '游戏平台'],
  ['dev', '开发者与学术'],
  ['system', '系统服务']
]);

/**
 * `/manage` 分流 DSL 编辑器的只读参考数据（来自唯一事实源，不在前端硬编码）。
 * 只展示用户当前 profile 可见的预设、服务键、目标与可插入示例。
 * @param {object} config 当前用户层配置
 */
function buildRoutingHelp(config) {
  let registries;
  try {
    registries = buildServiceCatalog(config || {}).toRegistries();
  } catch {
    try {
      registries = buildServiceCatalog({}).toRegistries();
    } catch {
      registries = {};
    }
  }

  const serviceGroups = [];
  for (const [key, label] of ROUTING_SERVICE_CATEGORIES) {
    const services = Object.entries(registries[key] || {})
      .filter(([, item]) => !item?.providerOnly)
      .map(([serviceKey, item]) => ({
        key: serviceKey,
        name: (item && (item.name || item.cleanName)) || serviceKey
      }));
    if (services.length > 0) serviceGroups.push({ key, label, services });
  }
  const specialized = Object.entries(registries.specialized || {}).map(([serviceKey, item]) => ({
    key: serviceKey,
    name: (item && item.name) || serviceKey
  }));
  if (specialized.length > 0) serviceGroups.push({ key: 'specialized', label: '专项服务', services: specialized });
  const aggregates = Object.entries(registries.aggregates || {}).map(([aggregateKey, item]) => ({
    key: (item && (item.refKey || item.key)) || aggregateKey,
    name: (item && item.name) || aggregateKey
  }));
  if (aggregates.length > 0) serviceGroups.push({ key: 'aggregates', label: '聚合组', services: aggregates });
  const ads = Object.entries(ADS_GROUPS).map(([serviceKey, item]) => ({
    key: serviceKey,
    name: (item && item.name) || serviceKey
  }));
  if (ads.length > 0) serviceGroups.push({ key: 'ads', label: groupName(GROUP_KEYS.adBlock), services: ads });

  const currentGroups = Array.isArray(config && config.groups)
    ? config.groups
      .map(group => {
        if (!group || typeof group !== 'object') return null;
        if (typeof group.name === 'string' && group.name.trim()) return group.name.trim();
        if (typeof group.ref === 'string' && group.ref.trim()) return group.ref.trim();
        return null;
      })
      .filter(Boolean)
    : [];
  const directoryGroups = Object.entries(registries.groups || {}).map(([refKey, group]) => ({
    ref: refKey,
    name: (group && group.name) || refKey
  }));
  const activePools = (() => {
    try {
      const defs = resolvePoolDefinitions(config || {});
      const names = defs.map(def => def.name).filter(Boolean);
      return names.length > 0 ? names : Object.values(POOL_NAMES);
    } catch {
      return Object.values(POOL_NAMES);
    }
  })();

  return {
    defaultYaml: yaml.stringify(DEFAULT_ROUTING, { lineWidth: 0 }).replace(/\n$/, ''),
    presets: Object.entries(PRESET_DEFINITIONS).map(([key, def]) => ({
      key,
      label: def.label || key
    })),
    entryFields: [
      { key: 'preset', syntax: 'preset: <预设名>', description: '启用整段官方预设，例如 AI、流媒体或游戏平台。' },
      { key: 'service', syntax: 'service: <服务键>', description: '只启用单个服务；可与 to 搭配改道。' },
      { key: 'rule', syntax: 'rule: <Mihomo 规则>', description: '自定义一条原生规则，如 DOMAIN-SUFFIX,example.com 或 geosite:openai；后面用 to 指定目标。' },
      { key: 'to', syntax: 'to: <目标>', description: '可选。改写到指定内置目标、策略组、目录组或节点池；不写则使用该服务/预设的默认目标。' },
      { key: 'direction', syntax: 'direction: split | return', description: '可选。只在指定流量方向生效：split 去程、return 回国。' },
      { key: 'disabled', syntax: 'disabled: true', description: '可选。关闭同键条目（同键靠后条目优先）；用于暂时关闭而不删除写法。' }
    ],
    serviceGroups,
    builtinTargets: [...BUILTIN_TARGETS],
    currentGroups,
    directoryGroups,
    pools: activePools.map(name => `@pool:${name}`),
    examples: [
      { title: '启用整段官方预设', yaml: '- preset: ai' },
      { title: '只启用某个服务', yaml: '- service: netflix' },
      { title: '改到指定目标（策略组 / 目录组）', yaml: `- service: twitter\n  to: ${groupName(GROUP_KEYS.manual)}` },
      { title: '改到节点池（@pool 需加引号）', yaml: `- service: netflix\n  to: '@pool:${POOL_NAMES.lowMulti}'` },
      { title: '自定义域名规则（交给 DIRECT / 代理组）', yaml: '- rule: DOMAIN-SUFFIX,example.com\n  to: DIRECT' },
      { title: '规则集简写（geosite / geoip）', yaml: '- rule: geosite:openai\n  to: chatgpt' },
      { title: '只在某个方向生效', yaml: '- preset: quic\n  direction: split' },
      { title: '关闭同键槽位（同键靠后条目生效）', yaml: '- preset: social\n  disabled: true' }
    ],
    notes: [
      '这里只写 routing 数组本身：每项以 "- " 开头，不要写顶层 routing:。',
      '数组顺序就是优先级，排在前面的规则先匹配；表里出现即生效，没写就没有。',
      '每个条目只能写 preset / service / rule 三选一，可叠加 to、direction、disabled。',
      `to 可写内置目标、当前策略组名、目录组 ref 键或 @pool:池名；@pool: 开头的目标在 YAML 里要用引号包住（例如 to: '@pool:${POOL_NAMES.lowMulti}'）。写错会在校验时定位到 routing[i]。`,
      '至少保留一条 MATCH 兜底（通常保留 { preset: final }）；留空并保存会删除 routing 键，回退默认分流表。'
    ]
  };
}

module.exports = {
  buildRoutingHelp
};
