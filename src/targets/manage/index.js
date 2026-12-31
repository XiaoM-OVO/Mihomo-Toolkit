/**
 * -----------------------------------------------------------------------------
 * Target: `/manage` 自助配置管理面（Phase 2）
 * -----------------------------------------------------------------------------
 * 仅在 `PROFILES_DIR/registry.yaml` 启用时挂载；未启用时 `/manage` 返回 404。
 *
 * 职责：
 *   1. 静态页面 + JSON API（零构建、零新增依赖、严格 CSP）
 *   2. 会话 Cookie + CSRF + Origin/Referer 同源校验 + 登录/写接口限速
 *   3. 本人 profile 的读取（默认打码补丁 reveal）、字段级 patch 保存、静态预览与健康快照
 *   4. 保存临界区（per-profile 串行）：etag 比对 → patch → 离线校验 → 备份 → 原子写 → 审计
 *
 * 安全边界：
 *   - 只接受 `PROFILE_FORM_FIELDS` 纳管字段（必须 `scope: profile`），其余一律拒绝；
 *   - `/manage` 从不接受查询串 `?token=`；
 *   - 打码占位符禁止回写；`reveal=1` 仅限本人有效会话且全响应 no-store；
 *   - 不触网、不触发构建、不改写未纳管字段与注释。
 * -----------------------------------------------------------------------------
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { profileError } = require('../../config/profiles');
const {
  SESSION_COOKIE_INSECURE,
  SESSION_COOKIE_SECURE,
  SESSION_IDLE_MS,
  SESSION_ABSOLUTE_MS,
  MAX_BODY_BYTES,
  MAX_PROFILE_CONFIG_BYTES,
  MAX_PROFILE_BACKUPS,
  MANAGE_CSP
} = require('./constants');
const {
  baseHeaders,
  sendJson,
  sendText,
  sendError,
  parseCookies,
  resolveClientIp,
  getClientIpForRequest,
  buildClearCookie
} = require('./http');
const {
  getManageSettings,
  isSecureRequest,
  isTransportAllowed,
  getSessionCookieName,
  writeAudit,
  resolveSession,
  buildSessionPayload,
  checkSameOrigin,
  checkCsrf
} = require('./runtime');
const { handleLogin, handleLogout } = require('./auth');
const {
  handleGetProfile,
  handlePutProfile,
  handlePreviewProfile,
  handleProfileHealth
} = require('./profile-api');
const {
  computeEtag,
  maskProfileConfig,
  buildManagedFieldMetadata,
  buildManagedValues
} = require('./profile-view');
const { buildRoutingHelp } = require('./routing-help');

const STATIC_ASSETS = new Map([
  ['/manage', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/manage/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/manage/static/app.js', { file: 'app.js', contentType: 'text/javascript; charset=utf-8' }],
  ['/manage/static/app.css', { file: 'app.css', contentType: 'text/css; charset=utf-8' }]
]);

const STATIC_DIR = path.join(__dirname, '..', 'manage-static');

function serveStaticAsset(req, res, asset) {
  let content;
  try {
    content = fs.readFileSync(path.join(STATIC_DIR, asset.file));
  } catch (_) {
    sendText(res, 500, 'Manage UI asset missing');
    return;
  }
  const body = content;
  res.writeHead(200, baseHeaders({
    'Content-Type': asset.contentType,
    'Content-Length': body.length
  }));
  if ((req.method || 'GET').toUpperCase() === 'HEAD') res.end();
  else res.end(body);
}

const MANAGE_ROUTES = Object.freeze({
  '/manage/api/login': { name: 'login', methods: ['POST'] },
  '/manage/api/logout': { name: 'logout', methods: ['POST'] },
  '/manage/api/session': { name: 'session', methods: ['GET'] },
  '/manage/api/profile': { name: 'profile', methods: ['GET', 'PUT'] },
  '/manage/api/profile/preview': { name: 'preview', methods: ['POST'] },
  '/manage/api/profile/health': { name: 'health', methods: ['GET'] }
});

function respondUnauthorizedSession(ctx, req, res, settings, secure, reason) {
  const cookieName = getSessionCookieName(secure);
  const cookies = parseCookies(req.headers.cookie);
  const headers = {};
  if (cookies.has(cookieName) || reason !== 'missing') {
    headers['Set-Cookie'] = buildClearCookie(cookieName, secure);
  }
  if (reason && reason !== 'missing') {
    writeAudit(ctx, settings, {
      action: 'session_denied', profileId: null, result: reason, ip: getClientIpForRequest(ctx, req)
    });
  }
  sendError(res, 401, [profileError('unauthorized', 'session', '会话无效或已过期，请重新登录')], headers);
}

/**
 * `/manage` 与 `/manage/*` 统一入口（由 server.js 在路由最前挂载）。
 * @param {object} ctx Server 运行态上下文
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} reqUrl
 */
