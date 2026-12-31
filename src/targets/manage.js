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
 */

'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const yaml = require('yaml');
const {
  PROFILE_FORM_FIELDS,
  PROFILE_REDACT_PLACEHOLDER,
  AUDIT_LOG_MAX_BYTES,
  AUDIT_LOG_KEEP_ROTATIONS,
  ProfileEditError,
  profileError,
  toProfileErrorPayload,
  toProfileEditError,
  parseProfileConfigContent,
  patchProfileConfigDocument,
  extractRoutingYamlText,
  getFileSignature,
  getProfilesRoot,
  atomicWriteFile,
  appendAuditLog,
  hashToken
} = require('../config/profiles');
const { FIELDS } = require('../data');
const { GROUP_KEYS, groupName } = require('../data/catalog/identity');
const { PRESET_DEFINITIONS, DEFAULT_ROUTING } = require('../data/default-routing');
const { POOL_NAMES } = require('../data/default-pools');
const { buildServiceCatalog, ADS_GROUPS } = require('../config/catalog');
const { BUILTIN_TARGETS } = require('../strategy/target-registry');
const { resolvePoolDefinitions } = require('../strategy/pools');
const { validateProfileDraft } = require('../pipeline/config-schema');
const { buildProfileCacheKey, getProfileCacheStats } = require('../pipeline/engine');
const { normalizeCacheDurations } = require('../io/cache');
const { normalizeProxyRules, isTrustedProxy, maskIpForLog } = require('../infra/ip');
const { DEFAULT_PROFILE_LIMITS } = require('../config/profiles');

// ─── 常量与静态元数据 ────────────────────────────────────────────────────────

const SESSION_COOKIE_INSECURE = 'mtk_session';
const SESSION_COOKIE_SECURE = '__Host-mtk_session';
const CSRF_HEADER = 'x-csrf-token';

const SESSION_IDLE_MS = 30 * 60 * 1000;
const SESSION_ABSOLUTE_MS = 12 * 60 * 60 * 1000;
const LOGIN_FAIL_MAX = 5;
const LOGIN_WINDOW_MS = 60 * 1000;
const WRITE_LIMIT = 30;
const WRITE_WINDOW_MS = 60 * 1000;

const MAX_BODY_BYTES = 512 * 1024;
const MAX_PROFILE_CONFIG_BYTES = 512 * 1024;
const MAX_PROFILE_BACKUPS = 5;

// 严格 CSP：禁止内联脚本/样式、禁止被嵌入、禁止对象/表单跨源
const MANAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'"
].join('; ');

const FIELD_BY_KEY = new Map(FIELDS.map(field => [field.key, field]));

const STATIC_ASSETS = new Map([
  ['/manage', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/manage/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/manage/static/app.js', { file: 'app.js', contentType: 'text/javascript; charset=utf-8' }],
  ['/manage/static/app.css', { file: 'app.css', contentType: 'text/css; charset=utf-8' }]
]);

const STATIC_DIR = path.join(__dirname, 'manage-static');

// ─── 基础工具 ────────────────────────────────────────────────────────────────

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneValue(item);
    return out;
  }
  return value;
}

function firstHeader(value) {
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : '';
  return value === undefined || value === null ? '' : String(value);
}

function safeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

function generateSecret(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function envBool(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return undefined;
}

function normalizeSocketAddress(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const mapped = text.startsWith('::ffff:') ? text.slice(7) : text;
  return net.isIP(mapped) ? mapped : '';
}

function resolveClientIp(req, trustedProxies = []) {
  const rules = Array.isArray(trustedProxies) ? trustedProxies : [];
  const direct = normalizeSocketAddress(req.socket?.remoteAddress) || '127.0.0.1';
  if (rules.length === 0 || !isTrustedProxy(direct, rules)) return direct;

  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const hops = xff.split(',').map(part => normalizeSocketAddress(part)).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (isTrustedProxy(hops[i], rules)) continue;
      return hops[i];
    }
  }

  const realIp = normalizeSocketAddress(req.headers && req.headers['x-real-ip']);
  if (realIp && !isTrustedProxy(realIp, rules)) return realIp;

  return direct;
}

function getClientIpForRequest(ctx, req) {
  const trustedProxies = normalizeProxyRules(ctx.configState?.localConfig?.trustedProxies);
  return resolveClientIp(req, trustedProxies);
}

// ─── 运行时状态与设置 ────────────────────────────────────────────────────────

function ensureManageRuntime(ctx) {
  if (!ctx.sessions || typeof ctx.sessions.get !== 'function') {
    ctx.sessions = new Map();
  }
  if (!ctx.manageRuntime || typeof ctx.manageRuntime !== 'object') {
    ctx.manageRuntime = {};
  }
  const runtime = ctx.manageRuntime;
  if (!runtime.loginFailures) runtime.loginFailures = new Map();
  if (!runtime.writeBuckets) runtime.writeBuckets = new Map();
  if (!runtime.profileLocks) runtime.profileLocks = new Map();
  return { sessions: ctx.sessions, ...runtime };
}

function parsePublicOrigin(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  return parsed.origin;
}

