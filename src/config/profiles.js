/**
 * -----------------------------------------------------------------------------
 * Config Layer: 多租户账号登记与用户层配置装载 (Profile Registry & Loader)
 * -----------------------------------------------------------------------------
 * 职责：
 * 1. 读取/原子写入 `PROFILES_DIR/registry.yaml`（账号登记表，只存 token 哈希）
 * 2. 生成/哈希 `mtk_` 形态凭据（明文只在创建/轮换时输出一次）
 * 3. 用户层 profile 配置的 fail-closed 校验：只允许 `scope: 'profile'` 字段，
 *    硬拒绝 `include` / `servicesConfigFile` / `authToken` 等 server 字段与未知字段
 * 4. 配置路径约束：必须位于 `PROFILES_DIR/profiles/` 内，拒绝符号链接逃逸
 *
 * 本模块属于 config 层：只做纯数据校验与文件装载，不感知 HTTP / 流水线运行态。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('yaml');
const { PROFILE_SCOPE_FIELDS, SERVER_SCOPE_FIELDS, INLINE_URI_SCHEMES } = require('../data');
const { PRESET_DEFINITIONS, DEFAULT_ROUTING } = require('../data/default-routing');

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

/** 分流预设开关的稳定展示/插入顺序（必须与 PRESET_DEFINITIONS 键集合一致） */
const PROFILE_ROUTING_PRESET_ORDER = Object.freeze([
  'subscription', 'quic', 'ads', 'ai', 'streaming', 'social', 'game', 'dev',
  'specialized', 'system', 'process', 'bt', 'download', 'domestic', 'final'
]);

/** 纳管字段的合法控件类型 */
const PROFILE_FORM_KINDS = new Set([
  'subscription-list',
  'routing-presets',
  'boolean',
  'string',
  'string[]'
]);

/**
 * Phase 2 自助表单纳管字段清单（`表单 key → { kind, bound, phase, resettable?, redact? }`）。
 * 与 `field-registry` 的字段声明解耦：这里只冻结「表单可以写哪些字段、用什么控件」，
 * 字段说明/类型投影仍来自 field-registry；未列入本表的 `scope: profile` 字段一律拒绝写入。
 * `bound` 指向实际写入 config 文件的顶层字段；`routingPresets` 是绑定 `routing` 的合成开关。
 */
const PROFILE_FORM_FIELDS = Object.freeze({
  // 一期：订阅清单 + 分流预设开关
  subscriptions: Object.freeze({
    kind: 'subscription-list',
    bound: 'subscriptions',
    phase: 1,
    resettable: true,
    redact: Object.freeze(['url', 'uri'])
  }),
  routingPresets: Object.freeze({
    kind: 'routing-presets',
    bound: 'routing',
    phase: 1,
    resettable: true
  }),
  // 二期（P2-7）：常用清洗/重命名开关
  enableDedupe: Object.freeze({ kind: 'boolean', bound: 'enableDedupe', phase: 2, resettable: true }),
  enableNodeSort: Object.freeze({ kind: 'boolean', bound: 'enableNodeSort', phase: 2, resettable: true }),
  removeInfoNodes: Object.freeze({ kind: 'boolean', bound: 'removeInfoNodes', phase: 2, resettable: true }),
  enableNodeRename: Object.freeze({ kind: 'boolean', bound: 'enableNodeRename', phase: 2, resettable: true }),
  renameTemplate: Object.freeze({ kind: 'string', bound: 'renameTemplate', phase: 2, resettable: true }),
  strictRegionMatch: Object.freeze({ kind: 'boolean', bound: 'strictRegionMatch', phase: 2, resettable: true })
});

// 元数据自检：字段必须绑定到 scope: profile 的真实字段；路由预设顺序必须覆盖全部预设
for (const [key, meta] of Object.entries(PROFILE_FORM_FIELDS)) {
  if (!meta || typeof meta !== 'object' || !PROFILE_FORM_KINDS.has(meta.kind)) {
    throw new Error(`[Profile] 表单字段 ${key} 的 kind 非法`);
  }
  if (typeof meta.bound !== 'string' || !PROFILE_ALLOWED_KEY_SET.has(meta.bound)) {
    throw new Error(`[Profile] 表单字段 ${key} 绑定的 ${meta.bound} 不属于 scope: profile`);
  }
  if (meta.phase !== 1 && meta.phase !== 2) {
    throw new Error(`[Profile] 表单字段 ${key} 的 phase 必须是 1 或 2`);
  }
  if (meta.redact !== undefined && (!Array.isArray(meta.redact) || meta.redact.some(k => typeof k !== 'string'))) {
    throw new Error(`[Profile] 表单字段 ${key} 的 redact 必须是字符串数组`);
  }
}
{
  const presetKeys = Object.keys(PRESET_DEFINITIONS).sort();
  const ordered = [...PROFILE_ROUTING_PRESET_ORDER].sort();
  if (presetKeys.length !== ordered.length || presetKeys.some((k, i) => k !== ordered[i])) {
    throw new Error('[Profile] PROFILE_ROUTING_PRESET_ORDER 与 PRESET_DEFINITIONS 键集合不一致');
  }
}
const PROFILE_ROUTING_PRESET_RANK = new Map(PROFILE_ROUTING_PRESET_ORDER.map((name, index) => [name, index]));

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

