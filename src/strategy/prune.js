/**
 * DAG 级联空组清理与拓扑环路破除机制
 *
 * 基于汇点反向可达性推导 (Sink-to-Source Reverse Reachability) 与三色标记 DFS 破环，
 * 递归剔除无可用节点的策略组，切断循环依赖，级联清理关联的分流规则及孤儿 Rule-Providers，
 * 避免 Mihomo 内核因引用不存在的策略组或循环依赖 (circular reference) 而启动崩溃。
 */

const { SKELETON_EXEMPT_GROUPS, effectiveExemptGroups } = require('../data');
const { stripGroupDecoration } = require('./presentation');
const { ruleTargetOf } = require('./routing');
const { createTargetRegistry } = require('./target-registry');

const DEFAULT_EXEMPT_GROUPS = [...SKELETON_EXEMPT_GROUPS];
// 能够证明策略组具备真实代理能力或安全拦截动作的终点（纯 DIRECT 无法证明具备代理能力）
const PRODUCTIVE_BUILTIN_SINKS = new Set(['GLOBAL', 'REJECT', 'REJECT-DROP', 'COMPATIBLE', 'PASS']);
const MAX_DFS_DEPTH = 1000;

// 三色标记：未访问 / 递归栈中 / 已完成
const DFS_UNVISITED = 0;
const DFS_VISITING = 1;
const DFS_VISITED = 2;

/**
 * 构建物理代理命名空间：节点名集合与「剥装饰后 → 原名」索引。
 * 剥装饰后的节点名索引：`🇭🇰 香港` 与组 `香港` 字面不同，但展示层会把两者归一成
 * 同一实体，导致组在解析成员时把自己当成员（自环）后被静默剪除。这里提前拦截。
 * @param {Array<object>} proxies 物理节点列表
 * @param {Set<string>} builtinTargets 内核内置目标名集合
 * @returns {{ physicalNodeNames: Set<string>, physicalStrippedNames: Map<string, string> }}
 */
function buildPhysicalNamespace(proxies, builtinTargets) {
  const physicalNodeNames = new Set();
  if (Array.isArray(proxies)) {
    for (const p of proxies) {
      if (p?.name && typeof p.name === 'string' && !builtinTargets.has(p.name)) {
        physicalNodeNames.add(p.name);
      }
    }
  }

  const physicalStrippedNames = new Map();
  for (const name of physicalNodeNames) {
    const key = stripGroupDecoration(name).toLowerCase();
    if (!physicalStrippedNames.has(key)) physicalStrippedNames.set(key, name);
  }
  return { physicalNodeNames, physicalStrippedNames };
}

/**
 * 深度复制策略组并建立映射，严格校验同名冲突，防止静默覆盖：
 * 同名定义、内核保留内置目标、物理节点重名、去装饰后同名四类歧义一律硬失败。
 * @param {Array<object>} proxyGroups 策略组列表
 * @param {object} ns 命名空间（builtinTargets / physicalNodeNames / physicalStrippedNames）
 * @returns {{ groupMap: Map<string, object>, originalOrder: Map<string, number>,
 *   initialProxiesMap: Map<string, ReadonlyArray<string>>, groupStrippedMap: Map<string, string> }}
 */
