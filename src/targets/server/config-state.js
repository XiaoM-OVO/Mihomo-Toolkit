/**
 * -----------------------------------------------------------------------------
 * Target: 服务端配置装载与热重载
 * -----------------------------------------------------------------------------
 * 职责：根配置 / profile 用户层配置解析、日志器创建、单飞防抖热重载与失败保底。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('yaml');
const { absolutizeMountPaths } = require('../../config/mounts');
const { expandIncludes } = require('../../config/include');
const { createLogger } = require('../../core/logger');
const { parseProfileConfigContent, getFileSignature } = require('../../config/profiles');
const { effectiveProfileMaxSubscriptions } = require('./profile-runtime');

/** 解析并展开配置内容（legacy / 根配置：允许 mounts + include） */
function parseConfigContent(content, configPath) {
  const parsed = (configPath.endsWith('.yaml') || configPath.endsWith('.yml'))
    ? (yaml.parse(content) || {})
    : JSON.parse(content);
  const absolutized = absolutizeMountPaths(parsed, path.dirname(configPath));
  return expandIncludes(absolutized, path.dirname(configPath));
}

/**
 * 读取本地配置文件。
 *
 * 两点与旧行为不同：
 *   1. 外挂配置路径（servicesConfigFile 等）以**配置文件所在目录**为基准转绝对路径，
 *      否则服务从别的工作目录启动时相对路径会静默失效；
 *   2. 解析失败**抛出**，由调用方决定是致命（启动）还是保住上一份有效配置（热重载），
 *      不再用 `catch (e) {}` 把错误吞掉。
 */
function readLocalConfig(configPath) {
  if (!fs.existsSync(configPath)) return {};
  const content = fs.readFileSync(configPath, 'utf-8');
  return parseConfigContent(content, configPath);
}

/**
 * 装载启动期配置快照；启动阶段配置即损坏时 fail-closed，直接拒绝带病启动（抛出）。
 *
 * @returns {{ localConfig: object, lastConfigMtime: number }}
 */
function loadInitialConfigState(options, configPath) {
  if (!fs.existsSync(configPath)) return { localConfig: {}, lastConfigMtime: 0 };
  try {
    const stat = fs.statSync(configPath);
    const localConfig = readLocalConfig(configPath);
    return { localConfig, lastConfigMtime: stat.mtimeMs };
  } catch (e) {
    const message = `❌ 配置文件无法解析：${configPath}：${e.message}`;
    if (options.logger && typeof options.logger.error === 'function') {
      options.logger.error(message);
    } else {
      console.error(message);
    }
    throw e;
  }
}

/**
 * 创建服务日志器：注入的 options.logger（须支持 child）优先，否则按
 * 测试环境静音约定与 debug / silent / logLevel 开关、环境变量推导日志级别。
 */
function createServerLogger(options, localConfig) {
  const isTest = (
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    (Array.isArray(process.execArgv) && process.execArgv.some(arg => typeof arg === 'string' && arg.startsWith('--test')))
  );
  const envLogLevel = process.env.LOG_LEVEL || (process.env.DEBUG ? 'debug' : '');
  const defaultLogLevel = (isTest && !envLogLevel) ? 'silent' : 'info';

  return (options.logger && typeof options.logger.child === 'function')
    ? options.logger
    : createLogger({
        tag: 'Server',
        level: options.debug
          ? 'debug'
          : (options.silent
              ? 'silent'
              : (options.logLevel || localConfig.logLevel || envLogLevel || defaultLogLevel))
      });
}

/**
 * 安全获取或热重载配置文件（读写 ctx.configState：localConfig / lastConfigMtime / reloadFlight）。
 * 包含：
 * 1. 单飞并发控制 (Single-flight)：并发请求共享重载 Promise，避免重复读盘与解析；
 * 2. 防抖与写盘中间态容错：对 0 字节、未写完的内容进行微小延迟重试 (最多 2 次，每次 60ms)；
 * 3. 稳健降级：重试耗尽后若依然无法解析，保留上一份正常配置并记录错误日志。
 *
 * @returns {Promise<object>} 当前生效的配置对象（即 ctx.configState.localConfig）
 */
