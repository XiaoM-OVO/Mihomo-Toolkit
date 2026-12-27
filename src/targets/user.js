/**
 * -----------------------------------------------------------------------------
 * Target: `user` 子命令 — 多租户账号登记与凭据管理
 * -----------------------------------------------------------------------------
 * 管理员通过 CLI 维护 `PROFILES_DIR/registry.yaml`（只存 token 哈希）：
 *   user list                      列出账号（不输出 token 明文/完整哈希）
 *   user add <id>                 新建 profile 并生成一次性 token
 *   user rotate <id>              轮换 token（旧 token 立即失效）
 *   user revoke <id>              吊销当前 token（保留账号，可再 rotate 恢复）
 *   user disable/enable <id>      停用 / 恢复账号
 *
 * Token 明文只在创建 / 轮换时打印一次，绝不写入磁盘或日志。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('yaml');
const {
  DEFAULT_PROFILE_LIMITS,
  generateToken,
  hashToken,
  isValidProfileId,
  resolveProfilesDir,
  loadRegistry,
  saveRegistry,
  getProfileConfigPath,
  getProfilesRoot,
  extractProfileScopeConfig,
  parseProfileConfigContent,
  createProfileTemplate,
  writeProfileConfigFile,
  appendAuditLog,
  PROFILE_ID_PATTERN
} = require('../config/profiles');
const { absolutizeMountPaths } = require('../config/mounts');
const { expandIncludes } = require('../config/include');

function writeUserAudit(profilesDir, action, profileId, extra = {}) {
  try {
    appendAuditLog(profilesDir, {
      action,
      profileId,
      result: 'ok',
      actor: 'cli',
      ...extra
    });
  } catch (err) {
    console.error(`⚠️ 审计日志写入失败（操作已生效）：${err.message}`);
  }
}

function parsePositiveLimit(raw, flagName) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${flagName} 必须是正整数`);
  }
  return num;
}

function loadLegacyConfigForExtraction(configPath) {
  const absPath = path.resolve(process.cwd(), configPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`--from-config 指定的文件不存在：${absPath}`);
  }
  const raw = fs.readFileSync(absPath, 'utf-8');
  let parsed;
  if (/\.(yaml|yml)$/i.test(absPath)) {
    parsed = yaml.parse(raw) || {};
  } else {
    parsed = JSON.parse(raw);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--from-config 文件顶层必须是对象');
  }
  const baseDir = path.dirname(absPath);
  const expanded = expandIncludes(absolutizeMountPaths(parsed, baseDir), baseDir);
  return extractProfileScopeConfig(expanded);
}

/**
 * 执行 `user` 子命令
 * @param {{ action: string, id?: string, options?: object }} request
 */