function registerStrategyGroups(proxyGroups, ns) {
  const groupMap = new Map();
  const originalOrder = new Map();
  // 保持只读快照以支撑豁免组保活可追溯性（防止后续维护意外污染原始输入事实）
  const initialProxiesMap = new Map();

  if (Array.isArray(proxyGroups)) {
    proxyGroups.forEach((g, idx) => {
      if (!g || typeof g.name !== 'string') return;
      if (groupMap.has(g.name)) {
        const firstIdx = (originalOrder.get(g.name) ?? idx) + 1;
        throw new Error(`[Prune] 重复定义的策略组名称: "${g.name}" (第 ${firstIdx} 项与第 ${idx + 1} 项冲突)`);
      }
      if (ns.builtinTargets.has(g.name)) {
        throw new Error(`[Prune] 命名冲突: 策略组 "${g.name}" 不得使用内核保留内置目标名称`);
      }
      if (ns.physicalNodeNames.has(g.name)) {
        throw new Error(`[Prune] 命名冲突: 策略组 "${g.name}" 与物理代理节点重名，导致目标引用歧义`);
      }
      const strippedGroupName = stripGroupDecoration(g.name).toLowerCase();
      const clashingNode = ns.physicalStrippedNames.get(strippedGroupName);
      if (clashingNode) {
        throw new Error(`[Prune] 命名冲突: 策略组 "${g.name}" 与物理代理节点 "${clashingNode}" 去除装饰后同名，导致目标引用歧义`);
      }
      originalOrder.set(g.name, idx);
      const snapshot = Object.freeze(Array.isArray(g.proxies) ? [...g.proxies] : []);
      initialProxiesMap.set(g.name, snapshot);
      groupMap.set(g.name, {
        ...g,
        proxies: [...snapshot]
      });
    });
  }

  const groupStrippedMap = new Map();
  for (const name of groupMap.keys()) {
    const stripped = stripGroupDecoration(name).toLowerCase();
    if (!groupStrippedMap.has(stripped)) {
      groupStrippedMap.set(stripped, name);
    }
  }

  return { groupMap, originalOrder, initialProxiesMap, groupStrippedMap };
}

/** 豁免组判定通道：精确名与剥装饰名两套集合（生效清单由 data 层基线合并决定） */
function buildExemptChannel(exemptGroups) {
  const exemptList = effectiveExemptGroups(exemptGroups);
  return {
    exemptExactSet: new Set(exemptList),
    exemptStrippedSet: new Set(exemptList.map(stripGroupDecoration))
  };
}

/**
 * 合法目标判定与归一化：物理节点、内核内置目标或当前策略组均属于语法合法目标（非 Ghost 目标）
 */
function resolveValidTarget(target, state, ctx) {
  if (typeof target !== 'string') return null;
  if (ctx.builtinTargets.has(target) || ctx.physicalNodeNames.has(target) || state.groupMap.has(target)) {
    return target;
  }
  const stripped = stripGroupDecoration(target).toLowerCase();
  if (state.groupStrippedMap.has(stripped)) {
    return state.groupStrippedMap.get(stripped);
  }
  return null;
}

/** 生产性汇点判定：能证明具备真实代理能力或安全拦截动作的终点（纯 DIRECT 不作为生产性终点） */
function isProductiveSink(target, ctx) {
  return ctx.physicalNodeNames.has(target) || PRODUCTIVE_BUILTIN_SINKS.has(target);
}

/** 豁免组判定：基础骨架组按精确名或剥装饰名双向匹配 */
function isExempt(name, ctx) {
  if (!name || typeof name !== 'string') return false;
  return ctx.exemptExactSet.has(name) || ctx.exemptStrippedSet.has(stripGroupDecoration(name));
}

/** 预清理：剔除自环（A -> A）以及虚空目标（Ghost targets），并归一化策略组引用 */
function normalizeGroupReferences(state, ctx) {
  for (const group of state.groupMap.values()) {
    const nextProxies = [];
    for (const target of group.proxies) {
      const resolved = resolveValidTarget(target, state, ctx);
      if (!resolved) continue;
      if (resolved === group.name || stripGroupDecoration(resolved) === stripGroupDecoration(group.name)) continue;
      nextProxies.push(resolved);
    }
    group.proxies = [...new Set(nextProxies)];
  }
}

/**
 * 剪枝决策写入激活摘要（仅 --explain 时存在 trace，其余情况零成本）
 * @param {object} ctx 共享设置通道（trace / logger）
 * @param {string} name 被淘汰的策略组名称
 * @param {string} code 原因码：unreachable | post-cycle
 * @param {Array<string>} [lostProxies] 剪枝前的成员快照（供追溯「为什么它没生效」）
 */
function recordPrunedGroup(ctx, name, code, lostProxies = []) {
  if (!ctx.trace) return;
  const lost = Array.isArray(lostProxies) ? lostProxies.filter(Boolean) : [];
  const memberText = lost.length > 0 ? `（原成员: ${lost.join(', ')}）` : '（无成员）';
  ctx.trace.add({
    kind: 'group',
    id: name,
    status: 'pruned',
    code,
    detail: code === 'unreachable'
      ? `无路径抵达真实节点或拦截目标${memberText}`
      : `破环后失去唯一通路${memberText}`
  });
}