function readEffectiveRouting(current) {
  if (Object.prototype.hasOwnProperty.call(current, 'routing')) {
    if (!Array.isArray(current.routing)) {
      throw new ProfileEditError([
        profileError('invalid-config', 'routing', '当前配置的 routing 必须是数组，无法应用分流预设开关')
      ]);
    }
    return cloneValue(current.routing);
  }
  return cloneValue(DEFAULT_ROUTING);
}

function setRoutingPresetEnabled(routing, preset, enabled) {
  let lastIndex = -1;
  for (let i = 0; i < routing.length; i++) {
    const entry = routing[i];
    if (isPlainObject(entry) && entry.preset === preset && entry.direction === undefined) {
      lastIndex = i;
    }
  }
  if (!enabled) {
    if (lastIndex === -1) return false;
    const entry = routing[lastIndex];
    if (entry.disabled === true) return false;
    entry.disabled = true;
    return true;
  }
  if (lastIndex !== -1) {
    const entry = routing[lastIndex];
    if (entry.disabled === true) {
      delete entry.disabled;
      return true;
    }
    return false;
  }
  const newEntry = { preset };
  const rank = PROFILE_ROUTING_PRESET_RANK.get(preset);
  let insertAt = routing.length;
  for (let i = 0; i < routing.length; i++) {
    const entry = routing[i];
    const other = isPlainObject(entry) ? entry.preset : undefined;
    if (typeof other === 'string' && PROFILE_ROUTING_PRESET_RANK.has(other) && PROFILE_ROUTING_PRESET_RANK.get(other) > rank) {
      insertAt = i;
      break;
    }
  }
  routing.splice(insertAt, 0, newEntry);
  return true;
}

function validateFormValue(meta, key, value, errors) {
  if (meta.kind === 'boolean') {
    if (typeof value !== 'boolean') {
      errors.push(profileError('invalid-type', key, `${key} 必须是布尔值`));
      return false;
    }
    return true;
  }
  if (meta.kind === 'string') {
    if (typeof value !== 'string') {
      errors.push(profileError('invalid-type', key, `${key} 必须是字符串`));
      return false;
    }
    return true;
  }
  if (meta.kind === 'string[]') {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      errors.push(profileError('invalid-type', key, `${key} 必须是字符串数组`));
      return false;
    }
    return true;
  }
  if (meta.kind === 'subscription-list') {
    if (!Array.isArray(value)) {
      errors.push(profileError('invalid-type', key, `${key} 必须是订阅条目数组`));
      return false;
    }
    value.forEach((item, index) => {
      if (!isPlainObject(item)) {
        errors.push(profileError('invalid-type', `${key}[${index}]`, `${key}[${index}] 必须是对象`));
        return;
      }
      for (const prop of meta.redact || []) {
        if (containsRedactedPlaceholder(item[prop])) {
          errors.push(profileError('masked-value', `${key}[${index}].${prop}`,
            `${key}[${index}].${prop} 含打码占位符，不能回写配置`));
        }
      }
    });
    return true;
  }
  return true;
}

/**
 * 按 Phase 2 纳管字段清单把结构化 patch 合并进当前用户层配置（纯函数，不修改入参）。
 * 三态语义：字段未出现=保持原值；出现=覆盖；null=删除键回退默认（需 resettable）；
 * 数组字段空数组=显式清空，null=删除键。
 * 未知字段 / 未纳管 profile 字段 / server 字段按契约拒绝；打码占位符拒绝回写。
 * @param {object} current 当前原始用户层配置对象
 * @param {object} patch 表单 patch 对象
 * @returns {object} 合并后的新配置对象
 */
