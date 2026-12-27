/**
 * -----------------------------------------------------------------------------
 * Mihomo-Toolkit: 单一配置 schema 校验层 (Pipeline Level)
 * -----------------------------------------------------------------------------
 * 职责：
 * 1. 把散落在三处的 groups / routing 校验收敛到**单一逻辑入口**，
 *    全部在「装载后 / 装配前」执行（fail-closed，尽早失败）；
 * 2. 拓扑引擎（装配期）只消费已通过校验的对象，不再重复做类型和存在性判断；
 * 3. 延续分层契约：config 层不依赖 strategy，因此校验入口挂在 pipeline 层。
 *
 * 已收敛的校验：
 * - groups：字段白名单、类型、配方、宏合法性 → `strategy/matcher.validateGroups`；
 * - routing：结构校验、预设/服务/目标存在性、方向与 disabled 取值 → `strategy/routing.validateRouting`；
 * - 装配期不再重复调用 `validateGroups`（`topology.js` 已移除）；
 * - `topology-engine.js` 的「未知宏 / 非法类型 / 构建异常」warn + skip 已改为 fail-closed。
 */

'use strict';

const { validateGroups } = require('../strategy/matcher');
const { validateRouting } = require('../strategy/routing');
const { resolveConfig } = require('../config');
const { createServiceRegistries } = require('../strategy/registries');
const { isAllowedUrl } = require('../io/ssrf');
const {
  assertProfileConfigSafe,
  ProfileEditError,
  profileError,
  toProfileEditError
} = require('../config/profiles');

/**
 * 全量校验合并后的配置 schema（groups + routing）
 *
 * 调用时机：`resolveConfig` 之后、清洗节点与装配之前。所有非法配置在此尽早失败，
 * 用户看到的阶段与消息风格统一（`groups[i]` / `routing[i]` 字段路径）。
 *
 * @param {object} userConfig 合并后的完整配置（resolveConfig 输出）
 * @param {object} registries ServiceCatalog#toRegistries() 输出
 * @param {object} [options={}] 展开选项（disabledRefs / direction）
 */
function validateConfigSchema(userConfig, registries, options = {}) {
  // 1. groups：ref / disabled 结构已在 config/groups.js 装载期结算，此处只校验配方与字段
  validateGroups(userConfig.groups);

  // 2. routing：非数组 / 空表 / 未知字段 / 目标不存在等全部 fail-closed
  const routing = userConfig.routing;
  if (!Array.isArray(routing)) {
    throw new TypeError('[Config] routing: 期望条目对象数组（数组顺序即匹配优先级）');
  }
  validateRouting(routing, userConfig, registries, options);
}

/**
 * 用户层静态校验（Phase 2 表单保存/预览共用，不触网、不做 DNS、不写盘）：
 * 1. `assertProfileConfigSafe`：scope 白名单 + server 字段硬拒绝 + 订阅配额/URL/内联协议；
 * 2. `resolveConfig({ profileMode: true })`：在归一化副本上执行配置归一化（禁用 include/挂载）；
 * 3. `validateConfigSchema`：groups / routing 结构与引用完整性；
 * 4. `isAllowedUrl` 同步字面量预检：订阅 URL 不得为回环/私网/非法协议（不解析 DNS）。
 *
 * 注意：返回的归一化配置只用于校验与展示摘要，**不得整份写回用户层文件**
 * （写回由 `applyProfilePatch` + YAML Document 局部更新负责，避免默认值/未纳管字段被改写）。
 *
 * @param {object} draft 合并后的用户层配置
 * @param {{ maxSubscriptions?: number }} [options]
 * @returns {object} 归一化后的副本
 * @throws {ProfileEditError} 带 `errors: [{ path, code, message }]`
 */
function validateProfileDraft(draft, options = {}) {
  let safe;
  try {
    safe = assertProfileConfigSafe(draft, {
      maxSubscriptions: options.maxSubscriptions
    });
  } catch (err) {
    throw toProfileEditError(err);
  }

  let resolved;
  try {
    resolved = resolveConfig(safe, { profileMode: true });
  } catch (err) {
    throw toProfileEditError(err);
  }

  try {
    const registries = createServiceRegistries(resolved);
    validateConfigSchema(resolved, registries, { disabledRefs: resolved.disabledGroupRefs });
  } catch (err) {
    throw refineGroupErrorPath(toProfileEditError(err), resolved.groups);
  }

  const urlErrors = [];
  if (Array.isArray(resolved.subscriptions)) {
    resolved.subscriptions.forEach((sub, index) => {
      if (!sub || typeof sub.url !== 'string') return;
      if (!isAllowedUrl(sub.url.trim())) {
        urlErrors.push(profileError(
          'unsafe-url',
          `subscriptions[${index}].url`,
          `subscriptions[${index}].url: 未通过 URL 安全预检（仅允许公网 http(s) 订阅地址）`
        ));
      }
    });
  }
  if (urlErrors.length > 0) throw new ProfileEditError(urlErrors);
  return resolved;
}

/**
 * 把 `[groups] 策略组「名」.field` / `-> field` 形式的策略组报错补齐为 `groups[i].field`，
 * 与 routing 的 `routing[i]` 路径口径一致，便于表单定位。
 * @param {ProfileEditError} editError
 * @param {Array<object>} groups resolveConfig 归一化后的 groups
 * @returns {ProfileEditError}
 */
function refineGroupErrorPath(editError, groups) {
  if (!editError || !Array.isArray(editError.errors) || !Array.isArray(groups)) return editError;
  for (const item of editError.errors) {
    const matched = /^\[groups\]\s*策略组\s*「(.+?)」\s*(?:->|\.)\s*([A-Za-z0-9_]+)/.exec(item.message);
    if (!matched) continue;
    const [, groupName, field] = matched;
    const index = groups.findIndex(group => group && (
      group.name === groupName
      || group.ref === groupName
      || group.id === groupName
    ));
    if (index >= 0) item.path = `groups[${index}].${field}`;
  }
  return editError;
}

module.exports = {
  validateConfigSchema,
  validateProfileDraft
};