/**
 * 豁免组保活复苏辅助函数 (DRY & 可追溯性)
 * 清理失效节点引用（防内核崩溃），并记录兜底前丢失的原成员供审计调试
 * @param {string} name 策略组名称
 * @param {object} group 策略组对象
 * @param {object} state 累积状态 sink（rescuedGroupsMap / initialProxiesMap）
 */
function rescueExemptGroup(name, group, state, ctx) {
  if (!state.rescuedGroupsMap.has(name)) {
    const lost = state.initialProxiesMap.get(name) || [];
    state.rescuedGroupsMap.set(name, {
      name,
      lostProxies: lost,
      fallback: ['DIRECT']
    });
    if (ctx.logger && typeof ctx.logger.warn === 'function') {
      const lostInfo = lost.length > 0 ? ` (原成员: ${lost.join(', ')})` : '';
      ctx.logger.warn(`⚠️ 骨架组 [${name}] 无可用节点，已注入 DIRECT 兜底保活${lostInfo}`);
    }
    if (ctx.trace) {
      ctx.trace.add({
        kind: 'group',
        id: name,
        status: 'active',
        code: 'rescue-direct',
        members: 1,
        detail: lost.length > 0
          ? `骨架组无可用节点，已注入 DIRECT 兜底（原成员: ${lost.join(', ')}）`
          : '骨架组无可用节点，已注入 DIRECT 兜底'
      });
    }
  }
  group.proxies = ['DIRECT'];
}

/**
 * 单组淘汰决策：普通组按原因码登记摘要后剪除，豁免组注入 DIRECT 兜底保活。
 * 阶段 1（首轮可达性）与阶段 3（破环后收敛）共用同一分支，仅原因码不同。
 * @param {string} name 组名
 * @param {string} code 原因码：unreachable | post-cycle
 */
function evictOrRescueGroup(name, code, state, ctx) {
  if (!isExempt(name, ctx)) {
    recordPrunedGroup(ctx, name, code, state.initialProxiesMap.get(name) || []);
    state.removedGroups.add(name);
    state.groupMap.delete(name);
    if (ctx.logger && typeof ctx.logger.debug === 'function') {
      ctx.logger.debug(`🗑️ 剪枝淘汰空策略组：[${name}]`);
    }
  } else {
    rescueExemptGroup(name, state.groupMap.get(name), state, ctx);
  }
}

/**
 * 自底向上生产性可达集合推导 (Sink-to-Source Reverse Reachability)
 * 仅以真实物理节点或控制拦截终点（REJECT/GLOBAL）作为有效汇点反向染色。
 * 若普通非豁免组最终只能到达 DIRECT，说明无可用代理节点，按规则予以剪枝淘汰。
 * @param {Map<string, object>} activeGroups 当前活跃的策略组集合
 * @returns {Set<string>} 能连通到生产性汇点的组名称集合
 */
function computeReachableGroups(activeGroups, ctx) {
  const reverseAdj = new Map();
  for (const group of activeGroups.values()) {
    for (const target of group.proxies) {
      if (!reverseAdj.has(target)) {
        reverseAdj.set(target, new Set());
      }
      reverseAdj.get(target).add(group.name);
    }
  }

  const reachable = new Set();
  const queue = [];
  let head = 0;

  // 种子队列：所有在拓扑中被实际引用的生产性汇点 (Productive Sinks)
  for (const target of reverseAdj.keys()) {
    if (isProductiveSink(target, ctx)) {
      queue.push(target);
    }
  }

  // 递增游标遍历队列，消除 shift() 的 O(N) 搬移开销，实现严格 O(V + E)
  while (head < queue.length) {
    const curr = queue[head++];
    const parents = reverseAdj.get(curr);
    if (!parents) continue;
    for (const parent of parents) {
      if (!reachable.has(parent) && activeGroups.has(parent)) {
        reachable.add(parent);
        queue.push(parent);
      }
    }
  }

  return reachable;
}

/**
 * 阶段 1：豁免组保活与第一轮可达性收敛。
 * 先行推导当前可达性；普通组若无法通达生产性汇点（即使包含 DIRECT），视为空组予以
 * 剪枝淘汰；豁免（骨架）组无法通过自身路径抵达任何生产性汇点时，强制注入 DIRECT 保证自持。
 */