function applyProfilePatch(current, patch) {
  if (!isPlainObject(current)) {
    throw new ProfileEditError([profileError('invalid-config', 'config', '当前用户层配置必须是对象')]);
  }
  if (!isPlainObject(patch)) {
    throw new ProfileEditError([profileError('invalid-patch', 'patch', 'patch 必须是对象')]);
  }
  const errors = [];
  const next = cloneValue(current);
  let routingTouched = false;
  let routingDirty = false;
  let routing = null;

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const meta = Object.prototype.hasOwnProperty.call(PROFILE_FORM_FIELDS, key)
      ? PROFILE_FORM_FIELDS[key]
      : null;
    if (!meta) {
      if (SERVER_SCOPE_KEY_SET.has(key)) {
        errors.push(profileError('server-field', key, `字段 ${key} 属于服务端级字段（scope: server），禁止通过表单写入`));
      } else if (PROFILE_ALLOWED_KEY_SET.has(key)) {
        errors.push(profileError('unmanaged-field', key, `字段 ${key} 未纳入 Phase 2 自助表单，禁止通过 patch 写入`));
      } else {
        errors.push(profileError('unknown-field', key, `未知字段 ${key}：不在纳管表单字段清单中`));
      }
      continue;
    }

    if (value === null) {
      if (meta.resettable !== true) {
        errors.push(profileError('invalid-value', key, `字段 ${key} 不允许通过 null 重置`));
        continue;
      }
      delete next[meta.bound];
      continue;
    }

    if (!validateFormValue(meta, key, value, errors)) continue;

    if (meta.kind === 'routing-presets') {
      if (!isPlainObject(value)) {
        errors.push(profileError('invalid-type', key, `${key} 必须是「预设名 → 布尔值」对象`));
        continue;
      }
      if (!routingTouched) {
        try {
          routing = readEffectiveRouting(current);
        } catch (err) {
          errors.push(...(toProfileEditError(err).errors));
          routing = null;
          routingTouched = true;
          continue;
        }
        routingTouched = true;
      }
      if (!routing) continue;
      for (const [preset, enabled] of Object.entries(value)) {
        if (enabled === undefined) continue;
        if (!Object.prototype.hasOwnProperty.call(PRESET_DEFINITIONS, preset)) {
          errors.push(profileError('unknown-preset', `${key}.${preset}`, `未知分流预设「${preset}」`));
          continue;
        }
        if (typeof enabled !== 'boolean') {
          errors.push(profileError('invalid-type', `${key}.${preset}`, `${key}.${preset} 必须是布尔值`));
          continue;
        }
        if (setRoutingPresetEnabled(routing, preset, enabled)) routingDirty = true;
      }
      continue;
    }

    next[meta.bound] = cloneValue(value);
  }

  if (errors.length > 0) throw new ProfileEditError(errors);
  if (routingTouched && routing && routingDirty) next.routing = routing;
  return next;
}

/** 从当前用户层配置推导每个分流预设的开关状态（缺省 routing 按默认表） */
function getRoutingPresetSwitches(config) {
  const source = isPlainObject(config) ? config : {};
  const routing = Array.isArray(source.routing) ? source.routing : DEFAULT_ROUTING;
  const state = {};
  for (const preset of Object.keys(PRESET_DEFINITIONS)) {
    let last = null;
    for (const entry of routing) {
      if (isPlainObject(entry) && entry.preset === preset && entry.direction === undefined) {
        last = entry;
      }
    }
    state[preset] = !!last && last.disabled !== true;
  }
  return state;
}

/**
 * 对 YAML 原文做 Document API 局部更新：只改 patch 涉及到的绑定顶层字段，
 * 保留其余字段/注释/顺序；返回 `{ text, config }`。不写盘、不做 schema 校验。
 */
function patchProfileConfigDocument(rawText, patch) {
  const text = rawText === undefined || rawText === null ? '' : String(rawText);
  let parsed;
  try {
    parsed = text.trim() ? yaml.parse(text) : {};
  } catch (err) {
    throw new ProfileEditError([profileError('invalid-config', 'config', `用户层配置解析失败：${err.message}`)]);
  }
  if (parsed === null || parsed === undefined) parsed = {};
  let current;
  try {
    current = assertProfileConfigSafe(parsed);
  } catch (err) {
    throw toProfileEditError(err);
  }
  const next = applyProfilePatch(current, patch);

  const affectedBounds = new Set();
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === undefined) continue;
    const meta = PROFILE_FORM_FIELDS[key];
    if (meta) affectedBounds.add(meta.bound);
  }

  // 语义无变化（如空 patch、开关重置后与当前一致、重置不存在的 routing）时不重写原文，避免无谓改格式
  let semanticChanged = false;
  for (const bound of affectedBounds) {
    const hadKey = Object.prototype.hasOwnProperty.call(current, bound);
    const hasKey = Object.prototype.hasOwnProperty.call(next, bound);
    if (hadKey !== hasKey) {
      semanticChanged = true;
      break;
    }
    if (hadKey && JSON.stringify(current[bound]) !== JSON.stringify(next[bound])) {
      semanticChanged = true;
      break;
    }
  }

  if (!semanticChanged) {
    return { text, config: current };
  }

  let doc;
  try {
    doc = yaml.parseDocument(text);
  } catch (err) {
    throw new ProfileEditError([profileError('invalid-config', 'config', `用户层配置解析失败：${err.message}`)]);
  }
  if (doc.contents === null || doc.contents === undefined) {
    doc.contents = doc.createNode({});
  }
  if (!yaml.isMap(doc.contents)) {
    throw new ProfileEditError([profileError('invalid-config', 'config', '用户层配置顶层必须是对象')]);
  }
  for (const bound of affectedBounds) {
    if (Object.prototype.hasOwnProperty.call(next, bound)) {
      doc.set(bound, next[bound]);
    } else {
      deleteDocumentKeyPreservingComments(doc, bound);
    }
  }
  return {
    text: doc.toString({ flowCollectionPadding: false, lineWidth: 0 }),
    config: next
  };
}

