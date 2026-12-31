/**
 * Target /manage: profile 读取视图、打码、字段投影与缓存摘要
 */

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const yaml = require('yaml');
const {
  PROFILE_FORM_FIELDS,
  PROFILE_REDACT_PLACEHOLDER,
  ProfileEditError,
  profileError,
  parseProfileConfigContent,
  extractRoutingYamlText
} = require('../../config/profiles');
const { FIELDS } = require('../../data');
const { buildProfileCacheKey } = require('../../pipeline/engine');
const { normalizeCacheDurations } = require('../../io/cache');
const { cloneValue, isPlainObject } = require('./http');
const { MAX_PROFILE_CONFIG_BYTES } = require('./constants');

const FIELD_BY_KEY = new Map(FIELDS.map(field => [field.key, field]));

function effectiveProfileMaxSubscriptions(ctx, runtime) {
  const serverSecurity = (ctx.configState && ctx.configState.localConfig && ctx.configState.localConfig.security) || {};
  const serverMax = Number(serverSecurity.maxSubscriptionUrls) > 0
    ? Number(serverSecurity.maxSubscriptionUrls)
    : 20;
  const profileMax = runtime && runtime.limits && Number(runtime.limits.maxSubscriptions) > 0
    ? Number(runtime.limits.maxSubscriptions)
    : serverMax;
  return Math.min(profileMax, serverMax);
}

function computeEtag(rawBuffer) {
  const hex = crypto.createHash('sha256').update(rawBuffer).digest('hex');
  return `"${hex}"`;
}

function readProfileSnapshot(ctx, runtime) {
  let stat;
  try {
    stat = fs.lstatSync(runtime.configPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new ProfileEditError([profileError('config-missing', 'config', 'profile 配置文件不存在')]);
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ProfileEditError([profileError('config-unsafe', 'config', '拒绝读取非普通文件或符号链接配置文件')]);
  }
  if (stat.size > MAX_PROFILE_CONFIG_BYTES) {
    throw new ProfileEditError([profileError('config-too-large', 'config', `配置文件超过大小上限 ${MAX_PROFILE_CONFIG_BYTES} 字节`)]);
  }
  const rawBuffer = fs.readFileSync(runtime.configPath);
  const raw = rawBuffer.toString('utf8');
  const config = parseProfileConfigContent(raw, {
    maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
  });
  return {
    raw,
    rawBuffer,
    config,
    etag: computeEtag(rawBuffer),
    stat
  };
}

function maskProfileConfig(config) {
  const view = cloneValue(config);
  for (const meta of Object.values(PROFILE_FORM_FIELDS)) {
    if (!Array.isArray(meta.redact) || meta.redact.length === 0) continue;
    const entries = view[meta.bound];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isPlainObject(entry)) continue;
      for (const prop of meta.redact) {
        if (Object.prototype.hasOwnProperty.call(entry, prop) && typeof entry[prop] === 'string' && entry[prop].length > 0) {
          entry[prop] = PROFILE_REDACT_PLACEHOLDER;
        }
      }
    }
  }
  return view;
}

function buildManagedFieldMetadata() {
  return Object.entries(PROFILE_FORM_FIELDS).map(([key, meta]) => {
    const field = FIELD_BY_KEY.get(meta.bound);
    return {
      key,
      kind: meta.kind,
      phase: meta.phase,
      bound: meta.bound,
      resettable: meta.resettable === true,
      redact: Array.isArray(meta.redact) ? [...meta.redact] : [],
      doc: field?.doc || '',
      type: field?.type || '',
      group: field?.group || '',
      default: field?.default
    };
  });
}

