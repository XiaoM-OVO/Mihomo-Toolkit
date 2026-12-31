/**
 * -----------------------------------------------------------------------------
 * Target: 构建执行与交付响应组装
 * -----------------------------------------------------------------------------
 * 职责：执行 Profile 构建并捕获缓存状态 / 健康元数据，交付期叠加 Host 视图、
 * 简繁转换与降级提示，生成响应头。
 */

'use strict';

const { buildProfile } = require('../../pipeline/engine');
const { renderDelivery } = require('../../strategy/delivery-overlay');
const { chineseConvert } = require('../../core/chinese-sync');
const pkg = require('../../../package.json');
const { recordBuildHealth } = require('./refresh');
const { encodeDeliveryTags, mapCacheStatusToHeader } = require('./http-utils');

/**
 * 执行本轮 Profile 构建，并捕获引擎实际采用的缓存状态与产物健康元数据。
 * localOnly（本地配置构建）时把构建结果同步进服务级健康快照，
 * 供 /healthz 与后续请求的降级提示复用。
 *
 * @returns {Promise<{result: object, actualCacheStatus: string, servedMeta: object}>}
 */
async function runProfileBuild(ctx, { userConfig, outputMode, forceRefresh, debugMode, localOnly, runtime = null }) {
  const activeRuntime = runtime || ctx.legacyProfile;
  const isProfile = activeRuntime && activeRuntime.profileMode === true;
  const buildLogger = isProfile
    ? ctx.serverLogger.child(`Server:${activeRuntime.id}`)
    : ctx.serverLogger.child('Server');

  // 捕获引擎本次实际采用的缓存状态与产物健康元数据
  let actualCacheStatus = 'bypass';
  let servedMeta = { degraded: false, failedTags: [], staleTags: [] };
  const buildOptions = {
    production: true,
    debug: debugMode,
    mode: outputMode,
    forceRefresh,
    logger: buildLogger,
    onCacheStatus: (status, payload) => {
      actualCacheStatus = status;
      if (payload && typeof payload.degraded === 'boolean') {
        servedMeta = {
          degraded: payload.degraded,
          failedTags: Array.isArray(payload.failedTags) ? payload.failedTags : [],
          staleTags: Array.isArray(payload.staleTags) ? payload.staleTags : []
        };
      }
    },
    onBuildOutcome: (outcome) => {
      if (localOnly) {
        recordBuildHealth(activeRuntime.buildHealth, outcome);
      }
      if (outcome) {
        servedMeta = {
          degraded: outcome.degraded === true,
          failedTags: Array.isArray(outcome.failedTags) ? outcome.failedTags : [],
          staleTags: Array.isArray(outcome.staleTags) ? outcome.staleTags : []
        };
      }
    }
  };
  if (isProfile) {
    buildOptions.profileMode = true;
    buildOptions.pipelineRuntime = activeRuntime.pipelineRuntime;
    buildOptions.profileId = activeRuntime.id;
    if (activeRuntime.resilience) buildOptions.resilience = activeRuntime.resilience;
  }
  const result = await buildProfile(userConfig, buildOptions);
  return { result, actualCacheStatus, servedMeta };
}

/**
 * 交付期组装：在缓存产物（Host 无关）的克隆副本上叠加请求 Host 的直连规则 /
 * fake-ip-filter、简繁转换与「当前服务旧缓存」提示，并生成响应头。
 *
 * @returns {{yamlStr: string, headers: object}}
 */
function composeDeliveryResponse(ctx, { result, userConfig, outputMode, actualCacheStatus, servedMeta, localOnly, requestHosts, runtime = null }) {
  const activeRuntime = runtime || ctx.legacyProfile;
  const buildHealth = activeRuntime.buildHealth;
  const { userInfo } = result;
  let yamlStr = result.yamlStr;

  const effectiveFailedTags = Array.from(new Set([
    ...servedMeta.failedTags,
    ...(localOnly && !servedMeta.degraded ? buildHealth.failedTags : [])
  ]));
  const effectiveStaleTags = Array.from(new Set([
    ...servedMeta.staleTags,
    ...(localOnly && !servedMeta.degraded ? buildHealth.staleTags : [])
  ]));

  // 交付期叠加：请求 Host 的直连规则 / fake-ip-filter，以及「当前服务旧缓存」提示。
  // 缓存产物保持 Host 无关，叠加只发生在克隆副本上。
  if (outputMode === 'config') {
    const noticeTags = (localOnly && buildHealth.degraded && !servedMeta.degraded)
      ? [...buildHealth.failedTags, ...buildHealth.staleTags]
      : [];
    yamlStr = renderDelivery(result, {
      hosts: requestHosts,
      noticeTags,
      enableDashboard: userConfig.enableDashboard !== false,
      convertText: (userConfig.enableChineseConvert && chineseConvert.isAvailable())
        ? (userConfig.chineseConvertMode === 's2t' ? chineseConvert.toTraditional : chineseConvert.toSimplified)
        : null
    });
  }

  const isReport = outputMode === 'report';
  const headers = {
    'Content-Type': isReport ? 'application/json; charset=utf-8' : 'text/yaml; charset=utf-8',
    'Profile-Update-Interval': '24',
    'Profile-Web-Page-Url': 'https://github.com/XiaoM-OVO/Mihomo-Toolkit',
    'Server': `Mihomo-Toolkit/v${pkg.version}`,
    'X-Cache': mapCacheStatusToHeader(actualCacheStatus)
  };

  if (servedMeta.degraded || (localOnly && buildHealth.degraded)) {
    headers['X-Degraded'] = '1';
  }
  if (effectiveFailedTags.length > 0) {
    headers['X-Failed-Subs'] = encodeDeliveryTags(effectiveFailedTags);
  }
  if (effectiveStaleTags.length > 0) {
    headers['X-Stale-Subs'] = encodeDeliveryTags(effectiveStaleTags);
  }

  if (userInfo && (userInfo.total > 0 || userInfo.expire > 0)) {
    headers['Subscription-Userinfo'] = `upload=${userInfo.upload}; download=${userInfo.download}; total=${userInfo.total}; expire=${userInfo.expire}`;
  }

  return { yamlStr, headers };
}

module.exports = {
  runProfileBuild,
  composeDeliveryResponse
};
