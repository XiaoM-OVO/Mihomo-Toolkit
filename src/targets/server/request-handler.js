/**
 * -----------------------------------------------------------------------------
 * Target: HTTP 请求路由分发
 * -----------------------------------------------------------------------------
 * 职责：/manage、/healthz /ping、/sub / 与默认用法说明的路径分发。
 */

'use strict';

const { handleManageRequest } = require('../manage');
const pkg = require('../../../package.json');
const { reloadRegistryIfChanged } = require('./profile-runtime');
const { handleHealthCheck } = require('./health');
const { handleSubscriptionRequest } = require('./subscription-handler');

/**
 * 创建 HTTP 请求分发器：
 *   /healthz · /ping → 探活；/sub · / → 订阅转换；其余 → 用法说明。
 */
function createRequestHandler(ctx) {
  return async (req, res) => {
    const reqUrl = new URL(req.url, `http://localhost:${ctx.port}`);
    const pathname = reqUrl.pathname;

    if (pathname === '/manage' || pathname.startsWith('/manage/')) {
      if (ctx.registry && ctx.registry.enabled) reloadRegistryIfChanged(ctx);
      await handleManageRequest(ctx, req, res, reqUrl);
      return;
    }

    if (pathname === '/healthz' || pathname === '/ping') {
      handleHealthCheck(ctx, req, res, reqUrl);
      return;
    }

    if (pathname === '/sub' || pathname === '/') {
      await handleSubscriptionRequest(ctx, req, res, reqUrl);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Mihomo-Toolkit v${pkg.version} Server is running.\n\nUsage:\n  /sub?url=<subscription_url>\n  /sub?config=<remote_config_url>\n`);
  };
}

module.exports = {
  createRequestHandler
};
