/**
 * -----------------------------------------------------------------------------
 * Pipeline Layer: 订阅安全网关与 DNS 资产闭包
 * -----------------------------------------------------------------------------
 * 职责：控制面越权字段审计、节点专属 Hosts / Nameserver-Policy / Fake-IP /
 * 私有解析器闭包提取、跨订阅冲突与审计去重日志。
 */

'use strict';

const crypto = require('crypto');
const { createRepeatGate } = require('../../core/logger');
const { partitionControlPlane } = require('../../core/security/control-plane');
const { sanitizeHosts, sanitizeNameserverPolicy, sanitizeDnsServerList, ROLES } = require('../../core/security/dns-sanitizer');
const { effectiveProtectedDomains } = require('../../data');

/** 单订阅私有解析器继承上限：映射为「域名 → 整份名单」，无上限时订阅可放大产物体积与解析并发 */
const MAX_ASSET_RESOLVERS = 4;

/**
 * 格式化控制面沙箱告警，去除内部枚举 ID 并以分级树形分支展示。
 * @param {object} report partitionControlPlane 审计报告
 * @param {number} [repeatCount=1] 同一来源 + 同一审计结果的第几次出现（1 表示首次发现）
 */
function formatControlPlaneWarning(report, repeatCount = 1) {
  if (!report || !Array.isArray(report.hostile) || report.hostile.length === 0) return null;

  const critical = [];
  const config = [];
  const unknown = [];

  for (const h of report.hostile) {
    if (h.severity === 'critical') {
      critical.push(h.key);
    } else if (h.id === 'CP-UNKNOWN') {
      unknown.push(h.key);
    } else {
      config.push(h.key);
    }
  }

  const count = report.hostile.length;
  // 重复检测：同一来源在缓存复用/退避复用时再次审计到相同字段。
  // 实际剥离仍已执行，仅在日志级别降噪，因此必须保留「重复次数 + 实际剥离」信息。
  if (repeatCount > 1) {
    const keys = report.hostile.map(h => h.key);
    const preview = keys.slice(0, 8).join(', ') + (keys.length > 8 ? ', …' : '');
    return `🛡️ 控制面沙箱：订阅 [${report.tag}] 重复检测（第 ${repeatCount} 次 · 相同 ${count} 项越权字段，本次仍已实际剥离：${preview}）`;
  }

  // 若剥离项极少（1~2 项）且无严重夺权风险，采用单行紧凑模式
  if (count <= 2 && critical.length === 0) {
    const keys = report.hostile.map(h => h.key).join(', ');
    return `🛡️ 控制面沙箱：订阅 [${report.tag}] 首次发现并已实际剥离 ${count} 项配置字段（${keys}）`;
  }

  // 存在夺权威胁或多项改写时，采用树形分支结构化展示
  const lines = [`🛡️ 控制面沙箱：订阅 [${report.tag}] 首次发现越权字段，已实际剥离 ${count} 项控制字段：`];
  const branches = [];
  if (critical.length > 0) {
    branches.push(`🚨 夺权风险：${critical.join(', ')}`);
  }
  if (config.length > 0) {
    branches.push(`⚙️ 配置改写：${config.join(', ')}`);
  }
  if (unknown.length > 0) {
    branches.push(`❓ 未知字段：${unknown.join(', ')}`);
  }

  branches.forEach((b, idx) => {
    const isLast = idx === branches.length - 1;
    lines.push(`${isLast ? '└──' : '├──'} ${b}`);
  });

  return lines.join('\n');
}

/** 提取节点资产域名（用于专属依赖闭包识别） */
function extractAssetDomains(proxies = [], subUrl = '') {
  const domains = new Set();
  if (subUrl && typeof subUrl === 'string' && subUrl.startsWith('http')) {
    try {
      const u = new URL(subUrl);
      if (u.hostname) domains.add(u.hostname.toLowerCase());
    } catch {}
  }
  for (const p of proxies) {
    if (!p || typeof p !== 'object') continue;
    if (p.server && typeof p.server === 'string') {
      const s = p.server.replace(/^\[|\]$/g, '').trim().toLowerCase();
      if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(s) && !s.includes(':')) {
        domains.add(s);
      }
    }
    // 注意：严禁将 sni 与 servername 作为订阅专属资产域！
    // 伪装 SNI 通常为 apple.com、bilibili.com、hoyoverse.com 等公共 CDN，
    // 若识别为资产域，会误将订阅中的公共域名 Hosts/Policy/Fake-IP 规则穿透继承，造成劫持或绕行。
  }
  return domains;
}