/**
 * 删除顶层 key 时尽量保留其前置注释：转挂到下一个 key（无下一个则提升为文档头注释）。
 * YAML 库默认会把 commentBefore 随节点一并删除，这里避免「删字段丢整段注释」。
 */
function deleteDocumentKeyPreservingComments(doc, key) {
  const map = doc.contents;
  if (!yaml.isMap(map)) {
    doc.delete(key);
    return;
  }
  const index = map.items.findIndex(pair => pair && pair.key && pair.key.value === key);
  if (index === -1) return;
  const pair = map.items[index];
  const leading = pair.key && pair.key.commentBefore;
  doc.delete(key);
  if (!leading) return;
  const nextPair = map.items[index];
  if (nextPair && nextPair.key) {
    nextPair.key.commentBefore = nextPair.key.commentBefore
      ? `${leading}\n${nextPair.key.commentBefore}`
      : leading;
    return;
  }
  doc.commentBefore = doc.commentBefore ? `${leading}\n${doc.commentBefore}` : leading;
}

/** 生成新 token：mtk_ + 32 字节随机 (base64url) */
function generateToken() {
  return `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

/** 计算 token 落盘哈希：sha256:<hex> */
function hashToken(token) {
  const digest = crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
  return `${TOKEN_HASH_PREFIX}${digest}`;
}

/** 校验 profile id 是否合法 */
function isValidProfileId(id) {
  return typeof id === 'string' && PROFILE_ID_PATTERN.test(id);
}

/** 解析 PROFILES_DIR：显式参数 > 环境变量 > 默认 ./data */
function resolveProfilesDir(options = {}) {
  if (options.profilesDir) return path.resolve(String(options.profilesDir));
  const envDir = options.env && options.env.PROFILES_DIR !== undefined
    ? options.env.PROFILES_DIR
    : process.env.PROFILES_DIR;
  if (envDir && String(envDir).trim()) return path.resolve(String(envDir).trim());
  return path.resolve(process.cwd(), 'data');
}

function getRegistryPath(profilesDir) {
  return path.join(path.resolve(profilesDir), 'registry.yaml');
}

function getProfilesRoot(profilesDir) {
  return path.join(path.resolve(profilesDir), 'profiles');
}

function getProfileConfigPath(profilesDir, profileId) {
  if (!isValidProfileId(profileId)) {
    throw new Error(`[Profile] 非法 profile id「${profileId}」：只允许 ${PROFILE_ID_PATTERN}`);
  }
  return path.join(getProfilesRoot(profilesDir), `${profileId}.yaml`);
}

function isPathInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 校验并解析 profile 配置文件路径：必须落在 PROFILES_DIR/profiles/ 内，
 * 拒绝符号链接与 realpath 目录逃逸。
 * @param {string} profilesDir
 * @param {string} configValue registry 中登记的 config 路径
 * @returns {{ absPath: string, relativePath: string }}
 */
function resolveProfileConfigPath(profilesDir, configValue) {
  if (typeof configValue !== 'string' || !configValue.trim()) {
    throw new Error('[Profile] registry 条目的 config 必须是非空路径字符串');
  }
  const dir = path.resolve(profilesDir);
  const profilesRoot = getProfilesRoot(dir);
  const absPath = path.resolve(dir, configValue.trim());
  if (!isPathInside(profilesRoot, absPath)) {
    throw new Error(`[Profile] config 路径必须位于 ${profilesRoot} 内：${configValue}`);
  }
  const ext = path.extname(absPath).toLowerCase();
  if (!['.yaml', '.yml', '.json'].includes(ext)) {
    throw new Error(`[Profile] config 仅支持 .yaml / .yml / .json：${configValue}`);
  }

  const rootReal = fs.existsSync(profilesRoot) ? fs.realpathSync(profilesRoot) : profilesRoot;

  // 逐级检查 profilesRoot 之下的已存在路径：拒绝符号链接（不跟随链接向外逃逸）
  const relParts = path.relative(profilesRoot, absPath).split(path.sep).filter(Boolean);
  let cursor = profilesRoot;
  for (const part of relParts) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) break;
    const lst = fs.lstatSync(cursor);
    if (lst.isSymbolicLink()) {
      throw new Error(`[Profile] config 路径不得经过符号链接：${configValue}`);
    }
    if (cursor === absPath) {
      const real = fs.realpathSync(cursor);
      if (!isPathInside(rootReal, real)) {
        throw new Error(`[Profile] config 路径 realpath 逃逸出 profiles 目录：${configValue}`);
      }
    }
  }
  if (fs.existsSync(profilesRoot) && fs.existsSync(absPath)) {
    const real = fs.realpathSync(absPath);
    if (!isPathInside(rootReal, real)) {
      throw new Error(`[Profile] config 路径 realpath 逃逸出 profiles 目录：${configValue}`);
    }
  }

  return {
    absPath,
    relativePath: `./${path.relative(dir, absPath).split(path.sep).join('/')}`
  };
}

/** 同目录临时文件 + fsync + 原子 rename 写入（不跟随符号链接） */
function atomicWriteFile(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(filePath)) {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      throw new Error(`[Profile] 拒绝写入符号链接：${filePath}`);
    }
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w', options.mode === undefined ? 0o600 : options.mode);
    fs.writeSync(fd, String(content), 0, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch (_) { /* 部分文件系统不支持 fsync 文件，忽略 */ }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
    if (options.mode !== undefined) {
      try { fs.chmodSync(filePath, options.mode); } catch (_) {}
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

function assertPositiveInteger(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`[Profile] ${label} 必须是正整数`);
  }
  return value;
}

/** 归一化/校验 limits 对象 */
function normalizeProfileLimits(limits, label = 'limits') {
  if (limits === undefined || limits === null) return { ...DEFAULT_PROFILE_LIMITS };
  if (typeof limits !== 'object' || Array.isArray(limits)) {
    throw new Error(`[Profile] ${label} 必须是对象`);
  }
  const allowed = new Set(['maxConcurrentBuilds', 'maxSubscriptions']);
  for (const key of Object.keys(limits)) {
    if (!allowed.has(key)) throw new Error(`[Profile] ${label} 含未知配额字段：${key}`);
  }
  return {
    maxConcurrentBuilds: limits.maxConcurrentBuilds === undefined
      ? DEFAULT_PROFILE_LIMITS.maxConcurrentBuilds
      : assertPositiveInteger(limits.maxConcurrentBuilds, `${label}.maxConcurrentBuilds`),
    maxSubscriptions: limits.maxSubscriptions === undefined
      ? DEFAULT_PROFILE_LIMITS.maxSubscriptions
      : assertPositiveInteger(limits.maxSubscriptions, `${label}.maxSubscriptions`)
  };
}

/**
 * 解析并校验 registry 文档（纯解析，不读盘）
 * @param {any} document yaml.parse 结果
 * @param {string} profilesDir
 * @returns {object[]} 归一化后的 profile 条目（含 configPath 绝对路径）
 */
function parseRegistryDocument(document, profilesDir) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('[Profile] registry.yaml 顶层必须是对象（含 profiles 列表）');
  }
  for (const key of Object.keys(document)) {
    if (key !== 'profiles') throw new Error(`[Profile] registry.yaml 含未知顶层字段：${key}`);
  }
  if (!Array.isArray(document.profiles)) {
    throw new Error('[Profile] registry.yaml 的 profiles 必须是数组');
  }
  const allowedEntryKeys = new Set(['id', 'name', 'role', 'tokenHash', 'config', 'disabled', 'limits']);
  const seenIds = new Set();
  const seenHashes = new Set();
  const entries = [];

  document.profiles.forEach((raw, index) => {
    const label = `profiles[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`[Profile] ${label} 必须是对象`);
    }
    for (const key of Object.keys(raw)) {
      if (!allowedEntryKeys.has(key)) throw new Error(`[Profile] ${label} 含未知字段：${key}`);
    }
    const id = raw.id;
    if (!isValidProfileId(id)) {
      throw new Error(`[Profile] ${label}.id 非法「${id}」：只允许 ${PROFILE_ID_PATTERN}`);
    }
    if (seenIds.has(id)) throw new Error(`[Profile] ${label}.id 重复：${id}`);
    seenIds.add(id);

    const role = raw.role === undefined ? 'user' : raw.role;
    if (role !== 'admin' && role !== 'user') {
      throw new Error(`[Profile] ${label}.role 必须是 admin 或 user`);
    }

    let name = id;
    if (raw.name !== undefined) {
      if (typeof raw.name !== 'string') throw new Error(`[Profile] ${label}.name 必须是字符串`);
      if (raw.name.trim()) name = raw.name.trim();
    }

    let tokenHash = '';
    if (raw.tokenHash !== undefined && raw.tokenHash !== null && raw.tokenHash !== '') {
      if (typeof raw.tokenHash !== 'string' || !TOKEN_HASH_PATTERN.test(raw.tokenHash)) {
        throw new Error(`[Profile] ${label}.tokenHash 格式必须是 sha256:<64位小写十六进制>`);
      }
      tokenHash = raw.tokenHash;
      if (seenHashes.has(tokenHash)) throw new Error(`[Profile] ${label}.tokenHash 与其他 profile 重复`);
      seenHashes.add(tokenHash);
    }

    if (raw.disabled !== undefined && typeof raw.disabled !== 'boolean') {
      throw new Error(`[Profile] ${label}.disabled 必须是布尔值`);
    }

    const { absPath, relativePath } = resolveProfileConfigPath(profilesDir, raw.config);
    const limits = normalizeProfileLimits(raw.limits, `${label}.limits`);

    entries.push({
      id,
      name,
      role,
      tokenHash,
      config: raw.config.trim(),
      configPath: absPath,
      relativePath,
      disabled: raw.disabled === true,
      limits
    });
  });

  return entries;
}