function getManageSettings(ctx) {
  const opts = (ctx.options && isPlainObject(ctx.options.manage)) ? ctx.options.manage : {};

  let rawOrigin = opts.publicOrigin;
  if (rawOrigin === undefined || rawOrigin === null || rawOrigin === '') {
    rawOrigin = process.env.MANAGE_PUBLIC_ORIGIN || '';
  }
  const publicOriginText = String(rawOrigin || '').trim();
  const publicOrigin = publicOriginText ? parsePublicOrigin(publicOriginText) : null;
  const invalidPublicOrigin = Boolean(publicOriginText) && !publicOrigin;

  let secureCookies;
  if (typeof opts.secureCookies === 'boolean') {
    secureCookies = opts.secureCookies;
  } else {
    secureCookies = envBool('MANAGE_COOKIE_SECURE');
  }

  let allowInsecureHttp;
  if (typeof opts.allowInsecureHttp === 'boolean') {
    allowInsecureHttp = opts.allowInsecureHttp;
  } else {
    allowInsecureHttp = envBool('MANAGE_ALLOW_INSECURE_HTTP') === true;
  }

  return {
    publicOrigin,
    invalidPublicOrigin,
    secureCookies,
    allowInsecureHttp,
    sessionIdleMs: positiveNumber(opts.sessionIdleMs, SESSION_IDLE_MS),
    sessionAbsoluteMs: positiveNumber(opts.sessionAbsoluteMs, SESSION_ABSOLUTE_MS),
    loginFailMax: positiveNumber(opts.loginFailMax, LOGIN_FAIL_MAX),
    loginWindowMs: positiveNumber(opts.loginWindowMs, LOGIN_WINDOW_MS),
    writeLimit: positiveNumber(opts.writeLimit, WRITE_LIMIT),
    writeWindowMs: positiveNumber(opts.writeWindowMs, WRITE_WINDOW_MS),
    auditMaxBytes: positiveNumber(opts.auditMaxBytes, AUDIT_LOG_MAX_BYTES),
    auditKeepRotations: Number.isInteger(opts.auditKeepRotations) && opts.auditKeepRotations >= 0
      ? opts.auditKeepRotations
      : AUDIT_LOG_KEEP_ROTATIONS,
    now: () => (typeof opts.now === 'function' ? opts.now() : Date.now())
  };
}

/** 判定当前请求在浏览器侧是否走 HTTPS（只信显式配置、TLS socket 或受信代理头） */
function isSecureRequest(ctx, req, settings) {
  if (settings.secureCookies !== undefined) return settings.secureCookies === true;
  if (settings.publicOrigin) return settings.publicOrigin.startsWith('https://');
  if (req.socket && req.socket.encrypted === true) return true;
  const trustedProxies = normalizeProxyRules(ctx.configState?.localConfig?.trustedProxies);
  if (trustedProxies.length > 0) {
    const direct = normalizeSocketAddress(req.socket?.remoteAddress);
    if (direct && isTrustedProxy(direct, trustedProxies)) {
      const proto = firstHeader(req.headers['x-forwarded-proto']).split(',')[0].trim().toLowerCase();
      if (proto === 'https') return true;
      if (proto === 'http') return false;
    }
  }
  return false;
}

function isTransportAllowed(ctx, settings, secure) {
  if (secure) return true;
  if (ctx.boundLoopback) return true;
  return settings.allowInsecureHttp === true;
}

function getSessionCookieName(secure) {
  return secure ? SESSION_COOKIE_SECURE : SESSION_COOKIE_INSECURE;
}

// ─── HTTP 响应与 Cookie ──────────────────────────────────────────────────────

function baseHeaders(extra = {}) {
  return {
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': MANAGE_CSP,
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...extra
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  }));
  res.end(body);
}

function sendText(res, status, text, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = String(text);
  res.writeHead(status, baseHeaders({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  }));
  res.end(body);
}

function sendError(res, status, errors, extraHeaders = {}) {
  const list = Array.isArray(errors) ? errors : [errors];
  sendJson(res, status, { ok: false, errors: list }, extraHeaders);
}

function statusForErrors(errors) {
  const list = Array.isArray(errors) ? errors : [];
  if (list.some(item => item && item.code === 'server-field')) return 403;
  if (list.some(item => item && item.code === 'config-missing')) return 404;
  if (list.some(item => item && ['unknown-field', 'unmanaged-field', 'invalid-patch', 'masked-value'].includes(item.code))) {
    return 400;
  }
  if (list.some(item => item && item.code === 'config-too-large')) return 413;
  return 422;
}

function sendEditError(res, error, extraHeaders = {}) {
  const editError = error instanceof ProfileEditError ? error : toProfileEditError(error);
  sendJson(res, statusForErrors(editError.errors), toProfileErrorPayload(editError), extraHeaders);
}