function pruneUnreachableGroups(state, ctx) {
  const reachable = computeReachableGroups(state.groupMap, ctx);
  for (const name of Array.from(state.groupMap.keys())) {
    if (!reachable.has(name)) {
      evictOrRescueGroup(name, 'unreachable', state, ctx);
    }
  }
}

/** 清理存活组中指向已剔除组的悬空引用（阶段 1.4 与阶段 3 终末收敛共用同一过滤口径） */
function dropDanglingReferences(state, ctx) {
  for (const group of state.groupMap.values()) {
    group.proxies = group.proxies.filter(target => isProductiveSink(target, ctx) || target === 'DIRECT' || state.groupMap.has(target));
  }
}

/**
 * 三色标记 DFS 破环：捕获回边 (Back-Edge) 即记录破环轨迹并剪断该引用。
 * DFS 阶段仅检测并切断回边（不删点）；保留 groupMap.has 防御性判断以支持未来拓扑演化。
 * @param {string} nodeName 当前探索的组名
 * @param {number} depth 递归深度（超过 MAX_DFS_DEPTH 硬失败，阻断调用栈溢出）
 * @param {object} cycleCtx { state, ctx, visitState }
 */
function dfsBreakCycles(nodeName, depth, cycleCtx) {
  const { state, ctx, visitState } = cycleCtx;
  if (depth > MAX_DFS_DEPTH) {
    throw new Error(`[Prune] 策略组嵌套深度超过安全上限 (${MAX_DFS_DEPTH})，阻断潜在调用栈溢出`);
  }

  visitState.set(nodeName, DFS_VISITING);
  const group = state.groupMap.get(nodeName);
  if (!group) {
    visitState.set(nodeName, DFS_VISITED);
    return;
  }

  const nextProxies = [];
  for (const target of group.proxies) {
    if (isProductiveSink(target, ctx) || target === 'DIRECT') {
      nextProxies.push(target);
      continue;
    }

    if (!state.groupMap.has(target)) {
      continue;
    }

    const targetState = visitState.get(target) || DFS_UNVISITED;
    if (targetState === DFS_VISITING) {
      // 捕获回边 (Back-Edge)：记录破环轨迹并剪断该引用
      state.brokenEdges.push({ from: nodeName, to: target });
      if (ctx.trace) {
        ctx.trace.add({
          kind: 'group',
          id: nodeName,
          status: 'active',
          code: 'cycle-broken',
          detail: `剪断循环依赖 ${nodeName} ➔ ${target}（组保留）`
        });
      }
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`✂️ 拓扑破环：检测到策略组循环依赖 [${nodeName}] ➔ [${target}]，已剪断该回边`);
      }
      continue;
    }

    if (targetState === DFS_UNVISITED) {
      dfsBreakCycles(target, depth + 1, cycleCtx);
    }

    // DFS 阶段仅检测并切断回边（不删点）；保留 groupMap.has 防御性判断以支持未来拓扑演化
    if (state.groupMap.has(target)) {
      nextProxies.push(target);
    }
  }

  group.proxies = nextProxies;
  visitState.set(nodeName, DFS_VISITED);
}

/**
 * 阶段 2：确定性 DFS 环路检测与破环 (Cycle Breaking)。
 * 为确保破环行为绝对确定，按组名字典序稳定升序作为 DFS 探索入口；
 * 若破环发生，输出全局聚合诊断摘要。
 */
function breakCycles(state, ctx) {
  const sortedGroupNames = Array.from(state.groupMap.keys()).sort();
  const visitState = new Map();
  const cycleCtx = { state, ctx, visitState };

  for (const name of sortedGroupNames) {
    if ((visitState.get(name) || DFS_UNVISITED) === DFS_UNVISITED) {
      dfsBreakCycles(name, 0, cycleCtx);
    }
  }

  // 若破环发生，输出全局聚合诊断摘要
  if (state.brokenEdges.length > 0 && ctx.logger && typeof ctx.logger.warn === 'function') {
    const summary = state.brokenEdges.map(e => `${e.from}➔${e.to}`).join(', ');
    ctx.logger.warn(`✂️ 拓扑破环总结：共斩断 ${state.brokenEdges.length} 处循环依赖边 [${summary}]`);
  }
}