/**
 * 读取 registry.yaml。
 * 文件不存在返回 `{ exists: false, entries: [] }`（保持单租户兼容路径）；存在但非法直接抛错。
 */
function loadRegistry(profilesDir, options = {}) {
  const dir = path.resolve(profilesDir);
  const registryPath = getRegistryPath(dir);
  if (!fs.existsSync(registryPath)) {
    return { exists: false, profilesDir: dir, registryPath, mtimeMs: 0, entries: [], byId: new Map() };
  }
  const stat = fs.statSync(registryPath);
  const raw = fs.readFileSync(registryPath, 'utf8');
  let document;
  try {
    document = yaml.parse(raw);
  } catch (err) {
    throw new Error(`[Profile] registry.yaml 解析失败：${err.message}`);
  }
  if (document === null || document === undefined) {
    document = {};
  }
  const entries = parseRegistryDocument(document, dir);
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  if (options.verifyFiles === true) {
    for (const entry of entries) {
      if (!fs.existsSync(entry.configPath)) {
        throw new Error(`[Profile] profile「${entry.id}」配置文件不存在：${entry.relativePath}`);
      }
    }
  }
  return { exists: true, profilesDir: dir, registryPath, mtimeMs: stat.mtimeMs, entries, byId };
}

/** 序列化 registry 条目为 YAML 文本（只写落盘字段，不写内部绝对路径） */
function serializeRegistry(entries) {
  const profiles = entries.map(entry => ({
    id: entry.id,
    name: entry.name || entry.id,
    role: entry.role || 'user',
    tokenHash: entry.tokenHash || '',
    config: entry.config || entry.relativePath || `./profiles/${entry.id}.yaml`,
    disabled: entry.disabled === true,
    limits: normalizeProfileLimits(entry.limits)
  }));
  return `# Mihomo-Toolkit 账号登记表（仅存 token 哈希，请勿提交到公共仓库）\n${yaml.stringify({ profiles })}`;
}