function parseCookies(header) {
  const cookies = new Map();
  if (typeof header !== 'string' || !header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    let value = part.slice(idx + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch (_) { /* 非法编码保留原值，查不到会话自然拒绝 */ }
    if (!cookies.has(name)) cookies.set(name, value);
  }
  return cookies;
}

function buildCookie(name, value, secure, maxAgeSec) {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (secure) parts.push('Secure');
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  return parts.join('; ');
}

function buildClearCookie(name, secure) {
  const parts = [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// ─── 审计 ────────────────────────────────────────────────────────────────────

function writeAudit(ctx, settings, record) {
  try {
    appendAuditLog(ctx.registry.dir, record, {
      maxBytes: settings.auditMaxBytes,
      keepRotations: settings.auditKeepRotations
    });
  } catch (err) {
    ctx.serverLogger.error(`❌ /manage 审计日志写入失败：${err.message}`);
  }
}

function auditRejected(ctx, settings, runtime, action, fields, errors, clientIp) {
  writeAudit(ctx, settings, {
    action,
    profileId: runtime ? runtime.id : null,
    result: 'rejected',
    fields: Array.isArray(fields) ? fields.slice(0, 50).map(String) : [],
    errorCodes: [...new Set((Array.isArray(errors) ? errors : []).map(item => item && item.code).filter(Boolean))].slice(0, 20),
    ip: clientIp
  });
}

// ─── 请求体 / 限速 / 同源 / 会话 ─────────────────────────────────────────────

function readJsonBody(req, options = {}) {
  const maxBytes = positiveNumber(options.maxBytes, MAX_BODY_BYTES);
  const allowEmpty = options.allowEmpty === true;
  return new Promise(resolve => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const chunks = [];
    let total = 0;
    let tooLarge = false;

    req.on('data', chunk => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => done({
      ok: false, status: 400, code: 'invalid-body', message: '请求体读取失败'
    }));
    req.on('aborted', () => done({
      ok: false, status: 400, code: 'invalid-body', message: '请求体读取中断'
    }));
    req.on('end', () => {
      if (tooLarge) {
        done({
          ok: false, status: 413, code: 'body-too-large', message: `请求体超过上限 ${maxBytes} 字节`
        });
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        if (allowEmpty) {
          done({ ok: true, value: undefined, empty: true });
        } else {
          done({ ok: false, status: 400, code: 'empty-body', message: '请求体不能为空' });
        }
        return;
      }
      let value;
      try {
        value = JSON.parse(raw);
      } catch {
        done({ ok: false, status: 400, code: 'invalid-json', message: '请求体必须是合法 JSON' });
        return;
      }
      done({ ok: true, value, empty: false });
    });
  });
}

function sendBodyError(res, bodyError) {
  sendError(res, bodyError.status, [
    profileError(bodyError.code, 'body', bodyError.message)
  ]);
}

function pruneBuckets(map, windowMs, now) {
  if (map.size <= 2000) return;
  for (const [key, bucket] of map) {
    if (!bucket || now - bucket.windowStart >= windowMs) map.delete(key);
  }
}

function getBucket(map, key, windowMs, now) {
  let bucket = map.get(key);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    bucket = { windowStart: now, count: 0 };
    map.set(key, bucket);
    pruneBuckets(map, windowMs, now);
  }
  return bucket;
}

function loginRateStatus(state, ip, settings, now) {
  const bucket = state.loginFailures.get(ip);
  if (!bucket) return { limited: false };
  if (now - bucket.windowStart >= settings.loginWindowMs) {
    state.loginFailures.delete(ip);
    return { limited: false };
  }
  if (bucket.count >= settings.loginFailMax) {
    return {
      limited: true,
      retryAfterSec: Math.max(1, Math.ceil((bucket.windowStart + settings.loginWindowMs - now) / 1000))
    };
  }
  return { limited: false };
}

function recordLoginFailure(state, ip, settings, now) {
  const bucket = getBucket(state.loginFailures, ip, settings.loginWindowMs, now);
  bucket.count++;
}

function consumeWriteRate(state, runtime, clientIp, settings, now) {
  const key = `${runtime.id}:${clientIp}`;
  const bucket = getBucket(state.writeBuckets, key, settings.writeWindowMs, now);
  if (bucket.count >= settings.writeLimit) {
    return {
      limited: true,
      retryAfterSec: Math.max(1, Math.ceil((bucket.windowStart + settings.writeWindowMs - now) / 1000))
    };
  }
  bucket.count++;
  return { limited: false };
}

function checkSameOrigin(ctx, req, settings) {
  const originHeader = firstHeader(req.headers.origin).trim();
  const refererHeader = firstHeader(req.headers.referer).trim();
  if (!originHeader && !refererHeader) {
    return { ok: false, code: 'origin-missing', message: '写操作必须携带同源 Origin 或 Referer' };
  }

  let expectedOrigin;
  if (settings.publicOrigin) {
    expectedOrigin = settings.publicOrigin;
  } else {
    const host = firstHeader(req.headers.host).trim();
    if (!host || /[\s/\\]/.test(host)) {
      return { ok: false, code: 'host-invalid', message: '请求 Host 无效，无法校验同源来源' };
    }
    const scheme = isSecureRequest(ctx, req, settings) ? 'https' : 'http';
    try {
      expectedOrigin = new URL(`${scheme}://${host}`).origin;
    } catch {
      return { ok: false, code: 'host-invalid', message: '请求 Host 无效，无法校验同源来源' };
    }
  }

  const originOf = (value) => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return parsed.origin;
    } catch {
      return null;
    }
  };
  const expectedLower = expectedOrigin.toLowerCase();
  if (originHeader) {
    const actual = originOf(originHeader);
    if (!actual || actual.toLowerCase() !== expectedLower) {
      return { ok: false, code: 'origin-mismatch', message: 'Origin 与当前站点不同源，已拒绝写操作' };
    }
  }
  if (refererHeader) {
    const actual = originOf(refererHeader);
    if (!actual || actual.toLowerCase() !== expectedLower) {
      return { ok: false, code: 'referer-mismatch', message: 'Referer 与当前站点不同源，已拒绝写操作' };
    }
  }
  return { ok: true };
}

function resolveSession(ctx, req, settings, secure, now) {
  const state = ensureManageRuntime(ctx);
  const cookieName = getSessionCookieName(secure);
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies.get(cookieName);
  if (!sid) return { ok: false, reason: 'missing' };

  const session = state.sessions.get(sid);
  if (!session) return { ok: false, reason: 'invalid' };

  const runtime = ctx.profiles.get(session.profileId);
  let reason = null;
  if (!session.runtime || runtime !== session.runtime) reason = 'profile-changed';
  else if (runtime.disabled) reason = 'disabled';
  else if (!runtime.tokenHash || runtime.tokenHash !== session.tokenHash) reason = 'token-changed';
  else if (now >= session.expiresAt || now >= session.createdAt + settings.sessionAbsoluteMs) reason = 'expired';

  if (reason) {
    state.sessions.delete(sid);
    return { ok: false, reason };
  }

  session.lastSeenAt = now;
  session.expiresAt = Math.min(now + settings.sessionIdleMs, session.createdAt + settings.sessionAbsoluteMs);
  return { ok: true, session, runtime, sid, secure };
}

function buildSessionPayload(session, runtime, settings) {
  const profile = {
    id: runtime.id,
    name: runtime.name || runtime.id,
    role: runtime.role || 'user',
    limits: {
      maxConcurrentBuilds: runtime.limits?.maxConcurrentBuilds ?? DEFAULT_PROFILE_LIMITS.maxConcurrentBuilds,
      maxSubscriptions: runtime.limits?.maxSubscriptions ?? DEFAULT_PROFILE_LIMITS.maxSubscriptions
    }
  };
  const expiresAt = new Date(session.expiresAt).toISOString();
  return {
    ok: true,
    csrfToken: session.csrfToken,
    expiresAt,
    session: {
      csrfToken: session.csrfToken,
      createdAt: new Date(session.createdAt).toISOString(),
      lastSeenAt: new Date(session.lastSeenAt).toISOString(),
      expiresAt,
      idleTimeoutSec: Math.floor(settings.sessionIdleMs / 1000),
      absoluteExpiresAt: new Date(session.createdAt + settings.sessionAbsoluteMs).toISOString()
    },
    profile
  };
}