async function handleManageRequest(ctx, req, res, reqUrl) {
  try {
    if (!ctx.registry || !ctx.registry.enabled) {
      sendText(res, 404, 'Not Found');
      return;
    }

    const settings = getManageSettings(ctx);
    if (settings.invalidPublicOrigin) {
      sendError(res, 503, [profileError('manage-misconfigured', 'publicOrigin', '/manage 公开来源配置无效')]);
      return;
    }

    // /manage 从不接受查询串凭据
    if (reqUrl.searchParams.has('token')) {
      sendError(res, 400, [profileError('query-token-not-allowed', 'token', '/manage 不接受查询串凭据，请使用登录表单')]);
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const secure = isSecureRequest(ctx, req, settings);
    if (!isTransportAllowed(ctx, settings, secure)) {
      sendError(res, 403, [profileError('https-required', 'transport', '非回环部署的 /manage 需要 HTTPS 或显式开启 allowInsecureHttp')]);
      return;
    }

    const staticAsset = STATIC_ASSETS.get(reqUrl.pathname);
    if (staticAsset) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(res, 405, { ok: false, errors: [profileError('method-not-allowed', 'method', '方法不被允许')] });
        return;
      }
      serveStaticAsset(req, res, staticAsset);
      return;
    }

    const route = MANAGE_ROUTES[reqUrl.pathname];
    if (!route) {
      sendError(res, 404, [profileError('not-found', 'path', '接口不存在')]);
      return;
    }
    if (!route.methods.includes(method)) {
      res.setHeader('Allow', route.methods.join(', '));
      sendJson(res, 405, { ok: false, errors: [profileError('method-not-allowed', 'method', '方法不被允许')] });
      return;
    }

    const stateChanging = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    if (stateChanging) {
      const originCheck = checkSameOrigin(ctx, req, settings);
      if (!originCheck.ok) {
        sendError(res, 403, [profileError(originCheck.code, 'origin', originCheck.message)]);
        return;
      }
    }

    if (route.name === 'login') {
      await handleLogin(ctx, req, res, settings);
      return;
    }

    const now = settings.now();
    const auth = resolveSession(ctx, req, settings, secure, now);
    if (!auth.ok) {
      respondUnauthorizedSession(ctx, req, res, settings, secure, auth.reason);
      return;
    }

    const clientIp = getClientIpForRequest(ctx, req);
    if (stateChanging && !checkCsrf(auth.session, req)) {
      writeAudit(ctx, settings, {
        action: route.name, profileId: auth.runtime.id, result: 'csrf_failed', ip: clientIp
      });
      sendError(res, 403, [profileError('csrf-invalid', 'csrf', '缺少或无效的 CSRF 令牌')]);
      return;
    }

    if (route.name === 'logout') {
      handleLogout(ctx, req, res, settings, auth, clientIp);
      return;
    }
    if (route.name === 'session') {
      sendJson(res, 200, buildSessionPayload(auth.session, auth.runtime, settings));
      return;
    }
    if (route.name === 'profile') {
      if (method === 'GET') {
        handleGetProfile(ctx, reqUrl, res, settings, auth, clientIp);
      } else {
        await handlePutProfile(ctx, req, res, settings, auth, clientIp);
      }
      return;
    }
    if (route.name === 'preview') {
      await handlePreviewProfile(ctx, req, res, settings, auth);
      return;
    }
    if (route.name === 'health') {
      handleProfileHealth(ctx, res, auth);
      return;
    }
    sendError(res, 404, [profileError('not-found', 'path', '接口不存在')]);
  } catch (err) {
    ctx.serverLogger.error(`❌ /manage 请求处理异常：${err.message}`);
    if (!res.headersSent) {
      sendError(res, 500, [profileError('manage-error', 'request', '管理接口内部错误')]);
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

module.exports = {
  handleManageRequest,
  // 供测试/复用（不参与 HTTP 路由）
  _internal: {
    MANAGE_CSP,
    SESSION_COOKIE_INSECURE,
    SESSION_COOKIE_SECURE,
    SESSION_IDLE_MS,
    SESSION_ABSOLUTE_MS,
    MAX_BODY_BYTES,
    MAX_PROFILE_CONFIG_BYTES,
    MAX_PROFILE_BACKUPS,
    computeEtag,
    maskProfileConfig,
    buildManagedFieldMetadata,
    buildManagedValues,
    buildRoutingHelp,
    checkSameOrigin,
    parseCookies,
    resolveClientIp
  }
};
