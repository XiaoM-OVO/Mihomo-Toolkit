/**
 * Target /manage: HTTP 响应、Cookie、请求体与客户端地址工具
 */

'use strict';

const net = require('net');
const crypto = require('crypto');
const {
  ProfileEditError,
  profileError,
  toProfileEditError,
  toProfileErrorPayload
} = require('../../config/profiles');
const { normalizeProxyRules, isTrustedProxy } = require('../../infra/ip');
const { MANAGE_CSP, MAX_BODY_BYTES } = require('./constants');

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

module.exports = {
  isPlainObject,
  cloneValue,
  firstHeader,
  safeStringEqual,
  generateSecret,
  positiveNumber,
  envBool,
  normalizeSocketAddress,
  resolveClientIp,
  getClientIpForRequest,
  baseHeaders,
  sendJson,
  sendText,
  sendError,
  statusForErrors,
  sendEditError,
  parseCookies,
  buildCookie,
  buildClearCookie,
  readJsonBody,
  sendBodyError
};