// ─── Profile 读取 / 打码 / 元数据 / 预览 ─────────────────────────────────────

function effectiveProfileMaxSubscriptions(ctx, runtime) {
  const serverSecurity = (ctx.configState && ctx.configState.localConfig && ctx.configState.localConfig.security) || {};
  const serverMax = Number(serverSecurity.maxSubscriptionUrls) > 0
    ? Number(serverSecurity.maxSubscriptionUrls)
    : 20;
  const profileMax = runtime && runtime.limits && Number(runtime.limits.maxSubscriptions) > 0
    ? Number(runtime.limits.maxSubscriptions)
    : serverMax;
  return Math.min(profileMax, serverMax);
}

function computeEtag(rawBuffer) {
  const hex = crypto.createHash('sha256').update(rawBuffer).digest('hex');
  return `"${hex}"`;
}

function readProfileSnapshot(ctx, runtime) {
  let stat;
  try {
    stat = fs.lstatSync(runtime.configPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new ProfileEditError([profileError('config-missing', 'config', 'profile 配置文件不存在')]);
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ProfileEditError([profileError('config-unsafe', 'config', '拒绝读取非普通文件或符号链接配置文件')]);
  }
  if (stat.size > MAX_PROFILE_CONFIG_BYTES) {
    throw new ProfileEditError([profileError('config-too-large', 'config', `配置文件超过大小上限 ${MAX_PROFILE_CONFIG_BYTES} 字节`)]);
  }
  const rawBuffer = fs.readFileSync(runtime.configPath);
  const raw = rawBuffer.toString('utf8');
  const config = parseProfileConfigContent(raw, {
    maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
  });
  return {
    raw,
    rawBuffer,
    config,
    etag: computeEtag(rawBuffer),
    stat
  };
}

function maskProfileConfig(config) {
  const view = cloneValue(config);
  for (const meta of Object.values(PROFILE_FORM_FIELDS)) {
    if (!Array.isArray(meta.redact) || meta.redact.length === 0) continue;
    const entries = view[meta.bound];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isPlainObject(entry)) continue;
      for (const prop of meta.redact) {
        if (Object.prototype.hasOwnProperty.call(entry, prop) && typeof entry[prop] === 'string' && entry[prop].length > 0) {
          entry[prop] = PROFILE_REDACT_PLACEHOLDER;
        }
      }
    }
  }
  return view;
}

function buildManagedFieldMetadata() {
  return Object.entries(PROFILE_FORM_FIELDS).map(([key, meta]) => {
    const field = FIELD_BY_KEY.get(meta.bound);
    return {
      key,
      kind: meta.kind,
      phase: meta.phase,
      bound: meta.bound,
      resettable: meta.resettable === true,
      redact: Array.isArray(meta.redact) ? [...meta.redact] : [],
      doc: field?.doc || '',
      type: field?.type || '',
      group: field?.group || '',
      default: field?.default
    };
  });
}

function buildManagedValues(config, reveal, rawText) {
  const viewSource = reveal ? cloneValue(config) : maskProfileConfig(config);
  const managed = {};
  for (const [key, meta] of Object.entries(PROFILE_FORM_FIELDS)) {
    if (meta.kind === 'subscription-list') {
      const list = viewSource[meta.bound];
      managed[key] = Array.isArray(list) ? cloneValue(list) : [];
      continue;
    }
    if (meta.kind === 'routing-yaml') {
      if (rawText !== undefined) {
        managed[key] = extractRoutingYamlText(rawText);
      } else if (Array.isArray(viewSource[meta.bound])) {
        managed[key] = yaml.stringify(viewSource[meta.bound], { lineWidth: 0 }).replace(/\n$/, '');
      } else {
        managed[key] = null;
      }
      continue;
    }
    managed[key] = Object.prototype.hasOwnProperty.call(viewSource, meta.bound)
      ? cloneValue(viewSource[meta.bound])
      : null;
  }
  return managed;
}

const ROUTING_SERVICE_CATEGORIES = Object.freeze([
  ['ai', 'AI 助手'],
  ['streaming', '流媒体'],
  ['social', '社交平台'],
  ['game', '游戏平台'],
  ['dev', '开发者与学术'],
  ['system', '系统服务']
]);

/**
 * `/manage` 分流 DSL 编辑器的只读参考数据（来自唯一事实源，不在前端硬编码）。
 * 只展示用户当前 profile 可见的预设、服务键、目标与可插入示例。
 * @param {object} config 当前用户层配置
 */