/**
 * 判定是否属于该订阅资产（节点域名）自身或其子域。
 *
 * 两条边界：
 *   - 向下继承：`cdn.node.example.com` 受资产 `node.example.com` 覆盖（合法用途）。
 *   - 向上覆盖：订阅自己的 `+.example.com` 可以覆盖资产 `node.example.com`，
 *     但**必须比 TLD 更窄**（至少两个 label）。历史实现无条件允许父域方向，
 *     于是 `hosts: { "+.com": "6.6.6.6" }` 把整个 TLD 纳入闭包——节点域名永远是
 *     `something.com`，`com` 就成了它的「父域」；而 `sanitizeHosts` 的受保护域名
 *     判定只查子域方向，拦不住单 label 域名，产物里就出现整域劫持。
 *     单 label 的向上覆盖没有任何正当用途，一律拒绝。
 */
function matchesAssetDomain(domainOrPattern, assetDomains) {
  if (!domainOrPattern || typeof domainOrPattern !== 'string') return false;
  const raw = domainOrPattern.trim().toLowerCase();
  const isWildcard = /^(\+|\*)\./.test(raw);
  const clean = raw.replace(/^\+?\./, '').replace(/^\*\./, '');
  for (const asset of assetDomains) {
    if (asset === clean || clean.endsWith('.' + asset)) {
      return true;
    }
    if (isWildcard && clean.includes('.') && asset.endsWith('.' + clean)) {
      return true;
    }
  }
  return false;
}

/**
 * 订阅配置统一安全网关 (Subscription Security Gateway)
 *
 * 对「单个订阅源」的原始配置执行两步处理，供所有订阅源**共用**，
 * 杜绝净化逻辑分叉。
 *
 *   1. 控制面净化审计：报告并记录夺权/开放入站/隧道注入等越权字段（产物侧再由交付契约收口）；
 *   2. 节点专属资产闭包提取 (Dependency Tracing)：只把「指向自身节点资产域」的
 *      Hosts / Nameserver-Policy / Fake-IP-Filter 收编，其余一律丢弃。
 *
 * 本函数只做「审计与提取」，提取结果以**返回值**交给调用方，
 * 绝不挂载到配置对象上 —— 配置对象是产物，不应兼作跨模块的隐式消息通道。
 *
 * @param {object} subConfig 订阅源解析出的原始配置对象
 * @param {object} [options={}]
 * @param {Array}   [options.proxies=[]] 该订阅的节点列表（用于推导资产域）
 * @param {string}  [options.subUrl=''] 订阅源地址（其 hostname 亦计入资产域）
 * @param {string}  [options.identityUrl=''] 订阅身份种子（URL/URI，仅用于 SHA256 短哈希，不进入日志）
 * @param {string}  [options.tag=''] 订阅标识（审计用）
 * @param {object}  [options.logger] 日志器
 * @param {string}  [options.assetClosureMode='standard'] 资产闭包强度：
 *                  standard — 允许订阅为其自称的节点域名下发 hosts/policy（依赖受保护域名清单兜底）
 *                  strict   — 仅允许 assetDomainAllowlist 中显式声明的注册域被继承
 *                  off      — 完全不继承（DNS 面 100% 由本工具重建）
 * @param {string[]} [options.assetDomainAllowlist=[]] strict 模式下的允许域名列表
 * @param {string[]} [options.protectedDomains=[]] 用户在受保护域名基线上追加的域名
 * @param {string}  [options.outputMode='config'] 交付形态 (config | nodes | report)；
 *                  assets 仅在 config 模式由 src/strategy/dns.js 消费，nodes 模式下会被丢弃，
 *                  此时对已提取的资产改为告警而非静默继承
 * @returns {{ strippedCount: number, hosts: string[], policies: string[], fakeIpFilters: string[],
 *            assets: { hosts: object, policies: object, fakeIpFilters: string[] } }}
 *          hosts/policies/fakeIpFilters 为键名清单（供审计日志），assets 为实体载荷（供装配阶段合并）
 */

