/**
 * Config Layer: 多租户 profile 表单契约、字段白名单与错误模型
 */

'use strict';

const { PROFILE_SCOPE_FIELDS, SERVER_SCOPE_FIELDS, INLINE_URI_SCHEMES } = require('../../data');

/** Profile id 白名单正则：小写字母/数字/下划线/短横线，长度 1-32 */
const PROFILE_ID_PATTERN = /^[a-z0-9_-]{1,32}$/;

/** Token 明文固定前缀 */
const TOKEN_PREFIX = 'mtk_';

/** 落盘哈希固定前缀（sha256 十六进制） */
const TOKEN_HASH_PREFIX = 'sha256:';
const TOKEN_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** 每 profile 默认配额（并发构建数 / 订阅数上限） */
const DEFAULT_PROFILE_LIMITS = Object.freeze({
  maxConcurrentBuilds: 2,
  maxSubscriptions: 20
});

/** 每 profile 独立构建缓存容量上限 */
const PROFILE_CACHE_MAX_ENTRIES = 16;

const PROFILE_ALLOWED_KEY_SET = new Set(PROFILE_SCOPE_FIELDS);
const SERVER_SCOPE_KEY_SET = new Set(SERVER_SCOPE_FIELDS);
const INLINE_URI_SCHEME_SET = new Set(INLINE_URI_SCHEMES);

/** 打码占位符：GET 打码响应与 PUT 回写拒绝共用，避免把展示用占位值写进配置 */
const PROFILE_REDACT_PLACEHOLDER = '***REDACTED***';

/** 纳管字段的合法控件类型 */
const PROFILE_FORM_KINDS = new Set([
  'subscription-list',
  'boolean',
  'string',
  'string[]',
  'routing-yaml'
]);

/**
 * Phase 2 自助表单纳管字段清单（`表单 key → { kind, bound, phase, resettable?, redact? }`）。
 * 与 `field-registry` 的字段声明解耦：这里只冻结「表单可以写哪些字段、用什么控件」，
 * 字段说明/类型投影仍来自 field-registry；未列入本表的 `scope: profile` 字段一律拒绝写入。
 * `bound` 指向实际写入 config 文件的顶层字段。
 *
 * 注意：`routing`（Phase 3）以原始 YAML 数组文本编辑，不提供开关式表单控件：
 * 分流规则只认 DSL 表「表里出现即生效、没写就没有」，任何布尔投影都会与
 * `preset` / `service` / `rule` / `direction` / `to` 的语义冲突。
 */
const PROFILE_FORM_FIELDS = Object.freeze({
  // 一期：订阅清单（分流 preset 开关因与 DSL 语义冲突已移除）
  subscriptions: Object.freeze({
    kind: 'subscription-list',
    bound: 'subscriptions',
    phase: 1,
    resettable: true,
    redact: Object.freeze(['url', 'uri'])
  }),
  // 二期（P2-7）：常用清洗/重命名开关
  enableDedupe: Object.freeze({ kind: 'boolean', bound: 'enableDedupe', phase: 2, resettable: true }),
  enableNodeSort: Object.freeze({ kind: 'boolean', bound: 'enableNodeSort', phase: 2, resettable: true }),
  removeInfoNodes: Object.freeze({ kind: 'boolean', bound: 'removeInfoNodes', phase: 2, resettable: true }),
  enableNodeRename: Object.freeze({ kind: 'boolean', bound: 'enableNodeRename', phase: 2, resettable: true }),
  renameTemplate: Object.freeze({ kind: 'string', bound: 'renameTemplate', phase: 2, resettable: true }),
  strictRegionMatch: Object.freeze({ kind: 'boolean', bound: 'strictRegionMatch', phase: 2, resettable: true }),
  // 三期：直接编辑 routing DSL（YAML 数组原文；null 删除键回退默认分流表）
  routing: Object.freeze({ kind: 'routing-yaml', bound: 'routing', phase: 3, resettable: true })
});

// 元数据自检：字段必须绑定到 scope: profile 的真实字段
for (const [key, meta] of Object.entries(PROFILE_FORM_FIELDS)) {
  if (!meta || typeof meta !== 'object' || !PROFILE_FORM_KINDS.has(meta.kind)) {
    throw new Error(`[Profile] 表单字段 ${key} 的 kind 非法`);
  }
  if (typeof meta.bound !== 'string' || !PROFILE_ALLOWED_KEY_SET.has(meta.bound)) {
    throw new Error(`[Profile] 表单字段 ${key} 绑定的 ${meta.bound} 不属于 scope: profile`);
  }
  if (meta.phase !== 1 && meta.phase !== 2 && meta.phase !== 3) {
    throw new Error(`[Profile] 表单字段 ${key} 的 phase 必须是 1 / 2 / 3`);
  }
  if (meta.redact !== undefined && (!Array.isArray(meta.redact) || meta.redact.some(k => typeof k !== 'string'))) {
    throw new Error(`[Profile] 表单字段 ${key} 的 redact 必须是字符串数组`);
  }
}