function buildRoutingHelp(config) {
  let registries;
  try {
    registries = buildServiceCatalog(config || {}).toRegistries();
  } catch {
    try {
      registries = buildServiceCatalog({}).toRegistries();
    } catch {
      registries = {};
    }
  }

  const serviceGroups = [];
  for (const [key, label] of ROUTING_SERVICE_CATEGORIES) {
    const services = Object.entries(registries[key] || {})
      .filter(([, item]) => !item?.providerOnly)
      .map(([serviceKey, item]) => ({
        key: serviceKey,
        name: (item && (item.name || item.cleanName)) || serviceKey
      }));
    if (services.length > 0) serviceGroups.push({ key, label, services });
  }
  const specialized = Object.entries(registries.specialized || {}).map(([serviceKey, item]) => ({
    key: serviceKey,
    name: (item && item.name) || serviceKey
  }));
  if (specialized.length > 0) serviceGroups.push({ key: 'specialized', label: '专项服务', services: specialized });
  const aggregates = Object.entries(registries.aggregates || {}).map(([aggregateKey, item]) => ({
    key: (item && (item.refKey || item.key)) || aggregateKey,
    name: (item && item.name) || aggregateKey
  }));
  if (aggregates.length > 0) serviceGroups.push({ key: 'aggregates', label: '聚合组', services: aggregates });
  const ads = Object.entries(ADS_GROUPS).map(([serviceKey, item]) => ({
    key: serviceKey,
    name: (item && item.name) || serviceKey
  }));
  if (ads.length > 0) serviceGroups.push({ key: 'ads', label: groupName(GROUP_KEYS.adBlock), services: ads });

  const currentGroups = Array.isArray(config && config.groups)
    ? config.groups
      .map(group => {
        if (!group || typeof group !== 'object') return null;
        if (typeof group.name === 'string' && group.name.trim()) return group.name.trim();
        if (typeof group.ref === 'string' && group.ref.trim()) return group.ref.trim();
        return null;
      })
      .filter(Boolean)
    : [];
  const directoryGroups = Object.entries(registries.groups || {}).map(([refKey, group]) => ({
    ref: refKey,
    name: (group && group.name) || refKey
  }));
  const activePools = (() => {
    try {
      const defs = resolvePoolDefinitions(config || {});
      const names = defs.map(def => def.name).filter(Boolean);
      return names.length > 0 ? names : Object.values(POOL_NAMES);
    } catch {
      return Object.values(POOL_NAMES);
    }
  })();

  return {
    defaultYaml: yaml.stringify(DEFAULT_ROUTING, { lineWidth: 0 }).replace(/\n$/, ''),
    presets: Object.entries(PRESET_DEFINITIONS).map(([key, def]) => ({
      key,
      label: def.label || key
    })),
    entryFields: [
      { key: 'preset', syntax: 'preset: <预设名>', description: '启用整段官方预设，例如 AI、流媒体或游戏平台。' },
      { key: 'service', syntax: 'service: <服务键>', description: '只启用单个服务；可与 to 搭配改道。' },
      { key: 'rule', syntax: 'rule: <Mihomo 规则>', description: '自定义一条原生规则，如 DOMAIN-SUFFIX,example.com 或 geosite:openai；后面用 to 指定目标。' },
      { key: 'to', syntax: 'to: <目标>', description: '可选。改写到指定内置目标、策略组、目录组或节点池；不写则使用该服务/预设的默认目标。' },
      { key: 'direction', syntax: 'direction: split | return', description: '可选。只在指定流量方向生效：split 去程、return 回国。' },
      { key: 'disabled', syntax: 'disabled: true', description: '可选。关闭同键条目（同键靠后条目优先）；用于暂时关闭而不删除写法。' }
    ],
    serviceGroups,
    builtinTargets: [...BUILTIN_TARGETS],
    currentGroups,
    directoryGroups,
    pools: activePools.map(name => `@pool:${name}`),
    examples: [
      { title: '启用整段官方预设', yaml: '- preset: ai' },
      { title: '只启用某个服务', yaml: '- service: netflix' },
      { title: '改到指定目标（策略组 / 目录组）', yaml: `- service: twitter\n  to: ${groupName(GROUP_KEYS.manual)}` },
      { title: '改到节点池（@pool 需加引号）', yaml: `- service: netflix\n  to: '@pool:${POOL_NAMES.lowMulti}'` },
      { title: '自定义域名规则（交给 DIRECT / 代理组）', yaml: '- rule: DOMAIN-SUFFIX,example.com\n  to: DIRECT' },
      { title: '规则集简写（geosite / geoip）', yaml: '- rule: geosite:openai\n  to: chatgpt' },
      { title: '只在某个方向生效', yaml: '- preset: quic\n  direction: split' },
      { title: '关闭同键槽位（同键靠后条目生效）', yaml: '- preset: social\n  disabled: true' }
    ],
    notes: [
      '这里只写 routing 数组本身：每项以 "- " 开头，不要写顶层 routing:。',
      '数组顺序就是优先级，排在前面的规则先匹配；表里出现即生效，没写就没有。',
      '每个条目只能写 preset / service / rule 三选一，可叠加 to、direction、disabled。',
      `to 可写内置目标、当前策略组名、目录组 ref 键或 @pool:池名；@pool: 开头的目标在 YAML 里要用引号包住（例如 to: '@pool:${POOL_NAMES.lowMulti}'）。写错会在校验时定位到 routing[i]。`,
      '至少保留一条 MATCH 兜底（通常保留 { preset: final }）；留空并保存会删除 routing 键，回退默认分流表。'
    ]
  };
}

function summarizeDraft(resolved) {
  const subscriptions = Array.isArray(resolved.subscriptions) ? resolved.subscriptions : [];
  // 静态摘要：仅统计直接写入 subscriptions 的内联节点（远程订阅需要实际拉取，不在预览阶段触网）
  const inlineNodes = subscriptions.filter(sub => (
    sub && typeof sub === 'object' && !sub.url && !sub.uri && (sub.type || sub.server)
  )).length;
  return {
    subscriptions: {
      total: subscriptions.length,
      enabled: subscriptions.filter(sub => sub && sub.enabled !== false).length,
      inline: inlineNodes
    },
    groups: Array.isArray(resolved.groups) ? resolved.groups.length : 0,
    routing: Array.isArray(resolved.routing) ? resolved.routing.length : 0,
    proxies: inlineNodes,
    outputMode: resolved.outputMode || 'config'
  };
}

