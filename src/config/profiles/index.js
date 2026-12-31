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
 * 公共 API 统一从此入口导出，内部按契约 / patch / registry / 审计拆分为子模块。
 * -----------------------------------------------------------------------------
 */

'use strict';

const {
  PROFILE_ID_PATTERN,
  TOKEN_PREFIX,
  TOKEN_HASH_PREFIX,
  TOKEN_HASH_PATTERN,
  DEFAULT_PROFILE_LIMITS,
  PROFILE_CACHE_MAX_ENTRIES,
  PROFILE_REDACT_PLACEHOLDER,
  PROFILE_FORM_FIELDS,
  profileError,
  ProfileEditError,
  toProfileErrorPayload,
  toProfileEditError,
  containsRedactedPlaceholder
} = require('./contract');
const {
  applyProfilePatch,
  patchProfileConfigDocument,
  parseRoutingYamlSnippet,
  extractRoutingYamlText
} = require('./patch');
const {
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
} = require('./registry');
const {
  AUDIT_LOG_FILENAME,
  AUDIT_LOG_MAX_BYTES,
  AUDIT_LOG_KEEP_ROTATIONS,
  getAuditLogPath,
  appendAuditLog
} = require('./audit');

module.exports = {
  PROFILE_ID_PATTERN,
  TOKEN_PREFIX,
  TOKEN_HASH_PREFIX,
  TOKEN_HASH_PATTERN,
  DEFAULT_PROFILE_LIMITS,
  PROFILE_CACHE_MAX_ENTRIES,
  PROFILE_REDACT_PLACEHOLDER,
  PROFILE_FORM_FIELDS,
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
  patchProfileConfigDocument,
  parseRoutingYamlSnippet,
  extractRoutingYamlText,
  getFileSignature,
  getAuditLogPath,
  appendAuditLog
};
