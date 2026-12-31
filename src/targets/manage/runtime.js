/**
 * Target /manage: 会话状态、同源/CSRF、限速与审计运行时
 */

'use strict';

const {
  appendAuditLog,
  DEFAULT_PROFILE_LIMITS,
  AUDIT_LOG_MAX_BYTES,
  AUDIT_LOG_KEEP_ROTATIONS
} = require('../../config/profiles');
const { normalizeProxyRules, isTrustedProxy } = require('../../infra/ip');
const {
  SESSION_COOKIE_INSECURE,
  SESSION_COOKIE_SECURE,
  CSRF_HEADER,
  SESSION_IDLE_MS,
  SESSION_ABSOLUTE_MS,
  LOGIN_FAIL_MAX,
  LOGIN_WINDOW_MS,
  WRITE_LIMIT,
  WRITE_WINDOW_MS
} = require('./constants');
const {
  isPlainObject,
  firstHeader,
  safeStringEqual,
  positiveNumber,
  envBool,
  normalizeSocketAddress,
  parseCookies
} = require('./http');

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

module.exports = {
  ensureManageRuntime,
  getManageSettings,
  isSecureRequest,
  isTransportAllowed,
  getSessionCookieName,
  writeAudit,
  auditRejected,
  loginRateStatus,
  recordLoginFailure,
  consumeWriteRate,
  checkSameOrigin,
  resolveSession,
  buildSessionPayload,
  checkCsrf,
  normalizePatchBody
};
