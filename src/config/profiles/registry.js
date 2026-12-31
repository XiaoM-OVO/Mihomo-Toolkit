/**
 * Config Layer: 多租户账号登记、profile 路径约束与用户层配置校验
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('yaml');
const { PROFILE_SCOPE_FIELDS } = require('../../data');
const {
  PROFILE_ID_PATTERN,
  TOKEN_PREFIX,
  TOKEN_HASH_PREFIX,
  TOKEN_HASH_PATTERN,
  DEFAULT_PROFILE_LIMITS,
  PROFILE_ALLOWED_KEY_SET,
  SERVER_SCOPE_KEY_SET,
  INLINE_URI_SCHEME_SET,
  containsRedactedPlaceholder
} = require('./contract');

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
    const examplePath = path.resolve(__dirname, '../../../config.example.yaml');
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

module.exports = {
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
  getFileSignature
};