async function getOrReloadConfig(ctx, runtime = null) {
  if (runtime && runtime.profileMode) {
    return getOrReloadProfileConfig(ctx, runtime);
  }
  const { configPath, configState, serverLogger } = ctx;
  if (!fs.existsSync(configPath)) {
    return configState.localConfig;
  }

  let stat;
  try {
    stat = await fs.promises.stat(configPath);
  } catch {
    return configState.localConfig;
  }

  if (stat.mtimeMs === configState.lastConfigMtime) {
    return configState.localConfig;
  }

  if (configState.reloadFlight) {
    return configState.reloadFlight;
  }

  configState.reloadFlight = (async () => {
    const MAX_RETRIES = 2;
    const RETRY_DELAY_MS = 60;
    let lastErr = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const statNow = await fs.promises.stat(configPath);
        // 0 字节防抖：若原配置非空但当前文件大小为 0，大概率是编辑器清空重写阶段
        if (statNow.size === 0 && configState.localConfig && Object.keys(configState.localConfig).length > 0) {
          throw new Error('配置文件大小为 0 字节 (疑似编辑器正在写入中)');
        }

        const raw = await fs.promises.readFile(configPath, 'utf-8');
        if (!raw.trim() && configState.localConfig && Object.keys(configState.localConfig).length > 0) {
          throw new Error('配置文件内容为空 (疑似未写完)');
        }

        const parsed = parseConfigContent(raw, configPath);

        // 结构完整性防御：如果原配置包含 subscriptions，但解析结果完全无 subscriptions 且文件极短
        if (Array.isArray(configState.localConfig.subscriptions) && configState.localConfig.subscriptions.length > 0 &&
            (!parsed.subscriptions || (Array.isArray(parsed.subscriptions) && parsed.subscriptions.length === 0 && statNow.size < 60))) {
          if (attempt < MAX_RETRIES) {
            throw new Error('配置文件 subscriptions 结构疑似未写完');
          }
        }

        configState.localConfig = parsed;
        configState.lastConfigMtime = statNow.mtimeMs;
        serverLogger.info('🔄 配置文件变动，已平滑重载');
        return configState.localConfig;
      } catch (err) {
        lastErr = err;
        if (attempt < MAX_RETRIES) {
          await new Promise(r => { setTimeout(r, RETRY_DELAY_MS); });
        }
      }
    }

    // 重试耗尽后仍无法正常解析：更新 mtime 避免后续每个请求都反复进入重试延时
    try {
      const fallbackStat = await fs.promises.stat(configPath);
      configState.lastConfigMtime = fallbackStat.mtimeMs;
    } catch (_) {}

    serverLogger.error(`❌ 配置文件热重载失败（保留上一份有效配置）：${lastErr?.message || lastErr}`);
    return configState.localConfig;
  })().finally(() => {
    configState.reloadFlight = null;
  });

  return configState.reloadFlight;
}

/**
 * profile 用户层配置热重载（不展开 include / 不解析挂载，仅做 scope 白名单校验）。
 * 与根配置相同的单飞 / 0 字节防抖 / 失败保底语义；错误日志带 profile id。
 */
async function getOrReloadProfileConfig(ctx, runtime) {
  const { configPath } = runtime;
  const configState = runtime.configState;
  if (!fs.existsSync(configPath)) {
    return configState.localConfig;
  }
  let stat;
  try {
    stat = await fs.promises.stat(configPath);
  } catch {
    return configState.localConfig;
  }
  const currentSignature = getFileSignature(stat);
  if (
    configState.lastConfigSignature !== undefined && configState.lastConfigSignature !== null
      ? currentSignature === configState.lastConfigSignature
      : stat.mtimeMs === configState.lastConfigMtime
  ) {
    return configState.localConfig;
  }
  if (configState.reloadFlight) {
    return configState.reloadFlight;
  }

  configState.reloadFlight = (async () => {
    const MAX_RETRIES = 2;
    const RETRY_DELAY_MS = 60;
    let lastErr = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const statNow = await fs.promises.stat(configPath);
        if (statNow.size === 0 && configState.localConfig && Object.keys(configState.localConfig).length > 0) {
          throw new Error('配置文件大小为 0 字节 (疑似编辑器正在写入中)');
        }
        const raw = await fs.promises.readFile(configPath, 'utf-8');
        if (!raw.trim() && configState.localConfig && Object.keys(configState.localConfig).length > 0) {
          throw new Error('配置文件内容为空 (疑似未写完)');
        }
        const parsed = parseProfileConfigContent(raw, {
          maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
        });
        configState.localConfig = parsed;
        configState.lastConfigMtime = statNow.mtimeMs;
        configState.lastConfigSignature = getFileSignature(statNow);
        configState.loadError = null;
        ctx.serverLogger.info(`🔄 profile「${runtime.id}」配置变动，已平滑重载`);
        return configState.localConfig;
      } catch (err) {
        lastErr = err;
        if (attempt < MAX_RETRIES) {
          await new Promise(r => { setTimeout(r, RETRY_DELAY_MS); });
        }
      }
    }
    try {
      const fallbackStat = await fs.promises.stat(configPath);
      configState.lastConfigMtime = fallbackStat.mtimeMs;
      configState.lastConfigSignature = getFileSignature(fallbackStat);
    } catch (_) {}
    ctx.serverLogger.error(`❌ profile「${runtime.id}」配置热重载失败（保留上一份有效配置）：${lastErr?.message || lastErr}`);
    return configState.localConfig;
  })().finally(() => {
    configState.reloadFlight = null;
  });
  return configState.reloadFlight;
}

module.exports = {
  parseConfigContent,
  readLocalConfig,
  loadInitialConfigState,
  createServerLogger,
  getOrReloadConfig,
  getOrReloadProfileConfig
};
