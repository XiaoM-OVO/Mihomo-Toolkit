/**
 * Config Layer: profile 字段级 patch 与 YAML Document 局部写回
 */

'use strict';

const yaml = require('yaml');
const {
  PROFILE_FORM_FIELDS,
  PROFILE_ALLOWED_KEY_SET,
  SERVER_SCOPE_KEY_SET,
  ProfileEditError,
  profileError,
  toProfileEditError,
  containsRedactedPlaceholder,
  isPlainObject,
  cloneValue
} = require('./contract');
const { assertProfileConfigSafe } = require('./registry');

/** 统一 YAML 节点序列化选项（不自动折行，保持用户书写的条目可读） */
function stringifyYamlNode(node) {
  return yaml.stringify(node, { lineWidth: 0 }).replace(/\n$/, '');
}

/**
 * 解析 `/manage` 提交的 `routing` YAML 数组文本。
 * 只接受 YAML 序列（每项以 `-` 开头），不在这里做 DSL 语义校验；
 * 语义校验统一交给 `validateProfileDraft`。保留文档节点以便写回时保留条目内注释。
 * @param {string} rawText
 * @returns {{ doc: object, node: object, values: Array<object> }}
 */
function parseRoutingYamlSnippet(rawText) {
  if (typeof rawText !== 'string') {
    throw new ProfileEditError([profileError('invalid-type', 'routing', 'routing 必须是 YAML 数组文本')]);
  }
  let doc;
  try {
    doc = yaml.parseDocument(rawText);
  } catch (err) {
    throw new ProfileEditError([profileError('invalid-yaml', 'routing', `routing YAML 解析失败：${err.message}`)]);
  }
  if (Array.isArray(doc.errors) && doc.errors.length > 0) {
    throw new ProfileEditError([profileError('invalid-yaml', 'routing', `routing YAML 解析失败：${doc.errors[0].message}`)]);
  }
  if (!yaml.isSeq(doc.contents)) {
    throw new ProfileEditError([profileError('invalid-type', 'routing', 'routing 必须是 YAML 数组（每项以 - 开头，不要写顶层 routing:）')]);
  }
  let values;
  try {
    values = doc.toJS();
  } catch (err) {
    throw new ProfileEditError([profileError('invalid-yaml', 'routing', `routing YAML 解析失败：${err.message}`)]);
  }
  if (!Array.isArray(values)) {
    throw new ProfileEditError([profileError('invalid-type', 'routing', 'routing 必须是 YAML 数组（每项以 - 开头）')]);
  }
  return { doc, node: doc.contents, values };
}

/**
 * 从 profile 原文中提取 `routing` 键对应的 YAML 片段（保留条目内注释）；
 * 键不存在或值为 null 时返回 null（表示使用默认分流表）。
 * @param {string} rawText
 * @returns {string|null}
 */
function extractRoutingYamlText(rawText) {
  const text = rawText === undefined || rawText === null ? '' : String(rawText);
  if (!text.trim()) return null;
  let doc;
  try {
    doc = yaml.parseDocument(text);
  } catch {
    return null;
  }
  if (Array.isArray(doc.errors) && doc.errors.length > 0) return null;
  let node;
  try {
    node = doc.get('routing', true);
  } catch {
    return null;
  }
  if (node === undefined) return null;
  if (node === null || (yaml.isScalar(node) && node.value === null)) return null;
  try {
    return stringifyYamlNode(node);
  } catch {
    return null;
  }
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

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const meta = Object.prototype.hasOwnProperty.call(PROFILE_FORM_FIELDS, key)
      ? PROFILE_FORM_FIELDS[key]
      : null;
    if (!meta) {
      if (SERVER_SCOPE_KEY_SET.has(key)) {
        errors.push(profileError('server-field', key, `字段 ${key} 属于服务端级字段（scope: server），禁止通过表单写入`));
      } else if (PROFILE_ALLOWED_KEY_SET.has(key)) {
        errors.push(profileError('unmanaged-field', key, `字段 ${key} 未纳入自助表单，禁止通过 patch 写入`));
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

    if (meta.kind === 'routing-yaml') {
      try {
        const parsed = parseRoutingYamlSnippet(value);
        next[meta.bound] = parsed.values;
      } catch (err) {
        if (err instanceof ProfileEditError) errors.push(...err.errors);
        else errors.push(profileError('invalid-yaml', key, `routing YAML 解析失败：${err.message}`));
      }
      continue;
    }

    if (!validateFormValue(meta, key, value, errors)) continue;
    next[meta.bound] = cloneValue(value);
  }

  if (errors.length > 0) throw new ProfileEditError(errors);
  return next;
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
  const routingNodes = new Map();
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === undefined) continue;
    const meta = PROFILE_FORM_FIELDS[key];
    if (!meta) continue;
    affectedBounds.add(meta.bound);
    if (meta.kind === 'routing-yaml' && value !== null) {
      try {
        routingNodes.set(meta.bound, parseRoutingYamlSnippet(value).node.clone());
      } catch {
        // applyProfilePatch 已对非法片段抛出统一错误；此处不会命中。
      }
    }
  }

  // 语义无变化（如空 patch、写入值与当前一致）时不重写原文，避免无谓改格式。
  // routing 额外比较 YAML 片段原文，确保只改条目内注释/顺序也能落盘。
  let semanticChanged = false;
  for (const bound of affectedBounds) {
    if (bound === 'routing' && Object.prototype.hasOwnProperty.call(patch || {}, 'routing')) {
      const currentSnippet = extractRoutingYamlText(text);
      const userNode = routingNodes.get('routing');
      const nextSnippet = userNode ? stringifyYamlNode(userNode) : null;
      if (currentSnippet !== nextSnippet) {
        semanticChanged = true;
        break;
      }
      continue;
    }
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
    if (routingNodes.has(bound)) {
      doc.set(bound, routingNodes.get(bound));
    } else if (Object.prototype.hasOwnProperty.call(next, bound)) {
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

module.exports = {
  parseRoutingYamlSnippet,
  extractRoutingYamlText,
  applyProfilePatch,
  patchProfileConfigDocument
};
