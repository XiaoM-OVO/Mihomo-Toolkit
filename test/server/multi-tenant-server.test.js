/**
 * 多租户 Phase 1：registry / profile 鉴权、隔离、配额、fail-closed 与热重载
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const yaml = require('yaml');
const { startServer } = require('../../src/targets/server');
const {
  generateToken,
  hashToken,
  saveRegistry,
  getProfilesRoot,
  getProfileConfigPath,
  writeProfileConfigFile,
  DEFAULT_PROFILE_LIMITS
} = require('../../src/config/profiles');

const silentLogger = {
  debug() {}, info() {}, warn() {}, error() {}, success() {}, log() {},
  child() { return this; }, isLevelEnabled() { return false; }
};

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-multi-tenant-'));
}

function makeProfileConfigDir(profilesDir) {
  fs.mkdirSync(getProfilesRoot(profilesDir), { recursive: true });
}

function inlineNode(name, server = '198.51.100.1') {
  return {
    name: `🇭🇰 香港 ${name}`,
    type: 'ss',
    server,
    port: 443,
    cipher: 'aes-256-gcm',
    password: 'p'
  };
}

/**
 * 创建多租户测试环境：根 config.yaml + profilesDir 下的 profile 配置与 registry.yaml
 * @param {{ rootConfig?: object, profiles?: Array<object> }} spec
 */
function setupMultiTenant(spec = {}) {
  const dir = makeTmpDir();
  const profilesDir = path.join(dir, 'data');
  const rootConfigPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(rootConfigPath, yaml.stringify({
    logLevel: 'silent',
    enableWarmup: false,
    ...(spec.rootConfig || {})
  }), 'utf-8');
  makeProfileConfigDir(profilesDir);

  const entries = [];
  const tokens = new Map();
  for (const profile of spec.profiles || []) {
    const token = profile.token || generateToken();
    tokens.set(profile.id, token);
    const configPath = getProfileConfigPath(profilesDir, profile.id);
    if (profile.missing !== true) {
      if (profile.raw !== undefined) {
        fs.writeFileSync(configPath, profile.raw, 'utf-8');
      } else {
        writeProfileConfigFile(configPath, profile.config || { subscriptions: [] });
      }
    }
    entries.push({
      id: profile.id,
      name: profile.name || profile.id,
      role: profile.role || 'user',
      tokenHash: token ? hashToken(token) : '',
      config: `./profiles/${profile.id}.yaml`,
      disabled: profile.disabled === true,
      limits: { ...DEFAULT_PROFILE_LIMITS, ...(profile.limits || {}) }
    });
  }
  if (entries.length > 0) saveRegistry(profilesDir, entries);
  return { dir, profilesDir, rootConfigPath, tokens, entries };
}

async function startTestServer(options) {
  const originalAuthToken = process.env.AUTH_TOKEN;
  delete process.env.AUTH_TOKEN;
  const server = startServer({
    port: 0,
    logger: silentLogger,
    registerSignalHandlers: false,
    ...options
  });
  if (!server.listening) {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
  }
  const port = server.address().port;
  const restore = () => {
    if (originalAuthToken !== undefined) process.env.AUTH_TOKEN = originalAuthToken;
  };
  return {
    server,
    port,
    async close() {
      await server.closeGracefully(5000);
      restore();
    }
  };
}