function peekSavedConfigCache(runtime, savedConfig) {
  const base = {
    draft: false,
    source: 'saved-config',
    label: '当前已保存配置的最近缓存摘要（非草稿构建结果）'
  };
  const cache = runtime?.pipelineRuntime?.cache;
  if (!cache || typeof cache.peek !== 'function') {
    return {
      ...base,
      available: false,
      status: 'unavailable',
      message: '保存后访问 /sub 生成缓存快照后再查看'
    };
  }
  let cacheKey = null;
  try {
    cacheKey = buildProfileCacheKey(savedConfig, {
      profileId: runtime.id,
      mode: savedConfig.outputMode || 'config'
    });
  } catch {
    cacheKey = null;
  }
  if (!cacheKey) {
    return {
      ...base,
      available: false,
      status: 'unavailable',
      message: '当前配置无法计算缓存键；保存后访问 /sub 生成缓存快照'
    };
  }
  const durations = normalizeCacheDurations(savedConfig);
  const peek = cache.peek(cacheKey, durations);
  if (!peek.found || peek.status === 'expired' || peek.status === 'miss') {
    return {
      ...base,
      available: false,
      status: peek.found ? 'expired' : 'miss',
      message: '暂无已保存配置的可用构建快照，保存后访问 /sub 生成'
    };
  }
  const result = peek.result || {};
  const proxies = Array.isArray(result.proxies) ? result.proxies.length : 0;
  const yamlBytes = typeof result.yamlStr === 'string' ? Buffer.byteLength(result.yamlStr, 'utf8') : 0;
  return {
    ...base,
    available: true,
    status: peek.status,
    cachedAt: peek.entryCreatedAt ? new Date(peek.entryCreatedAt).toISOString() : null,
    remainingSec: peek.remainingSec,
    degraded: peek.degraded === true,
    usableSubCount: peek.usableSubCount,
    failedTags: Array.isArray(peek.failedTags) ? peek.failedTags : [],
    staleTags: Array.isArray(peek.staleTags) ? peek.staleTags : [],
    artifact: { proxies, yamlBytes }
  };
}

// ─── Profile 保存：备份 / 临界区 ─────────────────────────────────────────────

async function withProfileLock(ctx, profileId, fn) {
  const state = ensureManageRuntime(ctx);
  const locks = state.profileLocks;
  const previous = locks.get(profileId) || Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.then(() => undefined, () => undefined);
  locks.set(profileId, tail);
  try {
    return await run;
  } finally {
    if (locks.get(profileId) === tail) locks.delete(profileId);
  }
}

function backupProfileConfig(ctx, profileId, rawContent) {
  const historyDir = path.join(getProfilesRoot(ctx.registry.dir), `${profileId}.history`);
  fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  let stamp = String(now);
  let backupPath = path.join(historyDir, `${stamp}.yaml`);
  let seq = 1;
  while (fs.existsSync(backupPath)) {
    stamp = `${now}-${seq}`;
    backupPath = path.join(historyDir, `${stamp}.yaml`);
    seq++;
  }
  atomicWriteFile(backupPath, rawContent, { mode: 0o600 });

  const parseStamp = (name) => {
    const matched = /^(\d+)(?:-(\d+))?\.yaml$/.exec(name);
    return matched ? [Number(matched[1]), Number(matched[2] || 0)] : null;
  };
  const entries = fs.readdirSync(historyDir)
    .map(name => ({ name, stamp: parseStamp(name) }))
    .filter(item => item.stamp !== null)
    .sort((a, b) => (a.stamp[0] - b.stamp[0]) || (a.stamp[1] - b.stamp[1]));
  while (entries.length > MAX_PROFILE_BACKUPS) {
    const oldest = entries.shift();
    try {
      fs.unlinkSync(path.join(historyDir, oldest.name));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return backupPath;
}

function checkCsrf(session, req) {
  const provided = firstHeader(req.headers[CSRF_HEADER]).trim();
  if (!provided) return false;
  return safeStringEqual(provided, session.csrfToken);
}

function normalizePatchBody(value) {
  if (value === undefined) return {};
  if (!isPlainObject(value)) return null;
  return value;
}

// ─── 各端点实现 ──────────────────────────────────────────────────────────────

async function handleLogin(ctx, req, res, settings) {
  const state = ensureManageRuntime(ctx);
  const clientIp = getClientIpForRequest(ctx, req);
  const now = settings.now();
  const secure = isSecureRequest(ctx, req, settings);
  if (!isTransportAllowed(ctx, settings, secure)) {
    sendError(res, 403, [profileError('https-required', 'transport', '非回环部署的 /manage 登录需要 HTTPS 或显式开启 allowInsecureHttp')]);
    return;
  }

  const blocked = loginRateStatus(state, clientIp, settings, now);
  if (blocked.limited) {
    writeAudit(ctx, settings, {
      action: 'login_failed', profileId: null, result: 'rate_limited', ip: clientIp
    });
    sendError(res, 429, [profileError('rate-limited', 'token', '登录尝试过于频繁，请稍后重试')], {
      'Retry-After': String(blocked.retryAfterSec)
    });
    return;
  }

  const body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES, allowEmpty: false });
  if (!body.ok) {
    sendBodyError(res, body);
    return;
  }
  const tokenRaw = isPlainObject(body.value) ? body.value.token : undefined;
  const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
  const hashed = token ? hashToken(token) : '';
  const runtime = hashed ? ctx.tokenIndex.get(hashed) : null;
  const valid = Boolean(token && token.length <= 512 && runtime && !runtime.disabled && runtime.tokenHash === hashed);

  if (!valid) {
    recordLoginFailure(state, clientIp, settings, settings.now());
    writeAudit(ctx, settings, {
      action: 'login_failed',
      profileId: runtime ? runtime.id : null,
      result: 'failed',
      tokenHashPrefix: hashed ? hashed.slice(0, 19) : '',
      ip: clientIp
    });
    ctx.serverLogger.warn(`🛑 /manage 登录失败 <- ${maskIpForLog(clientIp)}`);
    sendError(res, 401, [profileError('invalid-token', 'token', '无效的凭据或账号已停用')]);
    return;
  }

  state.loginFailures.delete(clientIp);
  for (const [sid, existing] of state.sessions) {
    if (existing.profileId === runtime.id) state.sessions.delete(sid);
  }

  const createdAt = settings.now();
  const sid = generateSecret(32);
  const csrfToken = generateSecret(32);
  const session = {
    id: sid,
    profileId: runtime.id,
    runtime,
    tokenHash: runtime.tokenHash,
    csrfToken,
    createdAt,
    lastSeenAt: createdAt,
    expiresAt: Math.min(createdAt + settings.sessionIdleMs, createdAt + settings.sessionAbsoluteMs)
  };
  state.sessions.set(sid, session);
  writeAudit(ctx, settings, {
    action: 'login', profileId: runtime.id, result: 'ok', ip: clientIp
  });
  ctx.serverLogger.info(`🔐 /manage 登录成功：profile「${runtime.id}」<- ${maskIpForLog(clientIp)}`);

  sendJson(res, 200, buildSessionPayload(session, runtime, settings), {
    'Set-Cookie': buildCookie(
      getSessionCookieName(secure),
      sid,
      secure,
      Math.floor(settings.sessionAbsoluteMs / 1000)
    )
  });
}