/**
 * 阶段 3：破环后二次可达性收敛 (Post-Break Reachability)。
 * 剪断回边后，某些普通组可能失去了通向生产性汇点的唯一通路变成死路；
 * 终末收敛再清理存活组中指向已被剔除组的残余引用，骨架组若为空则注入 DIRECT 保活。
 */
function prunePostCycleDeadGroups(state, ctx) {
  const postReachable = computeReachableGroups(state.groupMap, ctx);

  for (const name of Array.from(state.groupMap.keys())) {
    const group = state.groupMap.get(name);
    const hasExit = postReachable.has(name) && group.proxies.length > 0;
    if (!hasExit) {
      evictOrRescueGroup(name, 'post-cycle', state, ctx);
    }
  }

  // 终末收敛：清理存活组中指向已被剔除组的残余引用；骨架组若为空则注入 DIRECT 保活
  dropDanglingReferences(state, ctx);
  for (const group of state.groupMap.values()) {
    if (group.proxies.length === 0 && isExempt(group.name, ctx)) {
      rescueExemptGroup(group.name, group, state, ctx);
    }
  }
}

/**
 * 悬空规则单条归类：返回 true 表示保留，false 按原因落入对应分类桶。
 * @param {string} rule 分流规则
 * @param {Set<string>} knownTargets 当前真实存在的目标全集（内置目标 ∪ 物理节点 ∪ 存活组）
 * @param {object} skipped 三类跳过原因的计数桶 { expectedAbsent, prunedTargets, orphanTargets }
 * @returns {boolean}
 */
function classifyRuleTarget(rule, knownTargets, skipped, state, ctx) {
  if (typeof rule !== 'string') return true;
  const target = ruleTargetOf(rule);
  if (!target) return true;
  if (knownTargets.has(target) || knownTargets.has(stripGroupDecoration(target))) return true;
  // 池依赖组的缺席是设计内状态（池为空 / 池未激活时不建组），按 debug 记录，不打扰用户
  if (ctx.targets.isPoolDependent(target)) {
    skipped.expectedAbsent.set(target, (skipped.expectedAbsent.get(target) || 0) + 1);
    return false;
  }
  // 组建过但随后被剪枝：与「目标写错、根本不存在」是两回事，分开归因
  if (state.removedGroups.has(target) || state.removedGroups.has(stripGroupDecoration(target))) {
    skipped.prunedTargets.set(target, (skipped.prunedTargets.get(target) || 0) + 1);
    return false;
  }
  skipped.orphanTargets.set(target, (skipped.orphanTargets.get(target) || 0) + 1);
  return false;
}

/**
 * 跳过规则的归因呈现配置：日志级别、文案与 trace 原因码按类别查表，
 * 顺序即原实现的输出顺序：池依赖缺席（debug）→ 已被剪枝（warn）→ 目标不存在（warn）。
 */
const RULE_SKIP_REPORTS = [
  {
    key: 'expectedAbsent',
    code: 'pool-dependent',
    level: 'debug',
    message: detail => `⏭️ 节点池为空或未激活，依赖该池的规则按设计跳过：${detail}`,
    traceDetail: count => `${count} 条规则指向该池依赖组（池为空或未激活）`
  },
  {
    key: 'prunedTargets',
    code: 'pruned-target',
    level: 'warn',
    message: (detail, total) => `⚠️ 规则目标已被剪枝（无可用节点），已跳过 ${total} 条分流规则：${detail}`,
    traceDetail: count => `${count} 条规则的目标组已被剪枝（无可用节点）`
  },
  {
    key: 'orphanTargets',
    code: 'orphan-target',
    level: 'warn',
    message: (detail, total) => `⚠️ 规则目标不存在，已跳过 ${total} 条分流规则：${detail}`,
    traceDetail: count => `${count} 条规则的目标组不存在`
  }
];

/**
 * 三类跳过原因的汇总告警与 trace 登记：日志里只有一句汇总，
 * 排查时需要知道「哪些目标、各几条」，故被跳过的规则按目标聚合写入摘要。
 */