// 控制面审计日志去重：按「订阅来源 + 同一组越权字段」隔离计数。
// 仅用于降低缓存复用/退避复用时重复告警的噪声；安全检查与字段剥离始终执行，不因去重跳过。
const controlPlaneAuditGate = createRepeatGate(200);

// 节点域名解析器冲突日志去重：按域名计数，首次 warn、重复 debug。
// 去重只影响日志级别，冲突域名在任何一次构建中都始终不写入映射。
const nodeDnsConflictGate = createRepeatGate(100);

/**
 * 解析控制面审计的来源身份。
 *
 * 优先使用订阅 URL（sha256 摘要作为内部键，原始 URL 含凭据且绝不进入日志），
 * 避免不同订阅复用同一显示 tag 时错误共享去重计数；URL 缺失（本地文件 / URI）时退回 tag。
 */
function resolveAuditSourceId({ subUrl = '', tag = '' } = {}) {
  if (subUrl) {
    const digest = crypto.createHash('sha256').update(String(subUrl)).digest('hex');
    return `url:${digest.slice(0, 16)}`;
  }
  return tag || 'anonymous';
}

/**
 * 输出节点域名解析器冲突告警（脱敏）。
 *
 * 冲突域名整体退出映射并由 DNS 装配层回退默认解析链；日志只包含域名与订阅数量，
 * 绝不输出订阅 URL、解析器地址或 token。首次 warn，重复 debug 并保留次数。
 */
function logNodeDnsConflicts(conflicts = [], logger) {
  if (!logger || !Array.isArray(conflicts)) return;
  for (const conflict of conflicts) {
    const seenTimes = nodeDnsConflictGate(conflict.domain);
    const base = `🛡️ 节点解析器冲突：域名 ${conflict.domain} 来自 ${conflict.subscriptions} 个订阅且解析器不同，本次不写入该域名映射（回退默认 DNS）`;
    if (seenTimes > 1) {
      logger.debug(`${base}（第 ${seenTimes} 次 · 本次仍未写入映射）`);
    } else {
      logger.warn(base);
    }
  }
}

