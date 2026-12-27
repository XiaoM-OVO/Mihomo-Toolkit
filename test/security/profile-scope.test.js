/**
 * 多租户 Phase 1：字段 scope 归属与 profile 配置/登记表 fail-closed 校验
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  FIELDS,
  SERVER_SCOPE_FIELDS,
  PROFILE_SCOPE_FIELDS,
  INLINE_URI_SCHEMES
} = require('../../src/data');
const {
  DEFAULT_PROFILE_LIMITS,
  generateToken,
  hashToken,
  isValidProfileId,
  resolveProfilesDir,
  getProfilesRoot,
  getProfileConfigPath,
  resolveProfileConfigPath,
  parseRegistryDocument,
  loadRegistry,
  saveRegistry,
  assertProfileConfigSafe,
  extractProfileScopeConfig,
  parseProfileConfigContent,
  createProfileTemplate,
  writeProfileConfigFile
} = require('../../src/config/profiles');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-profile-scope-'));
}

describe('【Security】多租户字段范围与 profile 加载 fail-closed (profile-scope)', () => {
  describe('field-registry - scope 维度（与服务端/用户层权威清单一致）', () => {
    it('每个登记字段都有且仅有 scope: server | profile，且与派生集合一致', () => {
      for (const field of FIELDS) {
        assert.ok(field.scope === 'server' || field.scope === 'profile', `${field.key} 缺少合法 scope`);
      }
      assert.deepEqual(
        FIELDS.filter(f => f.scope === 'server').map(f => f.key).sort(),
        [...SERVER_SCOPE_FIELDS].sort()
      );
      assert.deepEqual(
        FIELDS.filter(f => f.scope === 'profile').map(f => f.key).sort(),
        [...PROFILE_SCOPE_FIELDS].sort()
      );
    });

    it('服务端级字段清单包含鉴权/挂载/本机路径/DNS/配额，不能被用户层写入', () => {
      const server = new Set(SERVER_SCOPE_FIELDS);
      const mustServer = [
        'include', 'servicesConfigFile', 'authToken', 'logLevel', 'output', 'security',
        'maxConcurrentBuilds', 'refreshCooldown', 'autoRefreshInterval', 'enableWarmup',
        'enableUrlParams', 'allowedHosts', 'trustedProxies', 'hosts', 'nameserverPolicy',
        'trustedHostDomains', 'allowInternalHosts', 'fetchProxyPort', 'fetchProxyStrategy',
        'dnsListen', 'dnsAllowNonLoopback', 'dnsDefault', 'dnsDirect', 'dnsProxy', 'dnsServer'
      ];
      for (const key of mustServer) {
        assert.ok(server.has(key), `${key} 必须归属 scope: server`);
      }
      for (const field of FIELDS) {
        if (field.key.startsWith('dns')) {
          assert.equal(field.scope, 'server', `${field.key}（dns*）必须归属 scope: server`);
        }
      }
    });

    it('业务字段允许用户层编辑，scope 与 trust 相互独立', () => {
      const profile = new Set(PROFILE_SCOPE_FIELDS);
      for (const key of [
        'subscriptions', 'routing', 'groups', 'pools', 'exemptGroups',
        'customRuleProviders', 'customServices', 'enableNodeRename', 'renameTemplate'
      ]) {
        assert.ok(profile.has(key), `${key} 必须归属 scope: profile`);
      }
      const byKey = new Map(FIELDS.map(f => [f.key, f]));
      assert.equal(byKey.get('routing').trust, 'local');
      assert.equal(byKey.get('routing').scope, 'profile');
      assert.equal(byKey.get('groups').trust, 'local');
      assert.equal(byKey.get('groups').scope, 'profile');
      assert.equal(byKey.get('include').trust, 'local');
      assert.equal(byKey.get('include').scope, 'server');
      assert.equal(byKey.get('servicesConfigFile').trust, 'local');
      assert.equal(byKey.get('servicesConfigFile').scope, 'server');
    });
  });

  describe('assertProfileConfigSafe - 默认拒绝 + server 字段硬拒绝', () => {
    const okConfig = {
      subscriptions: [
        { uri: 'ss://YWVzLTI1Ni1nY206cA@198.51.100.1:443#HK' },
        { url: 'https://sub.example.com/link' }
      ],
      routing: true,
      pools: ['HK'],
      exemptGroups: ['常驻']
    };

    it('允许 scope: profile 字段与 http(s)/内联节点订阅', () => {
      assert.equal(assertProfileConfigSafe(okConfig), okConfig);
    });

    it('未登记字段默认拒绝', () => {
      assert.throws(
        () => assertProfileConfigSafe({ unknownField: true }),
        /未知字段/
      );
      assert.throws(
        () => assertProfileConfigSafe({ maxConcurrentBuilds: 4 }),
        /服务端级字段|scope: server/
      );
    });

    it('server 字段出现在用户层时一律拒绝（含 include / servicesConfigFile / authToken / dns*）', () => {
      const forbidden = [
        { include: ['./extra.yaml'] },
        { servicesConfigFile: './services.js' },
        { authToken: 'secret' },
        { hosts: { 'example.com': '1.2.3.4' } },
        { dnsDefault: '223.5.5.5' },
        { dnsListen: '127.0.0.1:1053' },
        { security: { maxTotalNodes: 100 } },
        { output: 'out.yaml' },
        { maxConcurrentBuilds: 99 },
        { enableUrlParams: true },
        { allowedHosts: ['example.com'] },
        { trustedProxies: ['127.0.0.1/8'] }
      ];
      for (const cfg of forbidden) {
        const key = Object.keys(cfg)[0];
        assert.throws(
          () => assertProfileConfigSafe(cfg),
          /服务端级字段|scope: server/,
          `${key} 必须被拒绝`
        );
      }
    });

    it('subscriptions 只接受 http(s) URL；拒绝 file:// / 本地路径 / 非白名单内联协议', () => {
      const badUrls = [
        'file:///etc/passwd',
        'ftp://example.com/sub',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        '../sub.yaml',
        ''
      ];
      for (const url of badUrls) {
        assert.throws(
          () => assertProfileConfigSafe({ subscriptions: [{ url }] }),
          /url/,
          `url=${url} 必须被拒绝`
        );
      }
      for (const scheme of INLINE_URI_SCHEMES) {
        assert.doesNotThrow(
          () => assertProfileConfigSafe({ subscriptions: [{ uri: `${scheme}://placeholder` }] })
        );
      }
      assert.throws(
        () => assertProfileConfigSafe({ subscriptions: [{ uri: 'file:///etc/passwd' }] }),
        /不允许的协议/
      );
      assert.throws(
        () => assertProfileConfigSafe({ subscriptions: 'not-an-array' }),
        /subscriptions 必须是数组/
      );
    });

    it('maxSubscriptions 超配额拒绝', () => {
      const cfg = { subscriptions: [{ uri: 'ss://a' }, { uri: 'ss://b' }] };
      assert.doesNotThrow(() => assertProfileConfigSafe(cfg, { maxSubscriptions: 2 }));
      assert.throws(
        () => assertProfileConfigSafe(cfg, { maxSubscriptions: 1 }),
        /超过配额上限 1/
      );
    });
  });

  describe('配置解析/抽取/模板/原子写入', () => {
    it('extractProfileScopeConfig 仅保留 scope: profile 字段', () => {
      const extracted = extractProfileScopeConfig({
        include: ['./x.yaml'],
        authToken: 'secret',
        logLevel: 'debug',
        subscriptions: [{ uri: 'ss://a' }],
        routing: false,
        pools: ['HK']
      });
      assert.deepEqual(extracted, {
        subscriptions: [{ uri: 'ss://a' }],
        routing: false,
        pools: ['HK']
      });
    });

    it('parseProfileConfigContent 空内容视为空对象；语法错误/非法字段抛错', () => {
      assert.deepEqual(parseProfileConfigContent(''), {});
      assert.deepEqual(parseProfileConfigContent('   \n'), {});
      assert.throws(() => parseProfileConfigContent('subscriptions: [\n  - uri: x'), /解析失败/);
      assert.throws(() => parseProfileConfigContent('include:\n  - ./x.yaml\n'), /服务端级字段/);
    });

    it('createProfileTemplate 只含 profile 字段且剔除 example.com 占位订阅', () => {
      const template = createProfileTemplate();
      const profileSet = new Set(PROFILE_SCOPE_FIELDS);
      for (const key of Object.keys(template)) {
        assert.ok(profileSet.has(key), `模板含非 profile 字段：${key}`);
      }
      assert.ok(Array.isArray(template.subscriptions));
      const serialized = JSON.stringify(template.subscriptions);
      assert.equal(serialized.includes('example.com'), false);
    });

    it('writeProfileConfigFile 落盘后可由 parseProfileConfigContent 读回', () => {
      const dir = makeTmpDir();
      try {
        const file = path.join(dir, 'profile.yaml');
        writeProfileConfigFile(file, {
          subscriptions: [{ uri: 'ss://YWVzLTI1Ni1nY206cA@198.51.100.1:443#HK' }],
          routing: false
        });
        const back = parseProfileConfigContent(fs.readFileSync(file, 'utf-8'));
        assert.deepEqual(back, {
          subscriptions: [{ uri: 'ss://YWVzLTI1Ni1nY206cA@198.51.100.1:443#HK' }],
          routing: false
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('路径约束与 registry 原子存取', () => {
    it('profile id 正则只允许小写字母/数字/下划线/短横线，长度 1-32', () => {
      for (const id of ['a', 'alice-01', 'a_b_c', '0'.repeat(32)]) {
        assert.equal(isValidProfileId(id), true, `${id} 应合法`);
      }
      for (const id of ['', 'Alice', 'a/b', '../evil', 'a.b', 'a'.repeat(33), 'a b']) {
        assert.equal(isValidProfileId(id), false, `${id} 应非法`);
      }
      assert.throws(() => getProfileConfigPath('/tmp/profiles', '../evil'), /非法 profile id/);
    });

    it('resolveProfileConfigPath 拒绝目录逃逸/绝对外部路径/非 YAML 扩展名', () => {
      const dir = makeTmpDir();
      try {
        for (const bad of ['../outside.yaml', 'profiles/../../outside.yaml', '/etc/passwd.yaml', './profiles/a.txt', '']) {
          assert.throws(() => resolveProfileConfigPath(dir, bad), /Profile/, `应拒绝 ${bad}`);
        }
        const ok = resolveProfileConfigPath(dir, './profiles/alice.yaml');
        assert.equal(ok.relativePath, './profiles/alice.yaml');
        assert.equal(ok.absPath, path.join(getProfilesRoot(dir), 'alice.yaml'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('resolveProfileConfigPath 拒绝符号链接逃逸出 profiles 目录', () => {
      const dir = makeTmpDir();
      const outside = makeTmpDir();
      try {
        fs.mkdirSync(getProfilesRoot(dir), { recursive: true });
        const secret = path.join(outside, 'secret.yaml');
        fs.writeFileSync(secret, 'subscriptions: []\n');
        const link = path.join(getProfilesRoot(dir), 'link.yaml');
        try {
          fs.symlinkSync(secret, link, 'file');
        } catch (err) {
          if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'UNKNOWN')) return;
          throw err;
        }
        assert.throws(
          () => resolveProfileConfigPath(dir, './profiles/link.yaml'),
          /符号链接|逃逸/
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('generateToken / hashToken：明文只带前缀，落盘只存 sha256 哈希', () => {
      const t1 = generateToken();
      const t2 = generateToken();
      assert.match(t1, /^mtk_[A-Za-z0-9_-]{43}$/);
      assert.notEqual(t1, t2);
      const h1 = hashToken(t1);
      assert.match(h1, /^sha256:[0-9a-f]{64}$/);
      assert.equal(h1, hashToken(t1));
      assert.equal(h1.includes(t1), false);
    });

    it('registry 缺失返回 exists=false；保存后可加载且不落 token 明文/绝对路径', () => {
      const dir = makeTmpDir();
      try {
        assert.deepEqual(
          { exists: loadRegistry(dir).exists },
          { exists: false }
        );
        const token = generateToken();
        const entries = [{
          id: 'alice',
          name: 'Alice',
          role: 'user',
          tokenHash: hashToken(token),
          config: './profiles/alice.yaml',
          disabled: false,
          limits: { maxConcurrentBuilds: 3, maxSubscriptions: 5 }
        }];
        fs.mkdirSync(getProfilesRoot(dir), { recursive: true });
        fs.writeFileSync(path.join(getProfilesRoot(dir), 'alice.yaml'), 'subscriptions: []\n');
        saveRegistry(dir, entries);
        const rawRegistry = fs.readFileSync(path.join(dir, 'registry.yaml'), 'utf-8');
        assert.equal(rawRegistry.includes(token), false, 'registry 不得含 token 明文');
        assert.equal(rawRegistry.includes(dir), false, 'registry 不得含 profilesDir 绝对路径');

        const loaded = loadRegistry(dir, { verifyFiles: true });
        assert.equal(loaded.exists, true);
        assert.equal(loaded.entries.length, 1);
        const entry = loaded.entries[0];
        assert.equal(entry.id, 'alice');
        assert.equal(entry.role, 'user');
        assert.equal(entry.tokenHash, hashToken(token));
        assert.equal(entry.disabled, false);
        assert.deepEqual(entry.limits, { maxConcurrentBuilds: 3, maxSubscriptions: 5 });
        assert.equal(entry.relativePath, './profiles/alice.yaml');
        assert.equal(loaded.byId.get('alice').id, 'alice');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('registry 结构非法时 fail-closed 抛错（重复 id/hash、坏哈希、未知字段、非法配额）', () => {
      const dir = makeTmpDir();
      try {
        const baseEntry = {
          id: 'alice',
          name: 'Alice',
          role: 'user',
          tokenHash: hashToken('mtk_test_token_value'),
          config: './profiles/alice.yaml',
          disabled: false,
          limits: { ...DEFAULT_PROFILE_LIMITS }
        };
        assert.doesNotThrow(() => parseRegistryDocument({ profiles: [baseEntry] }, dir));
        assert.throws(() => parseRegistryDocument([], dir), /顶层必须是对象/);
        assert.throws(() => parseRegistryDocument({ profiles: [], extra: 1 }, dir), /未知顶层字段/);
        assert.throws(() => parseRegistryDocument({ profiles: {} }, dir), /必须是数组/);
        assert.throws(
          () => parseRegistryDocument({ profiles: [baseEntry, { ...baseEntry }] }, dir),
          /id 重复/
        );
        assert.throws(
          () => parseRegistryDocument({ profiles: [baseEntry, { ...baseEntry, id: 'bob' }] }, dir),
          /tokenHash.*重复/
        );
        assert.throws(
          () => parseRegistryDocument({ profiles: [{ ...baseEntry, tokenHash: 'md5:123' }] }, dir),
          /tokenHash 格式/
        );
        assert.throws(
          () => parseRegistryDocument({ profiles: [{ ...baseEntry, role: 'root' }] }, dir),
          /role 必须是 admin 或 user/
        );
        assert.throws(
          () => parseRegistryDocument({ profiles: [{ ...baseEntry, extra: true }] }, dir),
          /未知字段/
        );
        assert.throws(
          () => parseRegistryDocument({ profiles: [{ ...baseEntry, limits: { maxConcurrentBuilds: 0 } }] }, dir),
          /正整数/
        );
        assert.throws(
          () => parseRegistryDocument({ profiles: [{ ...baseEntry, limits: { unknown: 1 } }] }, dir),
          /未知配额字段/
        );
        assert.throws(
          () => parseRegistryDocument({ profiles: [{ ...baseEntry, disabled: 'yes' }] }, dir),
          /disabled 必须是布尔值/
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('registry 文件损坏或 verifyFiles 缺文件时拒绝加载', () => {
      const dir = makeTmpDir();
      try {
        fs.writeFileSync(path.join(dir, 'registry.yaml'), 'profiles: [\n  - id: alice\n');
        assert.throws(() => loadRegistry(dir), /解析失败/);
        fs.writeFileSync(path.join(dir, 'registry.yaml'), 'profiles:\n  - id: alice\n    config: ./profiles/alice.yaml\n');
        assert.throws(() => loadRegistry(dir, { verifyFiles: true }), /配置文件不存在/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('resolveProfilesDir 优先级：options.profilesDir > env.PROFILES_DIR > 默认 ./data', () => {
    assert.equal(resolveProfilesDir({ profilesDir: './custom', env: { PROFILES_DIR: './from-env' } }), path.resolve('./custom'));
    assert.equal(resolveProfilesDir({ env: { PROFILES_DIR: './from-env' } }), path.resolve('./from-env'));
    assert.equal(resolveProfilesDir({ env: { PROFILES_DIR: '' } }), path.resolve(process.cwd(), 'data'));
  });
});
