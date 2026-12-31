/**
 * -----------------------------------------------------------------------------
 * Target: HTTP 服务请求基础工具
 * -----------------------------------------------------------------------------
 * 职责：响应头编码、缓存状态映射、客户端 IP / 反代信任边界、请求 Host 白名单与缓存键收敛。
 */

'use strict';

const crypto = require('crypto');
const net = require('net');
const { normalizeSubDomains, isTrustedProxy } = require('../../infra/ip');

/**
 * 把订阅标识编码为安全的响应头值。
 * 标识来自用户配置，可能含非 ASCII / 逗号 / 换行；统一 URI 编码后再拼接，
 * 既避免非法请求头导致 http 抛错，也避免分隔符注入。
 */
function encodeDeliveryTags(tags) {
  const encoded = Array.from(new Set(
    (Array.isArray(tags) ? tags : [])
      .filter(t => typeof t === 'string' && t.trim())
      .map(t => encodeURIComponent(t.trim()))
  ));
  const result = [];
  let length = 0;
  for (const tag of encoded) {
    const nextLen = length + (result.length > 0 ? 1 : 0) + tag.length;
    if (nextLen > 256) break;
    result.push(tag);
    length = nextLen;
  }
  return result.join(',');
}

/** 回环地址判定（仅这些地址可视为「本机可信接入」） */
function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || h.startsWith('127.');
}

/** 恒定时间字符串比较，避免 Token 被逐字节时序探测 */
function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ab.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

/**
 * 将引擎通知的缓存状态归一化为标准的 HTTP X-Cache 响应头值
 * @param {string} status 引擎通知的状态 (fresh | stale | miss | force | bypass)
 * @returns {string} HTTP X-Cache 响应头取值
 */
function mapCacheStatusToHeader(status) {
  switch (status) {
    case 'fresh': return 'HIT';
    case 'stale': return 'STALE';
    case 'miss':  return 'MISS';
    case 'force':
    case 'bypass':
    default:
      return 'BYPASS';
  }
}

/** 提取客户端真实 IP（优先读取反向代理投递的 X-Forwarded-For / X-Real-IP） */
function getClientIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  const realIp = req.headers && req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  const raw = req.socket?.remoteAddress || '';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  return raw || '127.0.0.1';
}

/** 归一化 socket 地址/IP 片段：仅接受合法 IP，丢弃 "unknown" 等无效值 */
function normalizeSocketAddress(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const mapped = text.startsWith('::ffff:') ? text.slice(7) : text;
  return net.isIP(mapped) ? mapped : '';
}

/**
 * 解析请求的真实来源 IP（带反代信任边界）。
 *
 * X-Forwarded-For / X-Real-IP 属于客户端可伪造的头，只有当「直连 socket 地址」本身
 * 命中 trustedProxies 时才会被采信；否则一律使用直连地址，避免日志与后续限流被伪造。
 * 采信时从右向左跳过受信代理，返回第一个不可信地址（即最接近真实客户端的节点）。
 *
 * @param {object} req
 * @param {string[]} [trustedProxies] 已归一化的受信代理规则（见 normalizeProxyRules）
 * @returns {string}
 */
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

/** 提取客户端请求的目标 Host（仅依据经过反向代理绑定的标准 Host 请求头，防止外部通过 X-Forwarded-Host 伪造投毒） */
function getRequestHost(req) {
  const host = req.headers && req.headers['host'];
  if (typeof host === 'string' && host.trim()) {
    return host.trim();
  }
  return null;
}

/** 通配规则（`*.` / `+.`）按 DOMAIN-SUFFIX 语义匹配：含裸域与任意级子域 */
function hostMatchesAllowedHost(host, rule) {
  if (!host || !rule) return false;
  const h = String(host).trim().toLowerCase();
  const r = String(rule).trim().toLowerCase();
  if (!h || !r) return false;
  if (r.startsWith('*.') || r.startsWith('+.')) {
    const suffix = r.slice(2);
    return h === suffix || h.endsWith(`.${suffix}`);
  }
  return h === r;
}

/** 判定单个主机名是否命中白名单 */
function isHostAllowed(host, allowedHosts) {
  return Array.isArray(allowedHosts) && allowedHosts.some(rule => hostMatchesAllowedHost(host, rule));
}

 /**
 * 解析本次请求可信的 Host 派生 subDomain。
 *
 * 信任层级（从高到低）：
 *   1. 配置了 allowedHosts → 仅命中白名单的 Host；
 *   2. 已通过 authToken 鉴权 → 请求方是持票人，允许自动嗅探 Host（保持原有直连规则自适应）；
 *   3. 监听回环地址 → 本机请求视为可信；
 *   4. 其余（非回环监听 + 未鉴权）→ 一律忽略，fail-closed 防缓存投毒。
 *
 * @param {object} params
 * @param {string|null} params.rawHost 原始 Host 请求头
 * @param {string[]} [params.allowedHosts] 已归一化的白名单规则
 * @param {boolean} [params.boundLoopback] 服务是否监听回环地址
 * @param {boolean} [params.authenticated] 本次请求是否已通过 authToken 鉴权
 * @returns {{ hosts: string[], rejected: string[], reason: string|null }}
 *   reason='not-allowed' 表示命中白名单拒绝；'untrusted-host' 表示非回环监听且请求未鉴权、未配置白名单
 */
function resolveRequestHosts({ rawHost, allowedHosts = [], boundLoopback = true, authenticated = false }) {
  const candidates = normalizeSubDomains(rawHost).sort();
  if (candidates.length === 0) return { hosts: [], rejected: [], reason: null };
  if (allowedHosts.length > 0) {
    const hosts = candidates.filter(h => isHostAllowed(h, allowedHosts));
    const rejected = candidates.filter(h => !isHostAllowed(h, allowedHosts));
    return { hosts, rejected, reason: rejected.length > 0 ? 'not-allowed' : null };
  }
  if (!boundLoopback && !authenticated) {
    return { hosts: [], rejected: candidates, reason: 'untrusted-host' };
  }
  return { hosts: candidates, rejected: [], reason: null };
}

module.exports = {
  encodeDeliveryTags,
  isLoopbackHost,
  safeTokenEqual,
  mapCacheStatusToHeader,
  getClientIp,
  normalizeSocketAddress,
  resolveClientIp,
  getRequestHost,
  hostMatchesAllowedHost,
  isHostAllowed,
  resolveRequestHosts
};
