/**
 * -----------------------------------------------------------------------------
 * Target: 订阅转换端点主流程
 * -----------------------------------------------------------------------------
 * 职责：/sub 与 / 的请求阶段编排：日志配对、熔断、鉴权、配置热重载、
 * 构建输入解析、变体 / Host / 刷新 / 输出模式决策、构建与交付。
 */

'use strict';

const { normalizeProxyRules, maskIpForLog } = require('../../infra/ip');
const { resolveClientIp } = require('./http-utils');
const {
  describeRequestUrl,
  rejectIfOverloaded,
  rejectIfProfileOverloaded,
  rejectUnauthorizedRequest,
  rejectUnauthorizedRegistryRequest,
  findRestrictedProfileParam,
  rejectProfileRestrictedParams
} = require('./request-guards');
const {
  resolveRequestUserConfig,
  resolveOsVariantPatch,
  resolveRequestHostPolicy,
  resolveForceRefresh,
  resolveOutputMode
} = require('./request-inputs');
const { runProfileBuild, composeDeliveryResponse } = require('./build-delivery');
const {
  effectiveProfileMaxSubscriptions,
  reloadRegistryIfChanged
} = require('./profile-runtime');
const { getOrReloadConfig, getOrReloadProfileConfig } = require('./config-state');

/**
 * 订阅转换端点（/sub 与 /）主处理流程。
 * 阶段划分：访问日志配对注册 → 关停/并发过载熔断 → 鉴权 → 构建输入解析 →
 * 客户端变体 → Host 白名单 → 刷新冷却 → Profile 构建与交付组装。
 */
