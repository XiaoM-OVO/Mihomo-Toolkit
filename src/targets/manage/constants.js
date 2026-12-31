/**
 * Target /manage: 会话、限速、请求体与安全响应头常量
 */

'use strict';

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

module.exports = {
  SESSION_COOKIE_INSECURE,
  SESSION_COOKIE_SECURE,
  CSRF_HEADER,
  SESSION_IDLE_MS,
  SESSION_ABSOLUTE_MS,
  LOGIN_FAIL_MAX,
  LOGIN_WINDOW_MS,
  WRITE_LIMIT,
  WRITE_WINDOW_MS,
  MAX_BODY_BYTES,
  MAX_PROFILE_CONFIG_BYTES,
  MAX_PROFILE_BACKUPS,
  MANAGE_CSP
};