function handleLogout(ctx, req, res, settings, auth, clientIp) {
  const state = ensureManageRuntime(ctx);
  state.sessions.delete(auth.sid);
  writeAudit(ctx, settings, {
    action: 'logout', profileId: auth.runtime.id, result: 'ok', ip: clientIp
  });
  sendJson(res, 200, { ok: true }, {
    'Set-Cookie': buildClearCookie(getSessionCookieName(auth.secure), auth.secure)
  });
}

function handleGetProfile(ctx, reqUrl, res, settings, auth, clientIp) {
  const reveal = reqUrl.searchParams.get('reveal') === '1';
  let snapshot;
  try {
    snapshot = readProfileSnapshot(ctx, auth.runtime);
  } catch (err) {
    sendEditError(res, err);
    return;
  }
  const config = reveal ? cloneValue(snapshot.config) : maskProfileConfig(snapshot.config);
  const managed = buildManagedValues(snapshot.config, reveal, snapshot.raw);
  if (reveal) {
    writeAudit(ctx, settings, {
      action: 'profile_reveal', profileId: auth.runtime.id, result: 'ok', ip: clientIp
    });
  }
  sendJson(res, 200, {
    ok: true,
    etag: snapshot.etag,
    revealed: reveal,
    profile: {
      id: auth.runtime.id,
      name: auth.runtime.name || auth.runtime.id,
      role: auth.runtime.role || 'user',
      limits: {
        maxConcurrentBuilds: auth.runtime.limits?.maxConcurrentBuilds ?? DEFAULT_PROFILE_LIMITS.maxConcurrentBuilds,
        maxSubscriptions: auth.runtime.limits?.maxSubscriptions ?? DEFAULT_PROFILE_LIMITS.maxSubscriptions
      }
    },
    fields: buildManagedFieldMetadata(),
    redactPlaceholder: PROFILE_REDACT_PLACEHOLDER,
    routingHelp: buildRoutingHelp(snapshot.config),
    config,
    managed
  }, { ETag: snapshot.etag });
}

async function handlePutProfile(ctx, req, res, settings, auth, clientIp) {
  const state = ensureManageRuntime(ctx);
  const rate = consumeWriteRate(state, auth.runtime, clientIp, settings, settings.now());
  if (rate.limited) {
    sendError(res, 429, [profileError('rate-limited', 'request', '保存请求过于频繁，请稍后重试')], {
      'Retry-After': String(rate.retryAfterSec)
    });
    return;
  }

  const ifMatchRaw = firstHeader(req.headers['if-match']).trim();
  if (!ifMatchRaw) {
    sendError(res, 428, [profileError('precondition-required', 'If-Match', '保存必须携带 If-Match（当前配置 ETag）')]);
    return;
  }
  const body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES, allowEmpty: false });
  if (!body.ok) {
    sendBodyError(res, body);
    return;
  }
  const patch = normalizePatchBody(body.value);
  if (!patch) {
    sendError(res, 400, [profileError('invalid-patch', 'patch', 'patch 必须是对象')]);
    return;
  }
  const patchFields = Object.keys(patch);

  try {
    const outcome = await withProfileLock(ctx, auth.runtime.id, async () => {
      const runtime = auth.runtime;
      if (ctx.profiles.get(runtime.id) !== runtime || runtime.disabled || runtime.tokenHash !== auth.session.tokenHash) {
        ensureManageRuntime(ctx).sessions.delete(auth.sid);
        return {
          status: 401,
          payload: toProfileErrorPayload(new ProfileEditError([
            profileError('unauthorized', 'session', '会话已失效，请重新登录')
          ])),
          headers: { 'Set-Cookie': buildClearCookie(getSessionCookieName(auth.secure), auth.secure) }
        };
      }

      let snapshot;
      try {
        snapshot = readProfileSnapshot(ctx, runtime);
      } catch (err) {
        const editError = toProfileEditError(err);
        auditRejected(ctx, settings, runtime, 'profile_save', patchFields, editError.errors, clientIp);
        return {
          status: statusForErrors(editError.errors),
          payload: toProfileErrorPayload(editError)
        };
      }

      if (ifMatchRaw !== snapshot.etag) {
        writeAudit(ctx, settings, {
          action: 'profile_save', profileId: runtime.id, result: 'conflict', fields: patchFields.slice(0, 50), ip: clientIp
        });
        return {
          status: 409,
          payload: {
            ok: false,
            errors: [profileError('etag-mismatch', 'If-Match', '配置已被其他会话更新，请重新加载后再保存')],
            etag: snapshot.etag
          },
          headers: { ETag: snapshot.etag }
        };
      }

      let patched;
      try {
        patched = patchProfileConfigDocument(snapshot.raw, patch);
      } catch (err) {
        const editError = toProfileEditError(err);
        auditRejected(ctx, settings, runtime, 'profile_save', patchFields, editError.errors, clientIp);
        return {
          status: statusForErrors(editError.errors),
          payload: toProfileErrorPayload(editError)
        };
      }

      try {
        validateProfileDraft(patched.config, {
          maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
        });
      } catch (err) {
        const editError = toProfileEditError(err);
        auditRejected(ctx, settings, runtime, 'profile_save', patchFields, editError.errors, clientIp);
        return {
          status: statusForErrors(editError.errors),
          payload: toProfileErrorPayload(editError)
        };
      }

      if (Buffer.byteLength(patched.text, 'utf8') > MAX_PROFILE_CONFIG_BYTES) {
        const errors = [profileError('config-too-large', 'config', `配置文件超过大小上限 ${MAX_PROFILE_CONFIG_BYTES} 字节`)];
        auditRejected(ctx, settings, runtime, 'profile_save', patchFields, errors, clientIp);
        return { status: 413, payload: { ok: false, errors } };
      }

      const changed = patched.text !== snapshot.raw;
      let newEtag = snapshot.etag;
      if (changed) {
        const backupPath = backupProfileConfig(ctx, runtime.id, snapshot.raw);
        atomicWriteFile(runtime.configPath, patched.text, { mode: 0o600 });
        const statAfter = fs.statSync(runtime.configPath);
        newEtag = computeEtag(Buffer.from(patched.text, 'utf8'));
        runtime.configState.localConfig = patched.config;
        runtime.configState.lastConfigMtime = statAfter.mtimeMs;
        runtime.configState.lastConfigSignature = getFileSignature(statAfter);
        runtime.configState.loadError = null;
        ctx.serverLogger.info(
          `💾 /manage 已保存 profile「${runtime.id}」：${patchFields.join(', ') || '(no-op)'}（备份 ${path.basename(backupPath)}）`
        );
      }
      writeAudit(ctx, settings, {
        action: 'profile_save',
        profileId: runtime.id,
        result: 'ok',
        changed,
        fields: patchFields.slice(0, 50),
        ip: clientIp
      });
      return {
        status: 200,
        payload: { ok: true, etag: newEtag, changed, fields: patchFields },
        headers: { ETag: newEtag }
      };
    });
    sendJson(res, outcome.status, outcome.payload, outcome.headers || {});
  } catch (err) {
    ctx.serverLogger.error(`❌ /manage 保存 profile「${auth.runtime.id}」失败：${err.message}`);
    auditRejected(ctx, settings, auth.runtime, 'profile_save', patchFields, [
      profileError('save-failed', 'config', '保存失败')
    ], clientIp);
    sendError(res, 500, [profileError('save-failed', 'config', '保存失败，请稍后重试')]);
  }
}

