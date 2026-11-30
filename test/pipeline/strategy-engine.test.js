const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  detectGroupCycles,
  resolveGroupProxies,
  evaluateGroupDefinition,
  evaluateCustomTopology
} = require('../../src/strategy/topology-engine');

describe('【Strategy】拓扑 DSL 装配引擎 (topology-engine)', () => {

  describe('1. 策略组环路检测 (detectGroupCycles)', () => {
    it('无环图 (DAG) 正常通过', () => {
      const groups = [
        { name: '自动选择', proxies: ['🇭🇰 香港 01', '🇯🇵 日本 01'] },
        { name: '手动选择', proxies: ['自动选择', '🇭🇰 香港 01'] },
        { name: '流媒体', proxies: ['自动选择', 'DIRECT'] }
      ];
      const result = detectGroupCycles(groups);
      assert.equal(result.hasCycle, false);
      assert.equal(result.cycles.length, 0);
    });

    it('直接循环引用 (A -> B -> A) 准确检出', () => {
      const groups = [
        { name: '组A', proxies: ['组B', '节点1'] },
        { name: '组B', proxies: ['组A', '节点2'] }
      ];
      const result = detectGroupCycles(groups);
      assert.equal(result.hasCycle, true);
      assert.ok(result.cycles.length > 0);
      assert.deepEqual(result.cycles[0], ['组A', '组B', '组A']);
    });

    it('传递循环引用 (A -> B -> C -> A) 准确检出', () => {
      const groups = [
        { name: '组A', proxies: ['组B'] },
        { name: '组B', proxies: ['组C'] },
        { name: '组C', proxies: ['组A'] }
      ];
      const result = detectGroupCycles(groups);
      assert.equal(result.hasCycle, true);
      assert.ok(result.cycles.some(c => c.join('->').includes('组A->组B->组C->组A')));
    });

    it('自引用不构成跨组循环死锁', () => {
      const groups = [
        { name: '组A', proxies: ['组A', '节点1'] }
      ];
      const result = detectGroupCycles(groups);
      assert.equal(result.hasCycle, false);
    });

    it('evaluateCustomTopology 检测到环路死锁严格抛错 (Fail-Closed)', () => {
      const groups = [
        { name: '组A', proxies: ['组B'] },
        { name: '组B', proxies: ['组A'] }
      ];
      assert.throws(
        () => evaluateCustomTopology({ groups }),
        /\[groups\] 检测到策略组存在循环依赖 \(Cycle Dependency\): 组A -> 组B -> 组A/
      );
    });

    it('带 Emoji 装饰的组名与引用 (🤖 组A <-> 组B) 依然准确检出环路', () => {
      const groups = [
        { name: '🤖 组A', proxies: ['组B'] },
        { name: '组B', proxies: ['🤖 组A'] }
      ];
      const result = detectGroupCycles(groups);
      assert.equal(result.hasCycle, true);
    });
  });

  describe('2. 宏变量与代理列表解析 (resolveGroupProxies)', () => {
    it('未显式声明 proxies 时默认回退 @matchedNodes', () => {
      const resolved = resolveGroupProxies({
        declaredProxies: [],
        matchedNodeNames: ['节点A', '节点B']
      });
      assert.deepEqual(resolved, ['节点A', '节点B']);
    });

    it('宏替换 (@matchedNodes, @residential, @allStandard, @defaultProxy, @activeRegions)', () => {
      const declared = [
        '@residential',
        '@matchedNodes',
        '@defaultProxy',
        '香港节点',
        '@activeRegions',
        'DIRECT'
      ];
      const macroContext = {
        residential: ['家宽1'],
        allStandard: ['标节1', '标节2'],
        activeRegions: ['香港节点', '日本节点'],
        defaultProxy: '自动选择'
      };
      const matchedNodeNames = ['匹配节1'];

      const resolved = resolveGroupProxies({
        declaredProxies: declared,
        matchedNodeNames,
        macroContext
      });

      assert.deepEqual(resolved, [
        '家宽1',
        '匹配节1',
        '自动选择',
        '香港节点',
        '日本节点',
        'DIRECT'
      ]);
    });

    it('宏替换 (@standardOptions, @residentialGroup)', () => {
      const declared = ['@residentialGroup', '@matchedNodes', '@standardOptions', 'DIRECT'];
      const macroContext = {
        residentialGroup: ['家宽优选'],
        standardOptions: ['自动选择', '手动选择', '故障转移', '香港节点']
      };
      const matchedNodeNames = ['节点A'];

      const resolved = resolveGroupProxies({
        declaredProxies: declared,
        matchedNodeNames,
        macroContext
      });

      assert.deepEqual(resolved, [
        '家宽优选',
        '节点A',
        '自动选择',
        '手动选择',
        '故障转移',
        '香港节点',
        'DIRECT'
      ]);
    });

    it('重复项保序去重', () => {
      const declared = ['DIRECT', '@matchedNodes', 'DIRECT', '自动选择', '自动选择'];
      const resolved = resolveGroupProxies({
        declaredProxies: declared,
        matchedNodeNames: ['节点1', 'DIRECT']
      });
      assert.deepEqual(resolved, ['DIRECT', '节点1', '自动选择']);
    });

    it('大洲与次大区宏替换 (@asia, @europe, @americas, @sea, @oceania)', () => {
      const activeRegions = [
        '香港节点',
        '日本节点',
        '新加坡节点',
        '美国节点',
        '德国节点',
        '东南亚节点',
        '其他节点'
      ];
      const macroContext = { activeRegions };

      // 亚洲宏
      const asiaResolved = resolveGroupProxies({
        declaredProxies: ['@asia', 'DIRECT'],
        macroContext
      });
      assert.deepEqual(asiaResolved, ['香港节点', '日本节点', '新加坡节点', '东南亚节点', 'DIRECT']);

      // 欧洲宏
      const euResolved = resolveGroupProxies({
        declaredProxies: ['@europe', 'DIRECT'],
        macroContext
      });
      assert.deepEqual(euResolved, ['德国节点', 'DIRECT']);

      // 美洲宏
      const amResolved = resolveGroupProxies({
        declaredProxies: ['@americas', 'DIRECT'],
        macroContext
      });
      assert.deepEqual(amResolved, ['美国节点', 'DIRECT']);

      // 东南亚次大区宏
      const seaResolved = resolveGroupProxies({
        declaredProxies: ['@sea', 'DIRECT'],
        macroContext
      });
      assert.deepEqual(seaResolved, ['新加坡节点', '东南亚节点', 'DIRECT']);
    });

    it('次大区宏与中文别名逐一展开 (@me / @sas / @na / @latam / @ea)', () => {
      const activeRegions = ['中东节点', '印度节点', '美国节点', '巴西节点', '日本节点', '其他节点'];
      const resolve = (token) => resolveGroupProxies({
        declaredProxies: [token],
        macroContext: { activeRegions }
      });

      assert.deepEqual(resolve('@me'), ['中东节点']);
      assert.deepEqual(resolve('@中东'), ['中东节点']);
      assert.deepEqual(resolve('@sas'), ['印度节点']);
      assert.deepEqual(resolve('@南亚'), ['印度节点']);
      assert.deepEqual(resolve('@na'), ['美国节点']);
      assert.deepEqual(resolve('@北美'), ['美国节点']);
      assert.deepEqual(resolve('@latam'), ['巴西节点']);
      assert.deepEqual(resolve('@拉美'), ['巴西节点']);
      assert.deepEqual(resolve('@ea'), ['日本节点']);
      assert.deepEqual(resolve('@东亚'), ['日本节点']);
    });

    it('未知宏变量 fail-closed (不再跳过或退化为字面组名)', () => {
      assert.throws(
        () => resolveGroupProxies({
          declaredProxies: ['@tiktokregions', 'DIRECT'],
          macroContext: {}
        }),
        /未知宏「@tiktokregions」/
      );
      assert.throws(
        () => resolveGroupProxies({
          declaredProxies: ['@nope'],
          macroContext: {}
        }),
        /未知宏「@nope」/
      );
    });

    it('未知非宏目标告警但保留 token (内置目标不告警)', () => {
      const warnings = [];
      const logger = { warn: (msg) => warnings.push(msg) };

      const resolved = resolveGroupProxies({
        declaredProxies: ['幽灵组', 'DIRECT', 'REJECT-DROP'],
        macroContext: {},
        logger
      });

      assert.deepEqual(resolved, ['幽灵组', 'DIRECT', 'REJECT-DROP']);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes('幽灵组'));
    });

    it('策略组引用自动剥离 Emoji 装饰 (如 🇺🇸 美国节点 -> 美国节点) 而保留物理节点名称', () => {
      const declared = ['🇺🇸 美国节点', '🚀 自动选择', '🇺🇸 美国 01 物理节点', 'DIRECT'];
      const knownGroups = new Map([
        ['美国节点', '美国节点'],
        ['自动选择', '自动选择']
      ]);
      const physicalNodeNames = new Set(['🇺🇸 美国 01 物理节点']);
      const resolved = resolveGroupProxies({
        declaredProxies: declared,
        knownGroups,
        physicalNodeNames
      });
      assert.deepEqual(resolved, ['美国节点', '自动选择', '🇺🇸 美国 01 物理节点', 'DIRECT']);
    });
  });

  describe('3. 单个策略组定义求解 (evaluateGroupDefinition)', () => {
    const mockNodes = [
      {
        proxy: { name: '🇭🇰 香港 01' },
        rawName: '🇭🇰 香港 01',
        regionInfo: { id: 'hk', name: '香港' },
        tags: ['streaming'],
        attrs: { multiNum: 1.0 }
      },
      {
        proxy: { name: '🇯🇵 日本 01' },
        rawName: '🇯🇵 日本 01',
        regionInfo: { id: 'jp', name: '日本' },
        tags: ['streaming'],
        attrs: { multiNum: 1.0 }
      },
      {
        proxy: { name: '🇺🇸 美国 01' },
        rawName: '🇺🇸 美国 01',
        regionInfo: { id: 'us', name: '美国' },
        tags: ['download'],
        attrs: { multiNum: 0.5 }
      }
    ];

    it('select 组装配与 match 动态节点筛选', () => {
      const groupDef = {
        name: '流媒体精选',
        type: 'select',
        match: {
          region: ['hk', 'jp']
        },
        proxies: ['@matchedNodes', 'DIRECT']
      };

      const result = evaluateGroupDefinition(groupDef, {
        classifiedNodes: mockNodes
      });

      assert.equal(result.name, '流媒体精选');
      assert.equal(result.type, 'select');
      assert.deepEqual(result.proxies, ['🇭🇰 香港 01', '🇯🇵 日本 01', 'DIRECT']);
    });

    it('url-test 测速组与原生字段透传', () => {
      const groupDef = {
        name: '自动优选',
        type: 'url-test',
        url: 'https://test.com/generate_204',
        interval: 180,
        tolerance: 30,
        lazy: false,
        match: {
          tags: ['streaming']
        }
      };

      const result = evaluateGroupDefinition(groupDef, {
        classifiedNodes: mockNodes
      });

      assert.equal(result.name, '自动优选');
      assert.equal(result.type, 'url-test');
      assert.equal(result.url, 'https://test.com/generate_204');
      assert.equal(result.interval, 180);
      assert.equal(result.tolerance, 30);
      assert.equal(result.lazy, false);
      assert.deepEqual(result.proxies, ['🇭🇰 香港 01', '🇯🇵 日本 01']);
    });

    it('fallback 与 load-balance 类型透传', () => {
      const fbDef = { name: '备用策略', type: 'fallback' };
      const lbDef = { name: '均衡策略', type: 'load-balance', strategy: 'round-robin' };

      const fb = evaluateGroupDefinition(fbDef);
      const lb = evaluateGroupDefinition(lbDef);

      assert.equal(fb.type, 'fallback');
      assert.equal(lb.type, 'load-balance');
      assert.equal(lb.strategy, 'round-robin');
    });

    it('原生扩展字段透传 (hidden, filter, exclude-filter)', () => {
      const groupDef = {
        name: '专属ChatGPT',
        type: 'select',
        hidden: true,
        filter: '(?i)openai',
        'exclude-filter': '(?i)free'
      };

      const result = evaluateGroupDefinition(groupDef);
      assert.equal(result.hidden, true);
      assert.equal(result.filter, '(?i)openai');
      assert.equal(result['exclude-filter'], '(?i)free');
    });

    it('无名称或空对象安全返回 null', () => {
      assert.equal(evaluateGroupDefinition(null), null);
      assert.equal(evaluateGroupDefinition({}), null);
      assert.equal(evaluateGroupDefinition({ name: '   ' }), null);
    });
  });

  describe('4. 批量求解自定义拓扑 (evaluateCustomTopology)', () => {
    it('批量求解多策略组并正常返回', () => {
      const groups = [
        {
          name: '香港优选',
          type: 'url-test',
          match: { region: 'hk' }
        },
        {
          name: '美国优选',
          type: 'select',
          match: { region: 'us' },
          proxies: ['@matchedNodes', '香港优选', 'DIRECT']
        }
      ];

      const classifiedNodes = [
        { proxy: { name: '🇭🇰 港1' }, regionInfo: { id: 'hk' } },
        { proxy: { name: '🇺🇸 美1' }, regionInfo: { id: 'us' } }
      ];

      const { evaluatedGroups, cycles } = evaluateCustomTopology({
        groups,
        classifiedNodes
      });

      assert.equal(evaluatedGroups.length, 2);
      assert.equal(evaluatedGroups[0].name, '香港优选');
      assert.deepEqual(evaluatedGroups[0].proxies, ['🇭🇰 港1']);
      assert.equal(evaluatedGroups[1].name, '美国优选');
      assert.deepEqual(evaluatedGroups[1].proxies, ['🇺🇸 美1', '香港优选', 'DIRECT']);
      assert.equal(cycles.length, 0);
    });

    it('异常策略组不阻断整体批次 (Fail-Safe)', () => {
      const groups = [
        null,
        { name: '正常组', proxies: ['DIRECT'] },
        { /* 缺失 name */ type: 'select' }
      ];

      const { evaluatedGroups } = evaluateCustomTopology({ groups });
      assert.equal(evaluatedGroups.length, 1);
      assert.equal(evaluatedGroups[0].name, '正常组');
    });

    it('求值记录与声明一一对应：跳过非法声明后仍能定位各自声明', () => {
      const groups = [
        null,
        { name: '有增量', proxies: ['DIRECT'], append: ['DIRECT'] },
        { name: '无增量', proxies: ['DIRECT'] }
      ];

      const { evaluated } = evaluateCustomTopology({ groups });
      assert.equal(evaluated.length, 2);
      assert.equal(evaluated[0].decl, groups[1]);
      assert.equal(evaluated[0].group.name, '有增量');
      assert.equal(evaluated[1].decl, groups[2]);
      assert.equal(evaluated[1].group.name, '无增量');
    });

    it('策略组引用大小写不敏感 (chatgpt 命中 ChatGPT)', () => {
      const { evaluatedGroups } = evaluateCustomTopology({
        groups: [
          { name: 'ChatGPT', proxies: ['DIRECT'] },
          { name: 'AI 合集', proxies: ['chatgpt', 'DIRECT'] }
        ]
      });
      const ai = evaluatedGroups.find(g => g.name === 'AI 合集');
      assert.deepEqual(ai.proxies, ['ChatGPT', 'DIRECT']);
    });

    it('@activeRegions 采用调用方显式传入的地区组口径 (含「其他节点」)', () => {
      const { evaluatedGroups } = evaluateCustomTopology({
        groups: [{ name: '海外优选', proxies: ['@activeRegions', 'DIRECT'] }],
        activeRegionGroups: ['香港节点', '其他节点']
      });
      assert.deepEqual(evaluatedGroups[0].proxies, ['香港节点', '其他节点', 'DIRECT']);
    });

    it('未传入 activeRegionGroups 时不再启发式推断地区组', () => {
      const { evaluatedGroups } = evaluateCustomTopology({
        groups: [{ name: '海外优选', proxies: ['@activeRegions', 'DIRECT'] }],
        existingGroups: [{ name: '香港节点', type: 'select', proxies: ['DIRECT'] }]
      });
      assert.deepEqual(evaluatedGroups[0].proxies, ['DIRECT']);
    });

    it('@nonCnRegions 与 @domesticGroup 由调用方口径驱动', () => {
      const { evaluatedGroups } = evaluateCustomTopology({
        groups: [
          { name: '海外组', proxies: ['@nonCnRegions', 'DIRECT'] },
          { name: '回国组', proxies: ['@domesticGroup', 'DIRECT'] }
        ],
        activeRegionGroups: ['香港节点', '日本节点', '未知识别'],
        nonCnRegions: ['日本节点'],
        domesticGroup: ['中国分流']
      });
      assert.deepEqual(evaluatedGroups[0].proxies, ['日本节点', 'DIRECT']);
      assert.deepEqual(evaluatedGroups[1].proxies, ['中国分流', 'DIRECT']);
    });

    it('成员增量注入：在自有 proxies 基础上头部/尾部追加并去重', () => {
      const { evaluatedGroups } = evaluateCustomTopology({
        groups: [{
          name: '我的 ChatGPT',
          proxies: ['自动选择', 'DIRECT'],
          prepend: ['我的专线'],
          append: ['DIRECT', '我的专线']
        }]
      });

      assert.deepEqual(evaluatedGroups[0].proxies, ['我的专线', '自动选择', 'DIRECT']);
    });

    it('仅写增量时沿用同名既有组成员（不重抄模板）', () => {
      const { evaluatedGroups } = evaluateCustomTopology({
        groups: [{ name: '香港节点', prepend: ['我的专线'], append: ['DIRECT'] }],
        existingGroups: [{ name: '香港节点', type: 'url-test', proxies: ['HK 01', '自动选择'] }]
      });

      assert.deepEqual(evaluatedGroups[0].proxies, ['我的专线', 'HK 01', '自动选择', 'DIRECT']);
      // 未显式声明 type 时继续继承既有组类型
      assert.equal(evaluatedGroups[0].type, 'url-test');
    });

    it('增量字段与 proxies 共用宏求值口径', () => {
      const { evaluatedGroups } = evaluateCustomTopology({
        groups: [{ name: 'AI 组', proxies: ['DIRECT'], prepend: ['@defaultProxy'] }],
        userConfig: { defaultProxyMode: 'auto' }
      });

      assert.deepEqual(evaluatedGroups[0].proxies, ['自动选择', 'DIRECT']);
    });

    it('成员增量参与环路检测', () => {
      assert.throws(
        () => evaluateCustomTopology({
          groups: [{ name: 'A', proxies: ['DIRECT'], append: ['B'] }],
          existingGroups: [{ name: 'B', type: 'select', proxies: ['A'] }]
        }),
        /循环依赖/
      );
    });

    it('增量字段中的未知宏在求值期 fail-closed', () => {
      assert.throws(
        () => evaluateCustomTopology({ groups: [{ name: 'A', append: ['@nope'] }] }),
        /未知宏「@nope」/
      );
    });
  });

  describe('5. 拓扑与展示层集成 (全链路防剪枝与 Emoji 渲染)', () => {
    const { runStrategyPipeline } = require('../../src/pipeline/strategy');

    it('官方示例: 覆写 🤖 ChatGPT 并引用 🇺🇸 美国节点 与 🇯🇵 日本节点 不被误剪枝', () => {
      const sourceSkeleton = {
        proxies: [
          { name: 'US 01', type: 'ss', server: 'us.example.com', port: 8388, cipher: 'aes-128-gcm', password: 'pass' },
          { name: 'JP 01', type: 'ss', server: 'jp.example.com', port: 8388, cipher: 'aes-128-gcm', password: 'pass' }
        ]
      };

      const userConfig = {
        groups: [
          {
            name: '🤖 ChatGPT',
            type: 'select',
            proxies: [
              '🇺🇸 美国节点',
              '🇯🇵 日本节点',
              '@defaultProxy',
              'DIRECT'
            ]
          }
        ],
        routing: [
          { preset: 'subscription' },
          { rule: 'DOMAIN-SUFFIX,openai.com', to: '🤖 ChatGPT' },
          { rule: 'IP-CIDR,192.168.0.0/16,no-resolve', to: '🤖 ChatGPT' },
          { preset: 'final' }
        ]
      };

      const result = runStrategyPipeline(sourceSkeleton, userConfig);
      const groups = result['proxy-groups'];
      const chatgpt = groups.find(g => g.name.includes('ChatGPT'));
      assert.ok(chatgpt, 'ChatGPT 策略组不应该被剪枝淘汰');
      assert.equal(chatgpt.name, '🤖 ChatGPT');
      assert.ok(chatgpt.proxies.includes('🇺🇸 美国节点'));
      assert.ok(chatgpt.proxies.includes('🇯🇵 日本节点'));

      // 验证规则成功注入且 target 正确
      const rules = result.rules;
      assert.ok(rules.some(r => r === 'DOMAIN-SUFFIX,openai.com,🤖 ChatGPT'));
      assert.ok(rules.some(r => r === 'IP-CIDR,192.168.0.0/16,🤖 ChatGPT,no-resolve'));
    });

    it('仅写 prepend 增量覆写内置 ChatGPT 组：基础模板成员保留且增量置于头部', () => {
      const sourceSkeleton = {
        proxies: [
          { name: 'US 01', type: 'ss', server: 'us.example.com', port: 8388, cipher: 'aes-128-gcm', password: 'pass' }
        ]
      };

      const userConfig = {
        groups: [
          { name: 'ChatGPT', prepend: ['我的专线'] },
          { name: '我的专线', proxies: ['美国节点'] }
        ],
        routing: [
          { preset: 'subscription' },
          { rule: 'DOMAIN-SUFFIX,openai.com', to: 'ChatGPT' },
          { preset: 'final' }
        ]
      };

      const result = runStrategyPipeline(sourceSkeleton, userConfig);
      const chatgpt = result['proxy-groups'].find(g => g.name.includes('ChatGPT'));
      assert.ok(chatgpt, 'ChatGPT 策略组不应该被剪枝淘汰');
      assert.equal(chatgpt.proxies[0], '我的专线');
      // @defaultProxy 等内置模板成员未重抄即保留（证明走的是增量而非整份覆写）
      assert.ok(chatgpt.proxies.some(p => p.includes('自动选择')));
      assert.ok(chatgpt.proxies.includes('DIRECT'));
    });
  });

});