function get(port, pathStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathStr,
        method: 'GET',
        headers: { Connection: 'close', ...headers },
        agent: false
      },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function tokenQuery(token) {
  return `token=${encodeURIComponent(token)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function subYaml(nodeName, server = '198.51.100.9') {
  return `proxies:\n  - name: ${JSON.stringify(`🇭🇰 香港 ${nodeName}`)}\n    type: ss\n    server: ${server}\n    port: 443\n    cipher: aes-256-gcm\n    password: p\n`;
}

describe('【Server】多租户 Phase 1：鉴权隔离、配额与热重载 (multi-tenant-server)', () => {
  it('registry - 双 profile 输出/缓存/健康隔离，未鉴权 healthz 仅返回聚合', async () => {
    const adminToken = generateToken();
    const aliceToken = generateToken();
    const bobToken = generateToken();
    const carolToken = generateToken();
    const legacyToken = generateToken();

    const env = setupMultiTenant({
      rootConfig: {
        authToken: legacyToken,
        subscriptions: [inlineNode('ROOT-LEGACY-NODE', '198.51.100.10')]
      },
      profiles: [
        { id: 'admin', role: 'admin', name: '管理员', token: adminToken, config: { subscriptions: [inlineNode('ADMIN-NODE', '198.51.100.11')] } },
        { id: 'alice', role: 'user', name: 'Alice', token: aliceToken, config: { subscriptions: [inlineNode('ALICE-NODE', '198.51.100.12')] } },
        { id: 'bob', role: 'user', name: 'Bob', token: bobToken, config: { subscriptions: [inlineNode('BOB-NODE', '198.51.100.13')] } },
        { id: 'carol', role: 'user', name: 'Carol', token: carolToken, disabled: true, config: { subscriptions: [inlineNode('CAROL-NODE', '198.51.100.14')] } }
      ]
    });
    const { port, close } = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir
    });
    try {
      // 两个 profile 各自得到自己的产物，首次均为 MISS，互不命中对方缓存
      const alice1 = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(alice1.status, 200, alice1.body);
      assert.match(alice1.body, /198\.51\.100\.12/);
      assert.doesNotMatch(alice1.body, /198\.51\.100\.13|198\.51\.100\.11/);
      assert.equal(alice1.headers['x-cache'], 'MISS');

      const bob1 = await get(port, `/sub?${tokenQuery(bobToken)}`);
      assert.equal(bob1.status, 200, bob1.body);
      assert.match(bob1.body, /198\.51\.100\.13/);
      assert.doesNotMatch(bob1.body, /198\.51\.100\.12|198\.51\.100\.11/);
      assert.equal(bob1.headers['x-cache'], 'MISS');

      const alice2 = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(alice2.status, 200);
      assert.equal(alice2.headers['x-cache'], 'HIT');
      assert.match(alice2.body, /198\.51\.100\.12/);

      const bob2 = await get(port, `/sub?${tokenQuery(bobToken)}`, {
        Authorization: `Bearer ${bobToken}`
      });
      assert.equal(bob2.status, 200);
      assert.equal(bob2.headers['x-cache'], 'HIT');
      assert.match(bob2.body, /198\.51\.100\.13/);

      // 停用 / 未知 token 一律 401
      const disabled = await get(port, `/sub?${tokenQuery(carolToken)}`);
      assert.equal(disabled.status, 401);
      const unknown = await get(port, `/sub?token=${encodeURIComponent(generateToken())}`);
      assert.equal(unknown.status, 401);

      // 旧 authToken 映射为隐藏 admin profile（根配置）
      const legacy = await get(port, `/sub?${tokenQuery(legacyToken)}`);
      assert.equal(legacy.status, 200, legacy.body);
      assert.match(legacy.body, /198\.51\.100\.10/);
      assert.doesNotMatch(legacy.body, /198\.51\.100\.12/);

      // /healthz：未鉴权 / 普通用户 / 无效 token 仅聚合，无 profile 列表和订阅计数
      for (const suffix of ['', `?${tokenQuery(aliceToken)}`, '?token=bad-token']) {
        const h = await get(port, `/healthz${suffix}`);
        assert.equal(h.status, 200);
        const json = JSON.parse(h.body);
        assert.equal(json.status, 'ok');
        assert.equal(json.profiles, undefined, '非 admin 不得看到 profile 明细');
        assert.equal(json.subscriptions, undefined, '非 admin 不得看到订阅计数');
        assert.equal(typeof json.cache, 'object');
        assert.equal(h.body.includes(aliceToken), false);
      }

      // admin token（registry admin / 旧 authToken）可看到 profile 健康快照
      for (const admin of [adminToken, legacyToken]) {
        const h = await get(port, `/healthz?${tokenQuery(admin)}`);
        assert.equal(h.status, 200);
        const json = JSON.parse(h.body);
        assert.ok(Array.isArray(json.profiles));
        const byId = new Map(json.profiles.map(p => [p.id, p]));
        assert.equal(byId.get('alice').cache.size, 1);
        assert.equal(byId.get('bob').cache.size, 1);
        assert.equal(byId.get('carol').disabled, true);
        assert.equal(h.body.includes(aliceToken), false);
      }

      // registry admin profile 自身可正常订阅
      const adminSub = await get(port, `/sub?${tokenQuery(adminToken)}`);
      assert.equal(adminSub.status, 200, adminSub.body);
      assert.match(adminSub.body, /198\.51\.100\.11/);
    } finally {
      await close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('hot-reload - profile 配置/registry 增删改即时生效，旧 token 立即失效', async () => {
    const aliceToken = generateToken();
    const bobToken = generateToken();
    const env = setupMultiTenant({
      profiles: [
        { id: 'alice', name: 'Alice', token: aliceToken, config: { subscriptions: [inlineNode('ALICE-V1', '198.51.100.21')] } },
        { id: 'bob', name: 'Bob', token: bobToken, config: { subscriptions: [inlineNode('BOB-NODE', '198.51.100.22')] } }
      ]
    });
    const { port, close } = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir
    });
    try {
      const v1 = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(v1.status, 200, v1.body);
      assert.match(v1.body, /198\.51\.100\.21/);

      // profile 用户层配置热重载（不重启服务）
      await sleep(40);
      writeProfileConfigFile(getProfileConfigPath(env.profilesDir, 'alice'), {
        subscriptions: [inlineNode('ALICE-V2', '198.51.100.23')]
      });
      const v2 = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(v2.status, 200, v2.body);
      assert.match(v2.body, /198\.51\.100\.23/);
      assert.doesNotMatch(v2.body, /198\.51\.100\.21/);

      // 轮换 token：旧 token 立即 401，新 token 生效
      await sleep(40);
      const aliceNewToken = generateToken();
      env.tokens.set('alice', aliceNewToken);
      const rotated = env.entries.map(entry => (
        entry.id === 'alice' ? { ...entry, tokenHash: hashToken(aliceNewToken) } : entry
      ));
      saveRegistry(env.profilesDir, rotated);
      env.entries.splice(0, env.entries.length, ...rotated);

      const oldTokenRes = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(oldTokenRes.status, 401);
      const newTokenRes = await get(port, `/sub?${tokenQuery(aliceNewToken)}`);
      assert.equal(newTokenRes.status, 200, newTokenRes.body);
      assert.match(newTokenRes.body, /198\.51\.100\.23/);

      // 停用账号后 token 立即失效
      await sleep(40);
      const disabledEntries = env.entries.map(entry => (
        entry.id === 'alice' ? { ...entry, disabled: true } : entry
      ));
      saveRegistry(env.profilesDir, disabledEntries);
      env.entries.splice(0, env.entries.length, ...disabledEntries);
      const disabledRes = await get(port, `/sub?${tokenQuery(aliceNewToken)}`);
      assert.equal(disabledRes.status, 401);

      // 从 registry 移除账号：token 不再有效，bob 不受影响
      await sleep(40);
      const removedEntries = env.entries.filter(entry => entry.id !== 'alice');
      saveRegistry(env.profilesDir, removedEntries);
      env.entries.splice(0, env.entries.length, ...removedEntries);
      const removedRes = await get(port, `/sub?${tokenQuery(aliceNewToken)}`);
      assert.equal(removedRes.status, 401);
      const bobRes = await get(port, `/sub?${tokenQuery(bobToken)}`);
      assert.equal(bobRes.status, 200);
      assert.match(bobRes.body, /198\.51\.100\.22/);

      // 新增账号热生效
      await sleep(40);
      const daveToken = generateToken();
      writeProfileConfigFile(getProfileConfigPath(env.profilesDir, 'dave'), {
        subscriptions: [inlineNode('DAVE-NODE', '198.51.100.24')]
      });
      const addedEntries = [...env.entries, {
        id: 'dave',
        name: 'Dave',
        role: 'user',
        tokenHash: hashToken(daveToken),
        config: './profiles/dave.yaml',
        disabled: false,
        limits: { ...DEFAULT_PROFILE_LIMITS }
      }];
      saveRegistry(env.profilesDir, addedEntries);
      env.entries.splice(0, env.entries.length, ...addedEntries);
      const daveRes = await get(port, `/sub?${tokenQuery(daveToken)}`);
      assert.equal(daveRes.status, 200, daveRes.body);
      assert.match(daveRes.body, /198\.51\.100\.24/);
    } finally {
      await close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('fail-closed - server 字段/坏 YAML/缺失配置/超配额 profile 拒绝请求且不波及其他 profile', async () => {
    const tokens = {
      include: generateToken(),
      services: generateToken(),
      auth: generateToken(),
      yaml: generateToken(),
      missing: generateToken(),
      overQuota: generateToken(),
      good: generateToken()
    };
    const env = setupMultiTenant({
      profiles: [
        { id: 'bad-include', token: tokens.include, raw: 'include:\n  - ./x.yaml\nsubscriptions: []\n' },
        { id: 'bad-services', token: tokens.services, raw: 'servicesConfigFile: ./services.js\n' },
        { id: 'bad-auth', token: tokens.auth, raw: 'authToken: hacked\n' },
        { id: 'bad-yaml', token: tokens.yaml, raw: 'subscriptions: [\n  - name: broken\n' },
        { id: 'bad-missing', token: tokens.missing, missing: true },
        {
          id: 'bad-quota',
          token: tokens.overQuota,
          limits: { maxSubscriptions: 1 },
          config: { subscriptions: [inlineNode('OVER-1', '198.51.100.31'), inlineNode('OVER-2', '198.51.100.32')] }
        },
        { id: 'good', token: tokens.good, config: { subscriptions: [inlineNode('GOOD-NODE', '198.51.100.33')] } }
      ]
    });
    const { port, close } = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir
    });
    try {
      for (const name of ['include', 'services', 'auth', 'yaml', 'missing', 'overQuota']) {
        const res = await get(port, `/sub?${tokenQuery(tokens[name])}`);
        assert.equal(res.status, 503, `${name} 应 fail-closed 返回 503，实际 ${res.status}`);
        assert.equal(res.headers['retry-after'], '5');
        assert.doesNotMatch(res.body, /[A-Za-z]:\\|\/tmp\/|profiles\//, `${name} 响应不得泄露本地路径`);
      }

      const goodRes = await get(port, `/sub?${tokenQuery(tokens.good)}`);
      assert.equal(goodRes.status, 200, goodRes.body);
      assert.match(goodRes.body, /198\.51\.100\.33/);

      // 修复损坏的 profile 配置后热重载恢复（loadError 清空）
      await sleep(40);
      writeProfileConfigFile(getProfileConfigPath(env.profilesDir, 'bad-include'), {
        subscriptions: [inlineNode('FIXED-NODE', '198.51.100.34')]
      });
      const fixed = await get(port, `/sub?${tokenQuery(tokens.include)}`);
      assert.equal(fixed.status, 200, fixed.body);
      assert.match(fixed.body, /198\.51\.100\.34/);
    } finally {
      await close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('parameter-restriction - 非 admin 参数化入口 403（os 保留），admin / 旧 admin 放行', async () => {
    const adminToken = generateToken();
    const aliceToken = generateToken();
    const legacyToken = generateToken();
    const env = setupMultiTenant({
      rootConfig: {
        authToken: legacyToken,
        subscriptions: [inlineNode('ROOT-NODE', '198.51.100.41')]
      },
      profiles: [
        { id: 'admin', role: 'admin', token: adminToken, config: { subscriptions: [inlineNode('ADMIN-NODE', '198.51.100.42')] } },
        { id: 'alice', role: 'user', token: aliceToken, config: { subscriptions: [inlineNode('ALICE-NODE', '198.51.100.43')] } }
      ]
    });
    const originalFetch = globalThis.fetch;
    const remoteUrl = 'http://93.184.216.34/sub.yaml';
    globalThis.fetch = async () => new Response(subYaml('ADMIN-REMOTE', '198.51.100.44'), { status: 200 });

    const { port, close } = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir
    });
    try {
      const encodedUrl = encodeURIComponent(remoteUrl);
      const encodedConfig = encodeURIComponent('http://93.184.216.34/config.yaml');
      const restrictedQueries = [
        `url=${encodedUrl}`,
        `config=${encodedConfig}`,
        'refresh=1',
        'force=1',
        'debug=1',
        'mode=nodes'
      ];
      for (const query of restrictedQueries) {
        const res = await get(port, `/sub?${tokenQuery(aliceToken)}&${query}`);
        assert.equal(res.status, 403, `user 携带 ${query} 必须 403，实际 ${res.status}`);
        assert.match(res.body, /only available to admin/);
      }

      // 普通 profile 不带参数 / 仅 ?os= 仍正常
      const plain = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(plain.status, 200, plain.body);
      assert.match(plain.body, /198\.51\.100\.43/);
      const osRes = await get(port, `/sub?${tokenQuery(aliceToken)}&os=ios`);
      assert.equal(osRes.status, 200, osRes.body);

      // registry admin 可使用 mode / url 参数化入口
      const adminMode = await get(port, `/sub?${tokenQuery(adminToken)}&mode=nodes`);
      assert.equal(adminMode.status, 200, adminMode.body);
      assert.match(adminMode.body, /198\.51\.100\.42/);
      const adminUrl = await get(port, `/sub?${tokenQuery(adminToken)}&url=${encodedUrl}`);
      assert.equal(adminUrl.status, 200, adminUrl.body);
      assert.match(adminUrl.body, /198\.51\.100\.44/);

      // 旧 authToken（隐藏 admin）同样放行参数化入口
      const legacyMode = await get(port, `/sub?${tokenQuery(legacyToken)}&mode=nodes`);
      assert.equal(legacyMode.status, 200, legacyMode.body);
      assert.match(legacyMode.body, /198\.51\.100\.41/);
    } finally {
      globalThis.fetch = originalFetch;
      await close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('concurrency - 单 profile 并发上限返回 429 且不影响其他 profile', async () => {
    const aliceToken = generateToken();
    const bobToken = generateToken();
    const env = setupMultiTenant({
      rootConfig: { maxConcurrentBuilds: 4 },
      profiles: [
        {
          id: 'alice',
          token: aliceToken,
          limits: { maxConcurrentBuilds: 1 },
          config: { subscriptions: [{ url: 'http://93.184.216.34/alice-slow', tag: 'SLOW' }] }
        },
        {
          id: 'bob',
          token: bobToken,
          limits: { maxConcurrentBuilds: 2 },
          config: { subscriptions: [inlineNode('BOB-NODE', '198.51.100.52')] }
        }
      ]
    });
    const originalFetch = globalThis.fetch;
    const started = deferred();
    const release = deferred();
    globalThis.fetch = async () => {
      started.resolve();
      await release.promise;
      return new Response(subYaml('ALICE-REMOTE', '198.51.100.53'), { status: 200 });
    };

    const { port, close } = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir
    });
    try {
      const firstAlice = get(port, `/sub?${tokenQuery(aliceToken)}`);
      await started.promise;

      const secondAlice = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(secondAlice.status, 429);
      assert.equal(secondAlice.headers['retry-after'], '5');
      assert.match(secondAlice.body, /profile concurrency limit/i);

      // alice 占满自身配额期间 bob 仍可正常构建
      const bobRes = await get(port, `/sub?${tokenQuery(bobToken)}`);
      assert.equal(bobRes.status, 200, bobRes.body);
      assert.match(bobRes.body, /198\.51\.100\.52/);

      release.resolve();
      const firstRes = await firstAlice;
      assert.equal(firstRes.status, 200, firstRes.body);
      assert.match(firstRes.body, /198\.51\.100\.53/);

      // 首轮结束后释放配额，再次请求恢复（命中缓存）
      const afterRes = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(afterRes.status, 200, afterRes.body);
      assert.equal(afterRes.headers['x-cache'], 'HIT');
    } finally {
      release.resolve();
      globalThis.fetch = originalFetch;
      await close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('concurrency - 全局并发上限返回 503（Retry-After 5）', async () => {
    const aliceToken = generateToken();
    const bobToken = generateToken();
    const env = setupMultiTenant({
      rootConfig: { maxConcurrentBuilds: 1 },
      profiles: [
        {
          id: 'alice',
          token: aliceToken,
          limits: { maxConcurrentBuilds: 2 },
          config: { subscriptions: [{ url: 'http://93.184.216.34/alice-slow', tag: 'SLOW-A' }] }
        },
        {
          id: 'bob',
          token: bobToken,
          limits: { maxConcurrentBuilds: 2 },
          config: { subscriptions: [{ url: 'http://93.184.216.34/bob-slow', tag: 'SLOW-B' }] }
        }
      ]
    });
    const originalFetch = globalThis.fetch;
    const started = deferred();
    const release = deferred();
    globalThis.fetch = async () => {
      started.resolve();
      await release.promise;
      return new Response(subYaml('GLOBAL-SLOW', '198.51.100.61'), { status: 200 });
    };

    const { port, close } = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir
    });
    try {
      const first = get(port, `/sub?${tokenQuery(aliceToken)}`);
      await started.promise;

      const overloaded = await get(port, `/sub?${tokenQuery(bobToken)}`);
      assert.equal(overloaded.status, 503);
      assert.equal(overloaded.headers['retry-after'], '5');
      assert.match(overloaded.body, /too many concurrent builds/i);

      release.resolve();
      const firstRes = await first;
      assert.equal(firstRes.status, 200, firstRes.body);

      // 全局释放后 bob 可继续（缓存未命中重新拉取，fetch 已立即返回）
      const bobRes = await get(port, `/sub?${tokenQuery(bobToken)}`);
      assert.equal(bobRes.status, 200, bobRes.body);
    } finally {
      release.resolve();
      globalThis.fetch = originalFetch;
      await close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('quota - 有效订阅上限取 min(profile 配额, 服务端 security.maxSubscriptionUrls)', async () => {
    const aliceToken = generateToken();
    const bobToken = generateToken();
    const env = setupMultiTenant({
      rootConfig: { security: { maxSubscriptionUrls: 1 } },
      profiles: [
        {
          id: 'alice',
          token: aliceToken,
          limits: { maxSubscriptions: 5 },
          config: { subscriptions: [inlineNode('ALICE-ONE', '198.51.100.71')] }
        },
        {
          id: 'bob',
          token: bobToken,
          limits: { maxSubscriptions: 5 },
          config: { subscriptions: [inlineNode('BOB-ONE', '198.51.100.72'), inlineNode('BOB-TWO', '198.51.100.73')] }
        }
      ]
    });
    const { port, close } = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir
    });
    try {
      const alice = await get(port, `/sub?${tokenQuery(aliceToken)}`);
      assert.equal(alice.status, 200, alice.body);
      assert.match(alice.body, /198\.51\.100\.71/);

      const bob = await get(port, `/sub?${tokenQuery(bobToken)}`);
      assert.equal(bob.status, 503, `服务端配额的更小值必须生效，实际 ${bob.status}`);
      assert.equal(bob.headers['retry-after'], '5');
    } finally {
      await close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });
});