function buildManagedValues(config, reveal, rawText) {
  const viewSource = reveal ? cloneValue(config) : maskProfileConfig(config);
  const managed = {};
  for (const [key, meta] of Object.entries(PROFILE_FORM_FIELDS)) {
    if (meta.kind === 'subscription-list') {
      const list = viewSource[meta.bound];
      managed[key] = Array.isArray(list) ? cloneValue(list) : [];
      continue;
    }
    if (meta.kind === 'routing-yaml') {
      if (rawText !== undefined) {
        managed[key] = extractRoutingYamlText(rawText);
      } else if (Array.isArray(viewSource[meta.bound])) {
        managed[key] = yaml.stringify(viewSource[meta.bound], { lineWidth: 0 }).replace(/\n$/, '');
      } else {
        managed[key] = null;
      }
      continue;
    }
    managed[key] = Object.prototype.hasOwnProperty.call(viewSource, meta.bound)
      ? cloneValue(viewSource[meta.bound])
      : null;
  }
  return managed;
}

function summarizeDraft(resolved) {
  const subscriptions = Array.isArray(resolved.subscriptions) ? resolved.subscriptions : [];
  // 静态摘要：仅统计直接写入 subscriptions 的内联节点（远程订阅需要实际拉取，不在预览阶段触网）
  const inlineNodes = subscriptions.filter(sub => (
    sub && typeof sub === 'object' && !sub.url && !sub.uri && (sub.type || sub.server)
  )).length;
  return {
    subscriptions: {
      total: subscriptions.length,
      enabled: subscriptions.filter(sub => sub && sub.enabled !== false).length,
      inline: inlineNodes
    },
    groups: Array.isArray(resolved.groups) ? resolved.groups.length : 0,
    routing: Array.isArray(resolved.routing) ? resolved.routing.length : 0,
    proxies: inlineNodes,
    outputMode: resolved.outputMode || 'config'
  };
}

function peekSavedConfigCache(runtime, savedConfig) {
  const base = {
    draft: false,
    source: 'saved-config',
    label: '当前已保存配置的最近缓存摘要（非草稿构建结果）'
  };
  const cache = runtime?.pipelineRuntime?.cache;
  if (!cache || typeof cache.peek !== 'function') {
    return {
      ...base,
      available: false,
      status: 'unavailable',
      message: '保存后访问 /sub 生成缓存快照后再查看'
    };
  }
  let cacheKey = null;
  try {
    cacheKey = buildProfileCacheKey(savedConfig, {
      profileId: runtime.id,
      mode: savedConfig.outputMode || 'config'
    });
  } catch {
    cacheKey = null;
  }
  if (!cacheKey) {
    return {
      ...base,
      available: false,
      status: 'unavailable',
      message: '当前配置无法计算缓存键；保存后访问 /sub 生成缓存快照'
    };
  }
  const durations = normalizeCacheDurations(savedConfig);
  const peek = cache.peek(cacheKey, durations);
  if (!peek.found || peek.status === 'expired' || peek.status === 'miss') {
    return {
      ...base,
      available: false,
      status: peek.found ? 'expired' : 'miss',
      message: '暂无已保存配置的可用构建快照，保存后访问 /sub 生成'
    };
  }
  const result = peek.result || {};
  const proxies = Array.isArray(result.proxies) ? result.proxies.length : 0;
  const yamlBytes = typeof result.yamlStr === 'string' ? Buffer.byteLength(result.yamlStr, 'utf8') : 0;
  return {
    ...base,
    available: true,
    status: peek.status,
    cachedAt: peek.entryCreatedAt ? new Date(peek.entryCreatedAt).toISOString() : null,
    remainingSec: peek.remainingSec,
    degraded: peek.degraded === true,
    usableSubCount: peek.usableSubCount,
    failedTags: Array.isArray(peek.failedTags) ? peek.failedTags : [],
    staleTags: Array.isArray(peek.staleTags) ? peek.staleTags : [],
    artifact: { proxies, yamlBytes }
  };
}

module.exports = {
  effectiveProfileMaxSubscriptions,
  computeEtag,
  readProfileSnapshot,
  maskProfileConfig,
  buildManagedFieldMetadata,
  buildManagedValues,
  summarizeDraft,
  peekSavedConfigCache
};