/** 原子写入 registry.yaml（权限 600） */
function saveRegistry(profilesDir, entries) {
  const dir = path.resolve(profilesDir);
  fs.mkdirSync(dir, { recursive: true });
  const content = serializeRegistry(entries);
  atomicWriteFile(getRegistryPath(dir), content, { mode: 0o600 });
}

/**
 * 用户层配置 fail-closed 校验：
 * - 只允许 field-registry 中 scope: 'profile' 的字段（未知字段拒绝）
 * - scope: 'server' 字段（include / servicesConfigFile / authToken / DNS / 本机路径 / 配额等）一律硬拒绝
 * - subscriptions[].url 仅允许 http(s) URL；subscriptions[].uri 仅允许内联节点协议
 * @param {any} config 待校验用户层配置
 * @param {{ maxSubscriptions?: number }} [options]
 * @returns {object} 原配置对象（校验通过）
 */
function assertProfileConfigSafe(config, options = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('[Profile] 用户层配置顶层必须是对象');
  }
  for (const key of Object.keys(config)) {
    if (SERVER_SCOPE_KEY_SET.has(key)) {
      throw new Error(`[Profile] 字段 \`${key}\` 属于服务端级字段（scope: server），禁止出现在用户层配置中`);
    }
    if (!PROFILE_ALLOWED_KEY_SET.has(key)) {
      throw new Error(`[Profile] 未知字段 \`${key}\`：用户层仅允许在 field-registry 登记且 scope: profile 的字段`);
    }
  }
  if (config.subscriptions !== undefined) {
    if (!Array.isArray(config.subscriptions)) {
      throw new Error('[Profile] subscriptions 必须是数组');
    }
    config.subscriptions.forEach((sub, index) => {
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) {
        throw new Error(`[Profile] subscriptions[${index}] 必须是对象`);
      }
      if (sub.url !== undefined) {
        if (typeof sub.url !== 'string' || !sub.url.trim()) {
          throw new Error(`[Profile] subscriptions[${index}].url 必须是非空字符串`);
        }
        if (containsRedactedPlaceholder(sub.url)) {
          throw new Error(`[Profile] subscriptions[${index}].url 含打码占位符，禁止写入用户层配置`);
        }
        let parsed;
        try {
          parsed = new URL(sub.url.trim());
        } catch {
          throw new Error(`[Profile] subscriptions[${index}].url 不是合法的 http(s) URL`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`[Profile] subscriptions[${index}].url 仅允许 http(s):// 远程订阅地址`);
        }
      }
      if (sub.uri !== undefined) {
        if (typeof sub.uri !== 'string' || !sub.uri.trim()) {
          throw new Error(`[Profile] subscriptions[${index}].uri 必须是非空字符串`);
        }
        if (containsRedactedPlaceholder(sub.uri)) {
          throw new Error(`[Profile] subscriptions[${index}].uri 含打码占位符，禁止写入用户层配置`);
        }
        const matched = /^([a-z][a-z0-9+.-]*):/i.exec(sub.uri.trim());
        if (matched && !INLINE_URI_SCHEME_SET.has(matched[1].toLowerCase())) {
          throw new Error(`[Profile] subscriptions[${index}].uri 使用了不允许的协议「${matched[1]}」`);
        }
      }
    });
  }
  if (options.maxSubscriptions !== undefined && Array.isArray(config.subscriptions)) {
    if (config.subscriptions.length > options.maxSubscriptions) {
      throw new Error(
        `[Profile] subscriptions 数量 ${config.subscriptions.length} 超过配额上限 ${options.maxSubscriptions}`
      );
    }
  }
  return config;
}