/** 结构化表单/配置校验错误条目 */
function profileError(code, errorPath, message) {
  return { path: String(errorPath), code: String(code), message: String(message) };
}

/** 带 `errors: [{ path, code, message }]` 的统一错误对象 */
class ProfileEditError extends Error {
  constructor(errors) {
    const list = (Array.isArray(errors) ? errors : [errors]).filter(Boolean);
    super(list.map(item => item.message).join('; ') || '[Profile] 配置校验失败');
    this.name = 'ProfileEditError';
    this.errors = list;
  }
}

/** 响应错误契约：`{ ok: false, errors: [{ path, code, message }] }` */
function toProfileErrorPayload(errorOrErrors) {
  let errors;
  if (errorOrErrors && Array.isArray(errorOrErrors.errors)) {
    errors = errorOrErrors.errors;
  } else if (Array.isArray(errorOrErrors)) {
    errors = errorOrErrors;
  } else {
    const message = errorOrErrors && errorOrErrors.message ? errorOrErrors.message : String(errorOrErrors);
    errors = [profileError('invalid-config', 'config', message)];
  }
  return { ok: false, errors };
}

/** 从既有校验异常推断 `{ path, code, message }` */
function inferProfileError(err, fallback = { path: 'config', code: 'invalid-config' }) {
  if (err instanceof ProfileEditError) return err;
  const message = err && err.message ? err.message : String(err);
  let code = fallback.code || 'invalid-config';
  if (/服务端级字段|scope: server/.test(message)) code = 'server-field';
  else if (/打码占位符/.test(message)) code = 'masked-value';
  else if (/未知字段/.test(message)) code = 'unknown-field';
  else if (/超过配额/.test(message)) code = 'quota-exceeded';

  let errorPath = fallback.path || 'config';
  const quoted = /字段\s+`([^`]+)`/.exec(message) || /字段\s+「([^」]+)」/.exec(message);
  if (quoted) {
    errorPath = quoted[1];
  } else {
    const knownField = /(?:^|\[(?:Profile|Config)\]\s+)((?:subscriptions|routing|groups|pools|exemptGroups)(?:\[\d+\])?(?:\.[A-Za-z0-9_-]+)*)/.exec(message)
      || /^((?:subscriptions|routing|groups|pools|exemptGroups)(?:\[\d+\])?(?:\.[A-Za-z0-9_-]+)*)/.exec(message)
      || /\[(?:Profile|Config)\]\s+([A-Za-z_][A-Za-z0-9_]*)(?=[:.\s])/.exec(message);
    if (knownField) errorPath = knownField[1];
  }
  return profileError(code, errorPath, message);
}

/** 将任意校验异常包装为 ProfileEditError */
function toProfileEditError(err, fallback) {
  if (err instanceof ProfileEditError) return err;
  const info = inferProfileError(err, fallback);
  return new ProfileEditError([info]);
}

/** 判断字符串是否含打码占位符（含历史 `https://***` 形态，大小写不敏感） */
function containsRedactedPlaceholder(value) {
  if (typeof value !== 'string') return false;
  const lower = value.toLowerCase();
  if (lower.includes('***redacted***') || lower.includes('***redacted')) return true;
  return /^\s*(?:https?:\/\/)?\*{3,}(?:\/|\s*$)/i.test(value);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneValue(v);
    return out;
  }
  return value;
}

module.exports = {
  PROFILE_ID_PATTERN,
  TOKEN_PREFIX,
  TOKEN_HASH_PREFIX,
  TOKEN_HASH_PATTERN,
  DEFAULT_PROFILE_LIMITS,
  PROFILE_CACHE_MAX_ENTRIES,
  PROFILE_REDACT_PLACEHOLDER,
  PROFILE_FORM_FIELDS,
  PROFILE_ALLOWED_KEY_SET,
  SERVER_SCOPE_KEY_SET,
  INLINE_URI_SCHEME_SET,
  profileError,
  ProfileEditError,
  toProfileErrorPayload,
  inferProfileError,
  toProfileEditError,
  containsRedactedPlaceholder,
  isPlainObject,
  cloneValue
};