async function handleSubscriptionRequest(ctx, req, res, reqUrl) {
  const reqStartedAt = Date.now();
  // 请求访问日志序号：用于把「收到 / 完成」成对关联，避免并发请求日志交错后无法匹配
  const reqNo = ++ctx.runtime.requestSeq;
  const reqId = `#${String(reqNo % 10000).padStart(4, '0')}`;
  // writeHead 之后 res.getHeader 不可用，缓存状态需在响应前显式记录供结束行输出
  let responseCacheStatus = '';
  // 访问日志成对输出：请求行（鉴权通过后） + 结束行（状态码 · 耗时 · 缓存命中）
  res.on('finish', () => {
    const elapsedMs = Date.now() - reqStartedAt;
    const detail = `${res.statusCode} · ${elapsedMs}ms${responseCacheStatus ? ` · X-Cache=${responseCacheStatus}` : ''}`;
    if (res.statusCode >= 400) {
      // 失败原因已由对应分支单独记录，结束行仅作配对，避免重复刷屏
      ctx.serverLogger.debug(`📤 请求结束 ${reqId}：${detail}`);
    } else {
      ctx.serverLogger.info(`📤 请求完成 ${reqId}：${detail}`);
    }
  });

  if (ctx.runtime.isShuttingDown) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Connection': 'close' });
    res.end('Service Unavailable: server is shutting down.');
    return;
  }

  if (rejectIfOverloaded(ctx, req, res, reqId)) return;
  ctx.runtime.activeBuilds++;
  let countedProfileRuntime = null;
  try {
    // 热重载：registry 优先于鉴权（账号增删改即时生效），根配置持续维护服务端级策略
    reloadRegistryIfChanged(ctx);
    ctx.configState.localConfig = await getOrReloadConfig(ctx);

    const clientIp = resolveClientIp(req, normalizeProxyRules(ctx.configState.localConfig.trustedProxies));
    // 例行 INFO 日志只落盘脱敏地址；安全事件（WARN/ERROR）与 debug 仍用完整地址
    const clientIpForLog = maskIpForLog(clientIp);
    const userAgent = (req.headers && req.headers['user-agent']) || 'unknown';
    const safeUrl = describeRequestUrl(reqUrl);

    let activeRuntime = ctx.legacyProfile;
    let authenticated = false;
    if (ctx.registry.enabled) {
      // 多租户：始终要求凭据；哈希索引命中启用的 profile，旧 authToken 映射隐藏管理员
      activeRuntime = rejectUnauthorizedRegistryRequest(ctx, req, reqUrl, res, reqId, safeUrl, clientIp);
      if (!activeRuntime) return;
      authenticated = true;
    } else {
      const authToken = process.env.AUTH_TOKEN || ctx.configState.localConfig.authToken;
      if (authToken && rejectUnauthorizedRequest(ctx, req, reqUrl, res, reqId, safeUrl, clientIp, authToken)) return;
      authenticated = !!authToken;
    }

    // 每 profile 并发上限（隐藏管理员仅受全局上限约束，不重复设卡）
    if (activeRuntime.profileMode) {
      if (rejectIfProfileOverloaded(ctx, activeRuntime, req, res, reqId)) return;
      activeRuntime.activeBuilds++;
      countedProfileRuntime = activeRuntime;
    }

    // 鉴权通过后才输出请求行：未授权请求只保留一条拒绝日志，避免被扫描器刷屏
    ctx.serverLogger.info(`🌐 收到订阅请求 ${reqId}：${req.method} ${safeUrl}（来自 ${clientIpForLog}）`);
    if (ctx.configState.localConfig.logLevel === 'debug' || reqUrl.searchParams.has('debug')) {
      ctx.serverLogger.debug(`🔍 客户端信息 ${reqId}：${clientIp} · User-Agent: ${userAgent}`);
    }

    // 非 admin profile 的参数收窄：仅允许 ?os=（UA 变体），参数化入口一律 403
    if (ctx.registry.enabled && activeRuntime.role !== 'admin') {
      const restrictedParam = findRestrictedProfileParam(reqUrl);
      if (restrictedParam) {
        rejectProfileRestrictedParams(res, restrictedParam);
        return;
      }
    }

    // profile 用户层配置热重载 + fail-closed 拒绝坏配置 / 超配额
    if (activeRuntime.profileMode) {
      await getOrReloadProfileConfig(ctx, activeRuntime);
      if (activeRuntime.configState.loadError) {
        ctx.serverLogger.warn(`⚠️ profile「${activeRuntime.id}」配置无效，已拒绝请求 ${reqId}`);
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' });
        res.end('Service Unavailable: profile configuration is invalid. See server logs for details.');
        return;
      }
      const profileConfig = activeRuntime.configState.localConfig || {};
      if (Array.isArray(profileConfig.subscriptions) &&
          profileConfig.subscriptions.length > effectiveProfileMaxSubscriptions(ctx, activeRuntime)) {
        ctx.serverLogger.warn(`⚠️ profile「${activeRuntime.id}」订阅数超过生效配额，已拒绝请求 ${reqId}`);
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' });
        res.end('Service Unavailable: profile configuration is invalid. See server logs for details.');
        return;
      }
    }

    // 参数化请求属于「外部可控输入」入口：非回环监听且未鉴权时一律 fail-closed
    const enableUrlParams = ctx.configState.localConfig.enableUrlParams !== false;
    const paramsAllowed = enableUrlParams && (ctx.boundLoopback || authenticated);

    const configUrl = reqUrl.searchParams.get('config');
    const subUrls = reqUrl.searchParams.getAll('url');
    const configResolution = await resolveRequestUserConfig(ctx, res, configUrl, subUrls, {
      enableUrlParams,
      paramsAllowed,
      runtime: activeRuntime
    });
    if (configResolution.handled) return;
    let userConfig = configResolution.userConfig;

    const osResolution = resolveOsVariantPatch(ctx, res, reqUrl, {
      enableUrlParams,
      paramsAllowed,
      userAgent,
      clientIpForLog,
      runtime: activeRuntime
    });
    if (osResolution.handled) return;
    if (osResolution.osTypePatch !== null && osResolution.osTypePatch !== userConfig.osType) {
      userConfig = { ...userConfig, osType: osResolution.osTypePatch };
    }

    // 请求 Host 不进入构建输入，也不进入 L2 缓存键：
    // 缓存产物保持 Host 无关（cron / 预热 / 各客户端共享同一内容键），
    // Host 派生的直连规则与 fake-ip-filter 在交付期由 delivery-overlay 叠加。
    const requestHosts = resolveRequestHostPolicy(ctx, req, authenticated);

    const debugMode = reqUrl.searchParams.get('debug') === '1';
    const forceRefresh = resolveForceRefresh(ctx, reqUrl, configUrl, subUrls, clientIpForLog, activeRuntime);

    const modeResolution = resolveOutputMode(res, reqUrl.searchParams.get('mode') || userConfig.outputMode);
    if (modeResolution.handled) return;
    const outputMode = modeResolution.outputMode;

    const localOnly = !configUrl && subUrls.length === 0;
    const { result, actualCacheStatus, servedMeta } = await runProfileBuild(ctx, {
      userConfig,
      outputMode,
      forceRefresh,
      debugMode,
      localOnly,
      runtime: activeRuntime
    });

    const delivery = composeDeliveryResponse(ctx, {
      result,
      userConfig,
      outputMode,
      actualCacheStatus,
      servedMeta,
      localOnly,
      requestHosts,
      runtime: activeRuntime
    });
    responseCacheStatus = delivery.headers['X-Cache'];
    res.writeHead(200, delivery.headers);
    res.end(outputMode === 'report' && result.report ? JSON.stringify(result.report, null, 2) : delivery.yamlStr);
  } catch (err) {
    // 仅记录日志，不回显内部错误细节（避免泄漏本地路径、上游状态等实现信息）
    if (err && err.isBackoff) {
      // 退避期主动跳过请求，不是真实回源失败；响应语义保持不变
      ctx.serverLogger.warn(`⏳ 配置构建因订阅退避而跳过回源 ${reqId}：${err.message}`);
    } else {
      ctx.serverLogger.error(`❌ 配置构建异常 ${reqId}：${err.message}`);
    }
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Server Internal Error: profile build failed. See server logs for details.');
  } finally {
    ctx.runtime.activeBuilds--;
    if (countedProfileRuntime) countedProfileRuntime.activeBuilds--;
  }
}

module.exports = {
  handleSubscriptionRequest
};