function runUserCommand({ action, id, options = {} } = {}) {
  try {
    const profilesDir = resolveProfilesDir({ profilesDir: options.profilesDir });

    if (action === 'list') {
      const registry = loadRegistry(profilesDir);
      if (!registry.exists) {
        console.log(`未配置账号登记表：${registry.registryPath}`);
        return;
      }
      if (options.json === true) {
        console.log(JSON.stringify({
          profilesDir,
          registryPath: registry.registryPath,
          count: registry.entries.length,
          profiles: registry.entries.map(entry => ({
            id: entry.id,
            name: entry.name,
            role: entry.role,
            disabled: entry.disabled,
            hasToken: Boolean(entry.tokenHash),
            tokenHashPrefix: entry.tokenHash ? entry.tokenHash.slice(0, 16) : '',
            config: entry.relativePath,
            limits: entry.limits
          }))
        }, null, 2));
        return;
      }
      console.log(`账号登记表：${registry.registryPath}（${registry.entries.length} 个 profile）`);
      for (const entry of registry.entries) {
        const state = entry.disabled ? 'disabled' : 'enabled';
        const tokenState = entry.tokenHash ? `token=${entry.tokenHash.slice(0, 16)}…` : 'token=(已吊销)';
        console.log(
          `- ${entry.id} [${entry.role}] ${entry.name} · ${state} · ${tokenState} · ` +
          `limits=${entry.limits.maxConcurrentBuilds}/${entry.limits.maxSubscriptions} · config=${entry.relativePath}`
        );
      }
      return;
    }

    if (!id) throw new Error('缺少 profile id');
    if (!isValidProfileId(id)) {
      throw new Error(`非法 profile id「${id}」：只允许 ${PROFILE_ID_PATTERN}`);
    }
    const registry = loadRegistry(profilesDir);
    const entries = registry.exists ? registry.entries : [];
    const index = entries.findIndex(entry => entry.id === id);

    if (action === 'add') {
      if (index !== -1) throw new Error(`profile「${id}」已存在`);
      const role = options.role === undefined ? 'user' : String(options.role);
      if (role !== 'admin' && role !== 'user') throw new Error('--role 必须是 admin 或 user');
      const name = typeof options.name === 'string' && options.name.trim() ? options.name.trim() : id;
      const maxConcurrentBuilds = parsePositiveLimit(options.maxConcurrent, '--max-concurrent');
      const maxSubscriptions = parsePositiveLimit(options.maxSubscriptions, '--max-subscriptions');
      const limits = {
        maxConcurrentBuilds: maxConcurrentBuilds === undefined ? DEFAULT_PROFILE_LIMITS.maxConcurrentBuilds : maxConcurrentBuilds,
        maxSubscriptions: maxSubscriptions === undefined ? DEFAULT_PROFILE_LIMITS.maxSubscriptions : maxSubscriptions
      };

      const targetPath = getProfileConfigPath(profilesDir, id);
      fs.mkdirSync(getProfilesRoot(profilesDir), { recursive: true });
      if (options.fromConfig) {
        const extracted = loadLegacyConfigForExtraction(options.fromConfig);
        writeProfileConfigFile(targetPath, extracted);
      } else if (fs.existsSync(targetPath)) {
        // 复用已存在的用户层配置文件，但仍先做一次 fail-closed 校验
        const existingRaw = fs.readFileSync(targetPath, 'utf-8');
        parseProfileConfigContent(existingRaw, { maxSubscriptions: limits.maxSubscriptions });
      } else {
        writeProfileConfigFile(targetPath, createProfileTemplate());
      }

      const token = generateToken();
      const entry = {
        id,
        name,
        role,
        tokenHash: hashToken(token),
        config: `./profiles/${id}.yaml`,
        disabled: false,
        limits
      };
      saveRegistry(profilesDir, [...entries, entry]);
      writeUserAudit(profilesDir, 'user_add', id, { role });
      console.log(`✅ 已创建 profile「${id}」(${role})`);
      console.log(`配置文件：${targetPath}`);
      console.log('Token（仅本次显示，请立即保存，服务端只保存哈希）：');
      console.log(token);
      return;
    }

    if (index === -1) throw new Error(`profile「${id}」不存在`);
    const entry = { ...entries[index] };

    if (action === 'rotate') {
      const token = generateToken();
      entry.tokenHash = hashToken(token);
      entries[index] = entry;
      saveRegistry(profilesDir, entries);
      writeUserAudit(profilesDir, 'user_token_rotate', id);
      console.log(`✅ 已轮换 profile「${id}」的 Token（旧 Token 立即失效）`);
      console.log('新 Token（仅本次显示，请立即保存）：');
      console.log(token);
      return;
    }
    if (action === 'revoke') {
      entry.tokenHash = '';
      entries[index] = entry;
      saveRegistry(profilesDir, entries);
      writeUserAudit(profilesDir, 'user_token_revoke', id);
      console.log(`✅ 已吊销 profile「${id}」的 Token（账号保留，可稍后 rotate 重新签发）`);
      return;
    }
    if (action === 'disable') {
      entry.disabled = true;
      entries[index] = entry;
      saveRegistry(profilesDir, entries);
      writeUserAudit(profilesDir, 'user_disable', id);
      console.log(`✅ 已停用 profile「${id}」`);
      return;
    }
    if (action === 'enable') {
      entry.disabled = false;
      entries[index] = entry;
      saveRegistry(profilesDir, entries);
      writeUserAudit(profilesDir, 'user_enable', id);
      console.log(`✅ 已启用 profile「${id}」`);
      return;
    }
    throw new Error(`未知 user 子命令：${action}`);
  } catch (err) {
    console.error(`❌ user 命令失败：${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { runUserCommand };