async function handlePreviewProfile(ctx, req, res, settings, auth) {
  const state = ensureManageRuntime(ctx);
  const clientIp = getClientIpForRequest(ctx, req);
  const rate = consumeWriteRate(state, auth.runtime, clientIp, settings, settings.now());
  if (rate.limited) {
    sendError(res, 429, [profileError('rate-limited', 'request', '预览请求过于频繁，请稍后重试')], {
      'Retry-After': String(rate.retryAfterSec)
    });
    return;
  }

  const body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES, allowEmpty: true });
  if (!body.ok) {
    sendBodyError(res, body);
    return;
  }
  const patch = normalizePatchBody(body.value);
  if (!patch) {
    sendError(res, 400, [profileError('invalid-patch', 'patch', 'patch 必须是对象')]);
    return;
  }

  const runtime = auth.runtime;
  let snapshot;
  try {
    snapshot = readProfileSnapshot(ctx, runtime);
  } catch (err) {
    sendEditError(res, err);
    return;
  }

  let patched;
  try {
    patched = patchProfileConfigDocument(snapshot.raw, patch);
  } catch (err) {
    sendEditError(res, err);
    return;
  }

  let resolved;
  try {
    resolved = validateProfileDraft(patched.config, {
      maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
    });
  } catch (err) {
    sendEditError(res, err);
    return;
  }

  if (Buffer.byteLength(patched.text, 'utf8') > MAX_PROFILE_CONFIG_BYTES) {
    sendError(res, 413, [profileError('config-too-large', 'config', `配置文件超过大小上限 ${MAX_PROFILE_CONFIG_BYTES} 字节`)]);
    return;
  }

  sendJson(res, 200, {
    ok: true,
    valid: true,
    errors: [],
    warnings: [],
    etag: snapshot.etag,
    fields: Object.keys(patch),
    summary: summarizeDraft(resolved),
    savedCache: peekSavedConfigCache(runtime, snapshot.config)
  });
}

function handleProfileHealth(ctx, res, auth) {
  const runtime = auth.runtime;
  const cfg = (runtime.configState && runtime.configState.localConfig) || {};
  const enabledSubs = Array.isArray(cfg.subscriptions)
    ? cfg.subscriptions.filter(sub => sub && sub.enabled !== false).length
    : 0;
  const health = runtime.buildHealth || {};
  const cache = runtime.pipelineRuntime
    ? getProfileCacheStats(runtime.pipelineRuntime.cache)
    : { hits: 0, misses: 0, lookups: 0, hitRate: 0, size: 0, maxEntries: 0 };
  sendJson(res, 200, {
    ok: true,
    profile: {
      id: runtime.id,
      name: runtime.name || runtime.id,
      role: runtime.role || 'user'
    },
    health: {
      id: runtime.id,
      name: runtime.name || runtime.id,
      role: runtime.role || 'user',
      disabled: runtime.disabled === true,
      activeBuilds: runtime.activeBuilds || 0,
      limits: {
        maxConcurrentBuilds: runtime.limits?.maxConcurrentBuilds ?? DEFAULT_PROFILE_LIMITS.maxConcurrentBuilds,
        maxSubscriptions: runtime.limits?.maxSubscriptions ?? DEFAULT_PROFILE_LIMITS.maxSubscriptions
      },
      config: {
        loaded: !runtime.configState?.loadError
      },
      subscriptions: {
        enabled: enabledSubs,
        lastBuildAt: health.lastBuildAt ? new Date(health.lastBuildAt).toISOString() : null,
        lastBuildOk: health.lastBuildOk === true,
        degraded: health.degraded === true,
        usableSubCount: health.usableSubCount || 0,
        failedSubCount: health.failedSubCount || 0,
        staleSubCount: health.staleSubCount || 0,
        hasFailedSub: health.hasFailedSub === true,
        hasTerminalFailure: health.hasTerminalFailure === true
      },
      cache
    }
  });
}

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