function reportSkippedRules(skipped, ctx) {
  const { logger, trace } = ctx;
  for (const spec of RULE_SKIP_REPORTS) {
    const entries = skipped[spec.key];
    if (entries.size === 0) continue;
    const total = [...entries.values()].reduce((sum, n) => sum + n, 0);
    if (logger && typeof logger[spec.level] === 'function') {
      const detail = [...entries.entries()].map(([target, count]) => `「${target}」×${count}`).join('、');
      logger[spec.level](spec.message(detail, total));
    }
    if (trace) {
      for (const [target, count] of entries) {
        trace.add({
          kind: 'rule',
          id: target,
          status: 'skipped',
          code: spec.code,
          detail: spec.traceDetail(count)
        });
      }
    }
  }
}

/**
 * 阶段 4：规则级联注销。
 * 口径是「规则目标必须真实存在」，而不只是「目标组刚刚被淘汰」：
 * 隔离组（家宽 / 高倍率 / 实验）由开关决定是否生成，开关关闭、桶为空或被剪枝时，
 * 指向它们的规则会变成悬空引用（内核侧 proxy not found）。统一在这里拦截并汇总告警，
 * 这样用户把条目留在分流表里、只翻开关即可，不必逐条注释。
 * @returns {Array<string>} 过滤后的分流规则列表
 */
function pruneDanglingRules(rules, state, ctx) {
  const currentRules = Array.isArray(rules) ? [...rules] : [];
  if (currentRules.length === 0) return currentRules;

  const knownTargets = new Set([...ctx.builtinTargets, ...ctx.physicalNodeNames, ...state.groupMap.keys()]);
  const skipped = {
    expectedAbsent: new Map(),
    prunedTargets: new Map(),
    orphanTargets: new Map()
  };
  const keptRules = currentRules.filter(rule => classifyRuleTarget(rule, knownTargets, skipped, state, ctx));
  reportSkippedRules(skipped, ctx);
  return keptRules;
}

/** 收集仍被分流规则引用的 Rule-Provider 名（RULE-SET 第二段），外加 DNS 基础分流保底清单 */
function collectUsedProviders(currentRules) {
  const usedProviders = new Set();
  // 基础 DNS 分流规则集同时是 nameserver-policy 的 rule-set: 引用目标。
  // 无节点分流模式下 rules 为空，但 DNS 仍需按 cn-domain / non-cn 分流；
  // 若按「未被规则引用」剪掉它们，产物就会出现悬空 rule-set 引用，内核会拒绝整份配置。
  ['cn-domain', 'non-cn'].forEach(name => usedProviders.add(name));
  currentRules.forEach(rule => {
    if (typeof rule === 'string' && rule.trim().toUpperCase().startsWith('RULE-SET,')) {
      const parts = rule.split(',').map(s => s.trim());
      if (parts[1]) usedProviders.add(parts[1]);
    }
  });
  return usedProviders;
}

/**
 * 孤儿 Rule-Providers 注销：尊重用户声明，用户显式声明的 customRuleProviders
 * 受保护，不作为孤儿规则集清理。
 * @returns {object} 过滤后的规则集资源提供者
 */
function pruneOrphanRuleProviders(ruleProviders, currentRules, ctx) {
  const providers = { ...ruleProviders };
  if (Object.keys(providers).length === 0) return providers;

  const userCustomProviders = new Set(
    ctx.userConfig?.customRuleProviders && typeof ctx.userConfig.customRuleProviders === 'object'
      ? Object.keys(ctx.userConfig.customRuleProviders)
      : []
  );
  const usedProviders = collectUsedProviders(currentRules);

  Object.keys(providers).forEach(key => {
    // 仅当该提供者未被任何规则引用且非用户显式声明时，才作为工具生成的孤儿清理
    if (!usedProviders.has(key) && !userCustomProviders.has(key)) {
      delete providers[key];
      if (ctx.trace) {
        ctx.trace.add({
          kind: 'provider',
          id: key,
          status: 'pruned',
          code: 'unused',
          detail: '未被任何规则引用，且非用户显式声明'
        });
      }
      if (ctx.logger && typeof ctx.logger.debug === 'function') {
        ctx.logger.debug(`🗑️ 孤儿清理：剔除未被引用的规则集提供者 [${key}]`);
      }
    }
  });
  return providers;
}

/** 恢复输入时原始相对顺序输出，保证交付一致性 */
function restoreOriginalOrder(state) {
  return Array.from(state.groupMap.values()).sort((a, b) => {
    const orderA = state.originalOrder.has(a.name) ? state.originalOrder.get(a.name) : 999999;
    const orderB = state.originalOrder.has(b.name) ? state.originalOrder.get(b.name) : 999999;
    return orderA - orderB;
  });
}