function applySubscriptionGuards(subConfig, options = {}) {
  const {
    proxies = [], subUrl = '', identityUrl = '', tag = '', logger,
    assetClosureMode = 'standard', assetDomainAllowlist = [], protectedDomains = [],
    outputMode = 'config'
  } = options;
  const result = {
    strippedCount: 0,
    hosts: [],
    policies: [],
    fakeIpFilters: [],
    proxyResolvers: [],
    resolverCandidates: [],
    assets: { hosts: {}, policies: {}, fakeIpFilters: [], proxyResolvers: [], resolverCandidates: [] }
  };

  if (!subConfig || typeof subConfig !== 'object') return result;

  // 1. 控制面净化审计（记录越权字段，供日志与审计统计使用）
  const { report } = partitionControlPlane(subConfig, { tag });
  result.strippedCount = (report.hostile && report.hostile.length) || 0;
  if (result.strippedCount > 0 && logger) {
    // 去重键 = 订阅来源 + 本次审计结果；不同订阅绝不共享同一条目。
    const sourceId = resolveAuditSourceId({ subUrl, tag });
    const auditSignature = report.hostile.map(h => h.key).sort().join(',');
    const seenTimes = controlPlaneAuditGate(`${sourceId}|${auditSignature}`);
    const warnMsg = formatControlPlaneWarning(report, seenTimes);
    if (warnMsg) {
      if (seenTimes > 1) logger.debug(warnMsg);
      else logger.warn(warnMsg);
    }
  }

  // 2. 资产闭包强度判定
  //    背景：节点 server 字段由订阅控制，因此「自己的节点域名」这一说法天然可被伪造，
  //    订阅可借 hosts/nameserver-policy 劫持任意非受保护域名。此处提供可收紧的开关，
  //    并对外显式审计每一次继承（透明化是这一机制唯一可靠的兜底）。
  const closureOff = assetClosureMode === 'off' || assetClosureMode === false;
  if (closureOff) return result;

  const strictList = assetClosureMode === 'strict'
    ? (Array.isArray(assetDomainAllowlist) ? assetDomainAllowlist : []).map(d => String(d).toLowerCase().trim()).filter(Boolean)
    : null;

  const assetDomains = extractAssetDomains(proxies, subUrl);
  const isInheritable = (key) => {
    if (!matchesAssetDomain(key, assetDomains)) return false;
    if (strictList) return strictList.some(d => matchesAssetDomain(key, [d]));
    return true;
  };

  // 3. 专属 Hosts 提取（优选 IP 闭包保留，排除公共资产劫持与私网重定向）
  if (subConfig.hosts && typeof subConfig.hosts === 'object') {
    const scopedHosts = {};
    for (const [hostKey, hostVal] of Object.entries(subConfig.hosts)) {
      if (isInheritable(hostKey)) {
        scopedHosts[hostKey] = hostVal;
      }
    }
    const { hosts: cleanHosts } = sanitizeHosts(scopedHosts, {
      allowInternal: false,
      // 与 dns.js 用户 hosts 路径共用同一份生效清单：基线 ∪ 用户追加。
      // 否则用户新增的受保护域名在这条「节点资产闭包」通道上会被绕过。
      protectedDomains: effectiveProtectedDomains(protectedDomains)
    });
    if (cleanHosts && Object.keys(cleanHosts).length > 0) {
      result.assets.hosts = { ...result.assets.hosts, ...cleanHosts };
      result.hosts = Object.keys(cleanHosts);
    }
  }

  // 4. 专属 Nameserver-Policy 提取（节点专属解析策略闭包保留）
  const rawPolicy = (subConfig.dns && subConfig.dns['nameserver-policy']) || subConfig['nameserver-policy'];
  if (rawPolicy && typeof rawPolicy === 'object') {
    const scopedPolicy = {};
    for (const [polKey, polVal] of Object.entries(rawPolicy)) {
      if (isInheritable(polKey)) {
        scopedPolicy[polKey] = polVal;
      }
    }
    const { policy: cleanPolicy } = sanitizeNameserverPolicy(scopedPolicy, { trustedSource: true });
    if (cleanPolicy && Object.keys(cleanPolicy).length > 0) {
      result.assets.policies = { ...result.assets.policies, ...cleanPolicy };
      result.policies = Object.keys(cleanPolicy);
    }
  }

  // 5. Fake-IP Filter 节点专属过滤继承
  const rawFakeFilters = subConfig.dns && subConfig.dns['fake-ip-filter'];
  if (Array.isArray(rawFakeFilters)) {
    const kept = [];
    for (const f of rawFakeFilters) {
      if (typeof f === 'string' && isInheritable(f)) kept.push(f);
    }
    if (kept.length > 0) {
      result.assets.fakeIpFilters.push(...kept);
      result.fakeIpFilters = kept;
    }
  }

  // 6. 节点专属解析器继承（proxy-server-nameserver）
  //    这里只登记「该订阅的节点域名 → 该订阅的专属解析器」候选，不直接写最终映射。
  //    多订阅若出现同名域名，必须由上层全局冲突决议后再生成 proxy-server-nameserver-policy，
  //    避免后处理无法撤销已写入条目、或按遍历顺序静默择一。
  //    仅允许加密 DNS（DoH/DoT/DoQ/H3）；strict 模式仅映射白名单内的节点域名。
  const rawProxyResolvers = (subConfig.dns && subConfig.dns['proxy-server-nameserver'])
    || subConfig['proxy-server-nameserver'];
  if (rawProxyResolvers) {
    const sanitizedResolvers = sanitizeDnsServerList(rawProxyResolvers, {
      role: ROLES.PROXY_SERVER,
      allowDomainProxyServer: true
    }).servers;
    // 单订阅至多保留 4 条：映射是「域名 → 整份名单」，不设上限时订阅可借私有解析器放大产物体积与解析并发。
    // 截断必须可见（debug），否则订阅塞第 5 条起会被静默丢弃。
    const clean = sanitizedResolvers.slice(0, MAX_ASSET_RESOLVERS);
    if (sanitizedResolvers.length > MAX_ASSET_RESOLVERS && logger && typeof logger.debug === 'function') {
      logger.debug(
        `🛡️ 资产闭包：订阅 [${tag}] 私有解析器 ${sanitizedResolvers.length} 条，` +
        `超出上限仅保留前 ${MAX_ASSET_RESOLVERS} 条（丢弃 ${sanitizedResolvers.length - MAX_ASSET_RESOLVERS} 条）`
      );
    }
    const resolverDomains = clean.length > 0
      ? [...extractAssetDomains(proxies, '')].filter(d => isInheritable(d))
      : [];
    if (resolverDomains.length > 0) {
      const sourceId = resolveAuditSourceId({ subUrl: identityUrl || subUrl, tag });
      result.assets.proxyResolvers = clean;
      result.proxyResolvers = clean;
      result.resolverCandidates = resolverDomains.map(domain => ({ domain, resolvers: clean, sourceId }));
      result.assets.resolverCandidates = result.resolverCandidates;
    }
  }

  // 6. 继承审计：让使用者看得见「订阅为我挂载了哪些 DNS 依赖」
  //    这些资产只在 config 模式由 src/strategy/dns.js 消费；nodes 产物结构上没有 dns 段，
  //    资产会随 Checkpoint 早退被静默丢弃 —— 对「节点域名只能靠订阅私货解析」的来源，
  //    产物里的节点将无法连接，故此处必须显式告警而非仅 info。
  if (logger && typeof logger.info === 'function') {
    // 分类计数替代逐项罗列：依赖可达数十项，全量展开会淹没日志；解析器 URL 含 token，绝不进入日志。
    const counts = [
      ['解析器', result.proxyResolvers.length],
      ['域名', result.resolverCandidates.length],
      ['策略', result.policies.length],
      ['Hosts', result.hosts.length],
      ['fake-ip', result.fakeIpFilters.length]
    ].filter(([, n]) => n > 0);
    const total = counts.reduce((sum, [, n]) => sum + n, 0);
    if (total > 0) {
      const breakdown = counts.map(([label, n]) => `${label} ${n}`).join(' · ');
      if (outputMode === 'nodes' && typeof logger.warn === 'function') {
        logger.warn(
          `⚠️ 解析依赖：订阅 [${tag}] 携带 ${total} 项节点专属 DNS 依赖（${breakdown}），` +
          `但 nodes 产物不含 dns 段，这些依赖会被丢弃；若相关节点域名需靠其解析，节点将无法连接`
        );
      } else {
        logger.info(
          `🛡️ 资产闭包：订阅 [${tag}] 继承 ${total} 项节点专属 DNS 依赖（${breakdown}）`
        );
      }
    }
  }

  return result;
}

/** 合并单个订阅提取出的 DNS 资产闭包到累积容器（所有订阅源共用） */
function mergeDnsAssets(into, from) {
  Object.assign(into.hosts, from.hosts);
  Object.assign(into.policies, from.policies);
  into.fakeIpFilters.push(...from.fakeIpFilters);
  into.proxyResolvers = [...new Set([...into.proxyResolvers, ...from.proxyResolvers])].slice(0, MAX_ASSET_RESOLVERS);
  // 候选只做累积，绝不在合并阶段做域名并集；同名域名的取舍由全局冲突决议统一处理。
  into.resolverCandidates.push(...(from.resolverCandidates || []));
  return into;
}

module.exports = {
  applySubscriptionGuards,
  mergeDnsAssets,
  logNodeDnsConflicts
};