/** 从完整配置中抽取用户层（scope: profile）字段 */
function extractProfileScopeConfig(fullConfig) {
  const source = (fullConfig && typeof fullConfig === 'object' && !Array.isArray(fullConfig)) ? fullConfig : {};
  const out = {};
  for (const key of PROFILE_SCOPE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      out[key] = source[key];
    }
  }
  return assertProfileConfigSafe(out);
}

/** 解析 profile 配置文件内容（调用方负责读取与 mtime 判断） */
function parseProfileConfigContent(rawContent, { maxSubscriptions } = {}) {
  const text = String(rawContent === undefined || rawContent === null ? '' : rawContent);
  let parsed;
  if (!text.trim()) {
    parsed = {};
  } else {
    try {
      parsed = yaml.parse(text);
    } catch (err) {
      throw new Error(`[Profile] 用户层配置解析失败：${err.message}`);
    }
  }
  if (parsed === null || parsed === undefined) parsed = {};
  return assertProfileConfigSafe(parsed, { maxSubscriptions });
}

/**
 * 基于 config.example.yaml 的用户层字段生成新 profile 模板
 * （占位 example.com 订阅地址会被移除，避免新用户首次请求直接拉取占位地址）。
 */
function createProfileTemplate() {
  let extracted = {};
  try {
    const examplePath = path.resolve(__dirname, '../../config.example.yaml');
    if (fs.existsSync(examplePath)) {
      const parsed = yaml.parse(fs.readFileSync(examplePath, 'utf8')) || {};
      extracted = extractProfileScopeConfig(parsed);
    }
  } catch (_) {
    extracted = {};
  }
  if (Array.isArray(extracted.subscriptions)) {
    extracted.subscriptions = extracted.subscriptions.filter(sub => !(
      sub && typeof sub.url === 'string' && /^https?:\/\/example\.com(?:[/:]|$)/i.test(sub.url.trim())
    ));
  }
  if (!Array.isArray(extracted.subscriptions)) extracted.subscriptions = [];
  return assertProfileConfigSafe(extracted);
}