/**
 * 执行 DAG 拓扑级联清理与破环
 *
 * 阶段划分：命名空间与组注册 → 预清理（自环 / Ghost 目标）→ 阶段 1 可达性收敛 →
 * 阶段 2 DFS 破环 → 阶段 3 破环后二次收敛 → 阶段 4 规则与 Rule-Providers 级联注销。
 * 共享设置走 ctx，注册产物与累积状态（groupMap 活引用、淘汰组、破环边、复苏记录）走 state sink。
 *
 * @param {object} params
 * @param {Array<object>} params.proxyGroups 策略组列表
 * @param {Array<object>} [params.proxies=[]] 物理节点列表
 * @param {Array<string>} [params.rules=[]] 路由分流规则列表
 * @param {object} [params.ruleProviders={}] 规则集资源提供者
 * @param {Array<string>} [params.exemptGroups] 豁免剪枝的基础骨架组
 * @param {object} [params.userConfig=null] 用户上下文配置（用于保护 customRuleProviders 等显式声明）
 * @param {object} [params.logger=null] 分级日志记录器
 * @returns {object} { proxyGroups, rules, ruleProviders, removedGroups, brokenEdges, rescuedGroups }
 */
function pruneEmptyGroups({
  proxyGroups = [],
  proxies = [],
  rules = [],
  ruleProviders = {},
  exemptGroups = DEFAULT_EXEMPT_GROUPS,
  userConfig = null,
  logger = null,
  trace = null
}) {
  // 1. 构建命名空间：严格区分物理代理、内置目标与策略组，防止静默覆盖与命名歧义
  //    目标口径与 routing 共用同一张注册表（内核内置目标 / 池依赖组判定）
  const targets = createTargetRegistry({ config: userConfig || {}, strictPools: false });
  const builtinTargets = new Set(targets.builtinNames);
  const ns = { builtinTargets, ...buildPhysicalNamespace(proxies, builtinTargets) };

  // 2. 注册策略组：深拷贝 + 四类命名冲突硬校验
  const registered = registerStrategyGroups(proxyGroups, ns);

  // 各阶段共享的设置通道：per-build 不可变
  const ctx = {
    userConfig, logger, trace, targets,
    ...ns,
    ...buildExemptChannel(exemptGroups)
  };
  // 注册产物 + 累积状态 sink：groupMap 是活引用，随剪枝收敛不断收缩；
  // 淘汰组 / 破环边 / 复苏记录由各阶段函数显式写入
  const state = {
    groupMap: registered.groupMap,
    groupStrippedMap: registered.groupStrippedMap,
    originalOrder: registered.originalOrder,
    initialProxiesMap: registered.initialProxiesMap,
    removedGroups: new Set(),
    brokenEdges: [],
    rescuedGroupsMap: new Map()
  };

  // 预清理：剔除自环（A -> A）以及虚空目标（Ghost targets），并归一化策略组引用
  normalizeGroupReferences(state, ctx);

  // 阶段 1：豁免组保活与第一轮可达性收敛
  pruneUnreachableGroups(state, ctx);
  // 1.4 清理存活组中指向已剔除组的悬空引用
  dropDanglingReferences(state, ctx);

  // 阶段 2：确定性 DFS 环路检测与破环 (Cycle Breaking)
  breakCycles(state, ctx);

  // 阶段 3：破环后二次可达性收敛 (Post-Break Reachability) 与终末收敛
  prunePostCycleDeadGroups(state, ctx);

  // 阶段 4：规则与 Rule-Providers 级联注销
  const currentRules = pruneDanglingRules(rules, state, ctx);
  const providers = pruneOrphanRuleProviders(ruleProviders, currentRules, ctx);

  // 恢复输入时原始相对顺序输出，保证交付一致性
  return {
    proxyGroups: restoreOriginalOrder(state),
    rules: currentRules,
    ruleProviders: providers,
    removedGroups: state.removedGroups,
    brokenEdges: state.brokenEdges,
    rescuedGroups: Array.from(state.rescuedGroupsMap.values())
  };
}

module.exports = {
  pruneEmptyGroups
};
