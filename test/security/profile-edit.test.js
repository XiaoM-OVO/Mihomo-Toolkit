/**
 * 多租户 Phase 2 / P2-1：表单字段清单、三态 patch、静态校验与 YAML 局部更新
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('yaml');
const {
  FIELDS,
  SERVER_SCOPE_FIELDS,
  PROFILE_SCOPE_FIELDS
} = require('../../src/data');
const {
  PROFILE_FORM_FIELDS,
  PROFILE_ROUTING_PRESET_ORDER,
  PROFILE_REDACT_PLACEHOLDER,
  ProfileEditError,
  profileError,
  toProfileErrorPayload,
  applyProfilePatch,
  getRoutingPresetSwitches,
  patchProfileConfigDocument,
  assertProfileConfigSafe
} = require('../../src/config/profiles');
const { validateProfileDraft } = require('../../src/pipeline/config-schema');

function captureProfileEditError(fn) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ProfileEditError, `应抛出 ProfileEditError，实际: ${caught}`);
  assert.ok(Array.isArray(caught.errors) && caught.errors.length > 0, '错误必须带非空 errors 数组');
  return caught.errors;
}

function findError(errors, code) {
  return errors.find(item => item.code === code);
}

describe('【Security】Phase 2 自助表单契约与 patch (P2-1)', () => {
  describe('纳管字段清单 PROFILE_FORM_FIELDS', () => {
    it('所有纳管字段只绑 scope: profile 的字段，不触碰 server 字段', () => {
      const server = new Set(SERVER_SCOPE_FIELDS);
      const profile = new Set(PROFILE_SCOPE_FIELDS);
      const registryKeys = new Set(FIELDS.map(f => f.key));
      for (const [key, meta] of Object.entries(PROFILE_FORM_FIELDS)) {
        assert.equal(typeof meta.bound, 'string', `${key} 必须绑定字段`);
        assert.ok(profile.has(meta.bound), `${key} 绑定的 ${meta.bound} 必须是 scope: profile`);
        assert.ok(!server.has(meta.bound), `${key} 不得绑定 server 字段`);
        assert.ok(registryKeys.has(meta.bound), `${key} 绑定的 ${meta.bound} 必须在 field-registry 中`);
        assert.ok(meta.phase === 1 || meta.phase === 2);
        if (meta.kind !== 'routing-presets') {
          assert.equal(meta.bound, key, `真实字段 ${key} 的 bound 必须指向自身`);
        }
      }
    });

    it('一期纳管订阅与分流预设，二期包含常用清洗/重命名开关', () => {
      const phase1 = Object.entries(PROFILE_FORM_FIELDS).filter(([, m]) => m.phase === 1).map(([k]) => k);
      assert.deepEqual(phase1.sort(), ['routingPresets', 'subscriptions']);
      for (const key of ['enableDedupe', 'enableNodeSort', 'removeInfoNodes', 'enableNodeRename', 'renameTemplate']) {
        assert.equal(PROFILE_FORM_FIELDS[key]?.phase, 2, `${key} 应纳入二期清单`);
      }
      assert.deepEqual(PROFILE_FORM_FIELDS.subscriptions.redact, ['url', 'uri']);
      assert.equal(PROFILE_FORM_FIELDS.routingPresets.bound, 'routing');
      assert.deepEqual(
        [...PROFILE_ROUTING_PRESET_ORDER].sort(),
        ['ads', 'ai', 'bt', 'dev', 'domestic', 'download', 'final', 'game', 'process', 'quic', 'social', 'specialized', 'streaming', 'subscription', 'system']
      );
    });

    it('错误契约与 payload 形状固定', () => {
      const err = new ProfileEditError([profileError('unmanaged-field', 'groups', '未纳管')]);
      assert.deepEqual(toProfileErrorPayload(err), {
        ok: false,
        errors: [{ path: 'groups', code: 'unmanaged-field', message: '未纳管' }]
      });
      assert.deepEqual(toProfileErrorPayload([profileError('invalid-type', 'x', 'bad')]), {
        ok: false,
        errors: [{ path: 'x', code: 'invalid-type', message: 'bad' }]
      });
    });
  });

  describe('applyProfilePatch 三态语义与白名单', () => {
    it('未出现=保持原值、出现=覆盖、null=删键回退默认；不修改入参', () => {
      const current = {
        enableDedupe: false,
        enableNodeRename: true,
        groups: [{ ref: 'ai' }],
        routing: [{ preset: 'ai' }],
        pools: ['HK']
      };
      const snapshot = JSON.parse(JSON.stringify(current));
      const next = applyProfilePatch(current, {
        enableDedupe: true,
        renameTemplate: '[{region}] {index}',
        enableNodeRename: null
      });

      assert.equal(next.enableDedupe, true);
      assert.equal(next.renameTemplate, '[{region}] {index}');
      assert.equal(Object.prototype.hasOwnProperty.call(next, 'enableNodeRename'), false);
      assert.deepEqual(next.groups, current.groups);
      assert.deepEqual(next.routing, current.routing);
      assert.deepEqual(next.pools, current.pools);
      assert.deepEqual(current, snapshot, 'current 不得被修改');
      assert.notEqual(next, current);
    });

    it('空 patch 仅返回克隆，空数组显式清空列表，null 删除数组键', () => {
      const current = { subscriptions: [{ url: 'https://sub.example.com/a' }], pools: ['HK'] };
      const unchanged = applyProfilePatch(current, {});
      assert.deepEqual(unchanged, current);
      assert.notEqual(unchanged.subscriptions, current.subscriptions);

      const cleared = applyProfilePatch(current, { subscriptions: [] });
      assert.deepEqual(cleared.subscriptions, []);
      assert.deepEqual(current.subscriptions, [{ url: 'https://sub.example.com/a' }]);

      const deleted = applyProfilePatch(current, { subscriptions: null });
      assert.equal(Object.prototype.hasOwnProperty.call(deleted, 'subscriptions'), false);
    });

    it('未知字段 / 未纳管 profile 字段 / server 字段全部拒绝并带 path+code', () => {
      const errors = captureProfileEditError(() => applyProfilePatch({}, {
        include: ['fragment.yaml'],
        groups: [{ ref: 'ai' }],
        routing: [{ preset: 'ai' }],
        maxConcurrentBuilds: 8,
        notAField: true
      }));
      assert.equal(findError(errors, 'server-field')?.path, 'include');
      assert.equal(errors.filter(e => e.code === 'server-field').length, 2);
      assert.equal(findError(errors, 'unmanaged-field')?.path, 'groups');
      assert.ok(errors.some(e => e.code === 'unmanaged-field' && e.path === 'routing'));
      assert.equal(findError(errors, 'unknown-field')?.path, 'notAField');
    });

    it('类型错误、非稳健 patch 入参被拒绝', () => {
      let errors = captureProfileEditError(() => applyProfilePatch({}, { enableDedupe: 'yes' }));
      assert.equal(errors[0].code, 'invalid-type');
      errors = captureProfileEditError(() => applyProfilePatch({}, { subscriptions: 'not-array' }));
      assert.equal(errors[0].path, 'subscriptions');
      errors = captureProfileEditError(() => applyProfilePatch({}, null));
      assert.equal(errors[0].code, 'invalid-patch');
      errors = captureProfileEditError(() => applyProfilePatch(null, {}));
      assert.equal(errors[0].code, 'invalid-config');
    });

    it('打码占位符不得回写（含旧式 https://*** 形态）', () => {
      const errors = captureProfileEditError(() => applyProfilePatch({}, {
        subscriptions: [
          { url: `https://${PROFILE_REDACT_PLACEHOLDER}`, tag: 'a' },
          { url: 'https://***', tag: 'b' },
          { url: 'https://sub.example.com/ok', tag: 'c' }
        ]
      }));
      assert.equal(errors.length, 2);
      assert.ok(errors.every(e => e.code === 'masked-value'));
      assert.deepEqual(errors.map(e => e.path), ['subscriptions[0].url', 'subscriptions[1].url']);
      assert.throws(
        () => assertProfileConfigSafe({ subscriptions: [{ url: `https://${PROFILE_REDACT_PLACEHOLDER}` }] }),
        /打码占位符/
      );
    });
  });

  describe('分流预设开关 routingPresets', () => {
    it('缺省路由按默认表推导各预设状态', () => {
      const state = getRoutingPresetSwitches({});
      assert.equal(state.subscription, true);
      assert.equal(state.ai, true);
      assert.equal(state.streaming, true);
      assert.equal(state.final, true);
      assert.equal(state.social, false);
      assert.equal(state.quic, false);
      assert.equal(state.ads, false);
      assert.equal(state.process, false);
      assert.equal(Object.keys(state).length, 15);
    });

    it('关闭已有预设写 disabled，开启未出现预设按稳定顺序插入，保留自定义条目', () => {
      const current = {
        routing: [
          { preset: 'subscription' },
          { service: 'ad-block' },
          { preset: 'ai' },
          { preset: 'streaming', to: '流媒体组' },
          { rule: 'DOMAIN,custom.example', to: 'DIRECT' },
          { preset: 'game' },
          { preset: 'final' }
        ],
        groups: [{ ref: 'ai' }]
      };
      const snapshot = JSON.parse(JSON.stringify(current));
      const next = applyProfilePatch(current, { routingPresets: { ai: false, social: true, game: true } });

      const aiEntry = next.routing.find(e => e.preset === 'ai');
      assert.equal(aiEntry.disabled, true);
      const socialIndex = next.routing.findIndex(e => e.preset === 'social');
      const gameIndex = next.routing.findIndex(e => e.preset === 'game');
      assert.ok(socialIndex > 0 && socialIndex < gameIndex, 'social 应插在 streaming 之后、game 之前');
      assert.deepEqual(next.routing.find(e => e.preset === 'streaming'), { preset: 'streaming', to: '流媒体组' });
      assert.ok(next.routing.some(e => e.rule === 'DOMAIN,custom.example'));
      assert.deepEqual(next.groups, current.groups);
      assert.deepEqual(current, snapshot, '不得修改入参');
    });

    it('缺省 routing 时不物化配置：开关与默认一致则不改 routing，变化时才生成覆盖表', () => {
      const noop = applyProfilePatch({}, { routingPresets: { ai: true, quic: false } });
      assert.equal(Object.prototype.hasOwnProperty.call(noop, 'routing'), false);

      const disabled = applyProfilePatch({}, { routingPresets: { ai: false } });
      assert.ok(Array.isArray(disabled.routing));
      assert.equal(disabled.routing.find(e => e.preset === 'ai').disabled, true);
      assert.equal(disabled.routing.find(e => e.preset === 'final').disabled, undefined);
    });

    it('重新开启预设移除 disabled；direction 限定条目不被开关误伤', () => {
      const current = {
        routing: [
          { preset: 'ai', direction: 'split', to: '直连组' },
          { preset: 'ai', disabled: true },
          { preset: 'final' }
        ]
      };
      const next = applyProfilePatch(current, { routingPresets: { ai: true } });
      assert.equal(next.routing[0].to, '直连组');
      assert.equal(next.routing[0].disabled, undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(next.routing[1], 'disabled'), false);
      assert.deepEqual(current.routing[1], { preset: 'ai', disabled: true });
    });

    it('未知预设、非法开关类型、routing 非数组与 null 重置语义', () => {
      let errors = captureProfileEditError(() => applyProfilePatch({}, { routingPresets: { nope: true } }));
      assert.equal(errors[0].code, 'unknown-preset');
      assert.equal(errors[0].path, 'routingPresets.nope');

      errors = captureProfileEditError(() => applyProfilePatch({}, { routingPresets: { ai: 'yes' } }));
      assert.equal(errors[0].code, 'invalid-type');

      errors = captureProfileEditError(() => applyProfilePatch({}, { routingPresets: ['ai'] }));
      assert.equal(errors[0].code, 'invalid-type');

      errors = captureProfileEditError(() => applyProfilePatch({ routing: 'bad' }, { routingPresets: { ai: true } }));
      assert.equal(errors[0].code, 'invalid-config');
      assert.equal(errors[0].path, 'routing');

      const current = { routing: [{ preset: 'ai', disabled: true }, { preset: 'final' }], pools: ['HK'] };
      const reset = applyProfilePatch(current, { routingPresets: null });
      assert.equal(Object.prototype.hasOwnProperty.call(reset, 'routing'), false);
      assert.deepEqual(reset.pools, ['HK']);
    });
  });

  describe('patchProfileConfigDocument - YAML 局部更新保留注释与未纳管字段', () => {
    it('只更新脏字段对应节点，未纳管字段/注释/顺序保持', () => {
      const raw = [
        '# 我的配置头',
        'enableDedupe: false # 行尾注释',
        'groups:',
        '  - ref: ai # 组注释',
        'subscriptions:',
        '  - url: https://sub.example.com/old',
        '    tag: keep',
        'pools: [HK]'
      ].join('\n') + '\n';
      const patch = {
        enableDedupe: true,
        subscriptions: [{ url: 'https://sub.example.com/new', tag: 'new' }]
      };
      const { text, config } = patchProfileConfigDocument(raw, patch);

      assert.equal(config.enableDedupe, true);
      assert.deepEqual(config.subscriptions, [{ url: 'https://sub.example.com/new', tag: 'new' }]);
      assert.match(text, /# 我的配置头/);
      assert.match(text, /# 行尾注释/);
      assert.match(text, /# 组注释/);
      assert.match(text, /enableDedupe: true/);
      assert.match(text, /groups:\s*\n\s*- ref: ai/);
      assert.match(text, /pools: \[HK\]/);
      const reparsed = yaml.parse(text);
      assert.deepEqual(reparsed.groups, [{ ref: 'ai' }]);
      assert.deepEqual(reparsed.pools, ['HK']);
    });

    it('null 删除键、空文档可写入；坏 YAML / 含 server 字段原文拒绝', () => {
      const raw = '# 头\nenableDedupe: true\npools: [HK]\n';
      const deleted = patchProfileConfigDocument(raw, { enableDedupe: null });
      assert.equal(Object.prototype.hasOwnProperty.call(yaml.parse(deleted.text), 'enableDedupe'), false);
      assert.match(deleted.text, /# 头/);
      assert.deepEqual(yaml.parse(deleted.text).pools, ['HK']);

      const empty = patchProfileConfigDocument('', { enableDedupe: true });
      assert.deepEqual(yaml.parse(empty.text), { enableDedupe: true });

      const errors = captureProfileEditError(() => patchProfileConfigDocument('include: [x.yaml]\n', {}));
      assert.equal(errors[0].code, 'server-field');
      assert.equal(errors[0].path, 'include');

      assert.throws(
        () => patchProfileConfigDocument('enableDedupe: [unclosed\n', { enableDedupe: true }),
        (err) => err instanceof ProfileEditError && err.errors[0].code === 'invalid-config'
      );
    });
  });

  describe('validateProfileDraft - 保存/预览共用静态校验入口', () => {
    it('合法草稿返回归一化副本且不修改入参、不写盘', () => {
      const draft = {
        enableDedupe: true,
        subscriptions: [{ url: 'https://sub.example.com/link', tag: 'main' }],
        routing: [{ preset: 'ai' }, { preset: 'final' }]
      };
      const snapshot = JSON.parse(JSON.stringify(draft));
      const resolved = validateProfileDraft(draft, { maxSubscriptions: 5 });
      assert.equal(resolved.enableDedupe, true);
      assert.equal(resolved.enableNodeRename, true);
      assert.ok(Array.isArray(resolved.routing));
      assert.deepEqual(draft, snapshot);
    });

    it('server 字段 / 未知字段 / 超配额给出结构化错误', () => {
      let errors = captureProfileEditError(() => validateProfileDraft({ include: ['x.yaml'] }));
      assert.equal(errors[0].code, 'server-field');
      assert.equal(errors[0].path, 'include');

      errors = captureProfileEditError(() => validateProfileDraft({ nope: 1 }));
      assert.equal(errors[0].code, 'unknown-field');
      assert.equal(errors[0].path, 'nope');

      errors = captureProfileEditError(() => validateProfileDraft({
        subscriptions: [
          { url: 'https://sub.example.com/1' },
          { url: 'https://sub.example.com/2' },
          { url: 'https://sub.example.com/3' }
        ]
      }, { maxSubscriptions: 2 }));
      assert.equal(errors[0].code, 'quota-exceeded');
      assert.equal(errors[0].path, 'subscriptions');
    });

    it('groups / routing schema 错误带字段路径', () => {
      let errors = captureProfileEditError(() => validateProfileDraft({
        routing: [{ preset: 'nope' }, { preset: 'final' }]
      }));
      assert.equal(errors[0].code, 'invalid-config');
      assert.equal(errors[0].path, 'routing[0].preset');

      errors = captureProfileEditError(() => validateProfileDraft({
        groups: [{ name: '坏组', type: 'select', match: { nope: 1 } }]
      }));
      assert.equal(errors[0].code, 'invalid-config');
      assert.ok(errors[0].path.startsWith('groups[0]'), `实际 path: ${errors[0].path}`);
    });

    it('时间字段归一化失败给出字段路径', () => {
      const errors = captureProfileEditError(() => validateProfileDraft({ fetchTimeout: 'abc' }));
      assert.equal(errors[0].code, 'invalid-config');
      assert.equal(errors[0].path, 'fetchTimeout');
    });

    it('订阅 URL 做同步字面量 SSRF 预检（回环/私网拒绝，不触网）', () => {
      let errors = captureProfileEditError(() => validateProfileDraft({
        subscriptions: [{ url: 'http://127.0.0.1:8080/sub' }]
      }));
      assert.equal(errors[0].code, 'unsafe-url');
      assert.equal(errors[0].path, 'subscriptions[0].url');

      errors = captureProfileEditError(() => validateProfileDraft({
        subscriptions: [{ url: 'http://localhost/sub' }]
      }));
      assert.equal(errors[0].code, 'unsafe-url');
      assert.equal(errors[0].path, 'subscriptions[0].url');

      errors = captureProfileEditError(() => validateProfileDraft({
        subscriptions: [
          { url: 'http://10.0.0.1/a' },
          { url: 'https://sub.example.com/ok' },
          { url: 'http://[::1]/b' }
        ]
      }));
      assert.equal(errors.length, 2);
      assert.deepEqual(errors.map(e => e.code), ['unsafe-url', 'unsafe-url']);
    });
  });
});