/** 写入用户层配置（原子写 + YAML 头注释） */
function writeProfileConfigFile(filePath, config) {
  const safe = assertProfileConfigSafe(config);
  const header = '# Mihomo-Toolkit 用户层配置（仅允许 scope: profile 字段）\n';
  atomicWriteFile(filePath, `${header}${yaml.stringify(safe)}`, { mode: 0o600 });
}

// ─── 变更检测签名与审计日志 ─────────────────────────────────────────────────

/** 审计日志文件名 / 默认大小上限（1 MiB） / 轮转保留份数 */
const AUDIT_LOG_FILENAME = 'audit.jsonl';
const AUDIT_LOG_MAX_BYTES = 1024 * 1024;
const AUDIT_LOG_KEEP_ROTATIONS = 3;

/**
 * 配置/文件变更签名：mtimeMs + size + ino。
 * 原子 rename 会换 inode，即便同一毫秒、同长度连续保存也能被检测到。
 * @param {fs.Stats} stat
 * @returns {string}
 */
function getFileSignature(stat) {
  const ino = stat && typeof stat.ino === 'number' && Number.isFinite(stat.ino) ? stat.ino : 0;
  const mtime = stat && typeof stat.mtimeMs === 'number' ? stat.mtimeMs : 0;
  const size = stat && typeof stat.size === 'number' ? stat.size : 0;
  return `${mtime}:${size}:${ino}`;
}

function getAuditLogPath(profilesDir) {
  return path.join(path.resolve(profilesDir), AUDIT_LOG_FILENAME);
}

/** 审计日志轮转：audit.jsonl -> .1 -> .2 ...，保留 keep 份 */
function rotateAuditLog(logPath, keep) {
  if (keep <= 0) {
    try { fs.unlinkSync(logPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return;
  }
  for (let i = keep; i >= 1; i--) {
    const dest = `${logPath}.${i}`;
    if (i === keep) {
      try { fs.unlinkSync(dest); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
    try {
      fs.renameSync(src, dest);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

/**
 * 追加一条审计记录（JSONL，权限 600，带大小上限与轮转）。
 * 调用方只传入动作/字段名/结果/脱敏地址等元数据，**严禁写入字段取值或 token 明文**。
 * @param {string} profilesDir
 * @param {object} record
 * @param {{ maxBytes?: number, keepRotations?: number }} [options]
 */
function appendAuditLog(profilesDir, record, options = {}) {
  const dir = path.resolve(profilesDir);
  fs.mkdirSync(dir, { recursive: true });
  const logPath = getAuditLogPath(dir);
  try {
    const lst = fs.lstatSync(logPath);
    if (lst.isSymbolicLink()) {
      throw new Error(`[Profile] 拒绝写入符号链接审计文件：${logPath}`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : AUDIT_LOG_MAX_BYTES;
  const keepRotations = Number.isInteger(options.keepRotations) && options.keepRotations >= 0
    ? options.keepRotations
    : AUDIT_LOG_KEEP_ROTATIONS;
  const payload = {
    ts: new Date().toISOString(),
    ...(record && typeof record === 'object' ? record : {})
  };
  const line = `${JSON.stringify(payload)}\n`;
  let currentSize = 0;
  try {
    currentSize = fs.statSync(logPath).size;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (currentSize > 0 && currentSize + Buffer.byteLength(line, 'utf8') > maxBytes) {
    rotateAuditLog(logPath, keepRotations);
  }
  const fd = fs.openSync(logPath, 'a', 0o600);
  try {
    fs.writeSync(fd, line, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(logPath, 0o600); } catch (_) {}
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
  PROFILE_ROUTING_PRESET_ORDER,
  AUDIT_LOG_FILENAME,
  AUDIT_LOG_MAX_BYTES,
  AUDIT_LOG_KEEP_ROTATIONS,
  generateToken,
  hashToken,
  isValidProfileId,
  resolveProfilesDir,
  getRegistryPath,
  getProfilesRoot,
  getProfileConfigPath,
  resolveProfileConfigPath,
  normalizeProfileLimits,
  atomicWriteFile,
  parseRegistryDocument,
  loadRegistry,
  serializeRegistry,
  saveRegistry,
  assertProfileConfigSafe,
  extractProfileScopeConfig,
  parseProfileConfigContent,
  createProfileTemplate,
  writeProfileConfigFile,
  profileError,
  ProfileEditError,
  toProfileErrorPayload,
  toProfileEditError,
  containsRedactedPlaceholder,
  applyProfilePatch,
  getRoutingPresetSwitches,
  patchProfileConfigDocument,
  getFileSignature,
  getAuditLogPath,
  appendAuditLog
};
