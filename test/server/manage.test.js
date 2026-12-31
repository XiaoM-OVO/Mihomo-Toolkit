/**
 * 多租户 Phase 2：/manage 会话、配置保存、预览、审计、备份与热生效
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
const { buildRoutingHelp } = require('../../src/targets/manage')._internal;
const { validateProfileDraft } = require('../../src/pipeline/config-schema');
const {
  generateToken,
  hashToken,
  saveRegistry,
  getProfilesRoot,
  getProfileConfigPath,
  DEFAULT_PROFILE_LIMITS,
  PROFILE_REDACT_PLACEHOLDER,
  appendAuditLog,
  getAuditLogPath
} = require('../../src/config/profiles');

const silentLogger = {
  debug() {}, info() {}, warn() {}, error() {}, success() {}, log() {},
  child() { return this; }, isLevelEnabled() { return false; }
};

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-manage-'));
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
  return {
    server,
    port,
    async close() {
      await server.closeGracefully(5000);
      if (originalAuthToken !== undefined) process.env.AUTH_TOKEN = originalAuthToken;
    }
  };
}

function request(port, method, pathStr, options = {}) {
  const { body, headers = {} } = options;
  const payload = body === undefined
    ? null
    : (typeof body === 'string' ? body : JSON.stringify(body));
  const finalHeaders = {
    Connection: 'close',
    ...headers
  };
  if (payload !== null) {
    if (!Object.keys(finalHeaders).some(key => key.toLowerCase() === 'content-type')) {
      finalHeaders['Content-Type'] = 'application/json';
    }
    finalHeaders['Content-Length'] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathStr, method, headers: finalHeaders, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          const contentType = String(res.headers['content-type'] || '');
          if (contentType.includes('application/json')) {
            try { json = JSON.parse(raw); } catch (_) { json = null; }
          }
          resolve({ status: res.statusCode, headers: res.headers, body: raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractCookie(setCookie) {
  if (!setCookie) return '';
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return String(raw || '').split(';')[0];
}

async function login(port, token, options = {}) {
  const headers = { Origin: `http://127.0.0.1:${port}`, ...(options.headers || {}) };
  const res = await request(port, 'POST', '/manage/api/login', { body: { token }, headers });
  return {
    res,
    cookie: extractCookie(res.headers['set-cookie']),
    setCookie: Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : res.headers['set-cookie'],
    csrf: res.json && (res.json.csrfToken || (res.json.session && res.json.session.csrfToken)) || ''
  };
}

function readAuditLines(profilesDir) {
  const auditPath = getAuditLogPath(profilesDir);
  if (!fs.existsSync(auditPath)) return [];
  return fs.readFileSync(auditPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function inlineNode(name, server) {
  return {
    name: `🇭🇰 香港 ${name}`,
    type: 'ss',
    server,
    port: 443,
    cipher: 'aes-256-gcm',
    password: 'p'
  };
}

const ALICE_YAML = [
  '# 用户配置注释：请保留我',
  'subscriptions:',
  '  # 主力订阅注释',
  '  - tag: 主力',
  '    url: https://example.com/sub-a',
  '    enabled: true',
  '  - tag: 备用',
  '    url: https://example.com/sub-b',
  '    enabled: false',
  'routing:',
  '  - preset: ai',
  '    disabled: true',
  '  - preset: streaming',
  '    direction: split',
  '    disabled: true',
  'groups:',
  '  # 自定义组注释：未纳管字段注释保留',
  '  - name: 自定义组',
  '    type: select',
  '    proxies: [DIRECT]',
  'pools:',
  '  - name: 保留池',
  '    match:',
  '      pattern: 保留',
  ''
].join('\n');

function setupManageEnv(spec = {}) {
  const dir = makeTmpDir();
  const profilesDir = spec.profilesDir || path.join(dir, 'data');
  const rootConfigPath = path.join(dir, 'config.yaml');
  fs.mkdirSync(profilesDir, { recursive: true });
  fs.writeFileSync(rootConfigPath, yaml.stringify({
    logLevel: 'silent',
    enableWarmup: false,
    ...(spec.rootConfig || {})
  }), 'utf8');
  fs.mkdirSync(getProfilesRoot(profilesDir), { recursive: true });

  const entries = [];
  const tokens = new Map();
  for (const profile of spec.profiles || []) {
    const token = profile.token || generateToken();
    tokens.set(profile.id, token);
    const configPath = getProfileConfigPath(profilesDir, profile.id);
    if (profile.raw !== undefined) {
      fs.writeFileSync(configPath, profile.raw, 'utf8');
    } else {
      fs.writeFileSync(configPath, yaml.stringify(profile.config || { subscriptions: [] }), 'utf8');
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

describe('【Server】Phase 2 /manage 自助管理面', () => {
  it('挂载边界与静态资源：未启用 registry 时 404，启用后 CSP/no-store/无内联资源', async () => {
    const noRegistryDir = makeTmpDir();
    const rootConfigPath = path.join(noRegistryDir, 'config.yaml');
    fs.writeFileSync(rootConfigPath, yaml.stringify({ logLevel: 'silent', enableWarmup: false }), 'utf8');
    const legacy = await startTestServer({
      configPath: rootConfigPath,
      profilesDir: path.join(noRegistryDir, 'no-registry')
    });
    try {
      const page = await request(legacy.port, 'GET', '/manage');
      assert.equal(page.status, 404);
      const api = await request(legacy.port, 'GET', '/manage/api/session');
      assert.equal(api.status, 404);
      const health = await request(legacy.port, 'GET', '/healthz');
      assert.equal(health.status, 200);
    } finally {
      await legacy.close();
    }

    const env = setupManageEnv({
      profiles: [{ id: 'alice', name: 'Alice', raw: ALICE_YAML }]
    });
    const app = await startTestServer({ configPath: env.rootConfigPath, profilesDir: env.profilesDir });
    try {
      const page = await request(app.port, 'GET', '/manage');
      assert.equal(page.status, 200);
      assert.match(page.headers['content-type'], /text\/html/);
      assert.equal(page.headers['cache-control'], 'no-store');
      assert.equal(page.headers['x-content-type-options'], 'nosniff');
      const csp = page.headers['content-security-policy'];
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /base-uri 'none'/);
      assert.match(csp, /form-action 'self'/);
      assert.match(csp, /object-src 'none'/);
      assert.doesNotMatch(csp, /unsafe-inline/);
      assert.match(page.body, /\/manage\/static\/app\.js/);
      assert.match(page.body, /id="routing-yaml"/);
      assert.match(page.body, /id="routing-help-content"/);
      assert.doesNotMatch(page.body, /<script(?![^>]*\bsrc=)[^>]*>/i);
      assert.doesNotMatch(page.body, /\sstyle=/i);
      assert.doesNotMatch(page.body, /<style/i);

      const js = await request(app.port, 'GET', '/manage/static/app.js');
      assert.equal(js.status, 200);
      assert.match(js.headers['content-type'], /javascript/);
      assert.equal(js.headers['cache-control'], 'no-store');
      const css = await request(app.port, 'GET', '/manage/static/app.css');
      assert.equal(css.status, 200);
      assert.match(css.headers['content-type'], /text\/css/);

      const head = await request(app.port, 'HEAD', '/manage');
      assert.equal(head.status, 200);
      assert.equal(head.body, '');

      const queryToken = await request(app.port, 'GET', '/manage?token=abc');
      assert.equal(queryToken.status, 400);
      assert.equal(queryToken.json.errors[0].code, 'query-token-not-allowed');

      const missing = await request(app.port, 'GET', '/manage/api/nope');
      assert.equal(missing.status, 404);
      assert.equal(missing.headers['x-content-type-options'], 'nosniff');
    } finally {
      await app.close();
    }
  });

  it('会话/CSRF/Origin/登出/限速：Cookie 属性、刷新恢复、登录失败限速与审计', async () => {
    const token = generateToken();
    const env = setupManageEnv({
      profiles: [{ id: 'alice', name: 'Alice', token, raw: ALICE_YAML }]
    });
    const app = await startTestServer({ configPath: env.rootConfigPath, profilesDir: env.profilesDir });
    try {
      const noSession = await request(app.port, 'GET', '/manage/api/session');
      assert.equal(noSession.status, 401);
      assert.equal(noSession.headers['cache-control'], 'no-store');

      const noOrigin = await login(app.port, token, { headers: { Origin: '' } });
      // Origin 显式置空后 Node 可能不发送，等价于缺少 Origin
      assert.equal(noOrigin.res.status, 403);

      const wrongOrigin = await request(app.port, 'POST', '/manage/api/login', {
        body: { token },
        headers: { Origin: 'https://evil.example' }
      });
      assert.equal(wrongOrigin.status, 403);
      assert.equal(wrongOrigin.json.errors[0].code, 'origin-mismatch');

      const ok = await login(app.port, token);
      assert.equal(ok.res.status, 200, ok.res.body);
      assert.match(ok.setCookie, /^mtk_session=/);
      assert.match(ok.setCookie, /HttpOnly/);
      assert.match(ok.setCookie, /SameSite=Strict/);
      assert.doesNotMatch(ok.setCookie, /Secure/);
      assert.ok(ok.csrf && ok.csrf.length >= 20);
      assert.ok(!ok.res.body.includes(token), '登录响应不得包含 token 明文');
      assert.equal(ok.res.headers['cache-control'], 'no-store');

      const restored = await request(app.port, 'GET', '/manage/api/session', {
        headers: { Cookie: ok.cookie }
      });
      assert.equal(restored.status, 200);
      assert.equal(restored.json.csrfToken, ok.csrf);
      assert.equal(restored.json.profile.id, 'alice');
      assert.ok(!restored.body.includes(token));

      const header = await request(app.port, 'GET', '/manage/api/profile', {
        headers: { Cookie: ok.cookie }
      });
      assert.equal(header.status, 200, header.body);
      assert.equal(header.headers['cache-control'], 'no-store');
      assert.equal(header.headers['x-content-type-options'], 'nosniff');
      assert.ok(header.headers.etag);
      assert.ok(header.headers['content-security-policy']);

      // 写入校验：缺 CSRF / 缺同源头 / 跨源
      const origin = `http://127.0.0.1:${app.port}`;
      const baseWriteHeaders = {
        Cookie: ok.cookie,
        Origin: origin,
        'If-Match': header.headers.etag,
        'X-CSRF-Token': ok.csrf
      };
      const noCsrf = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: true },
        headers: { ...baseWriteHeaders, 'X-CSRF-Token': '' }
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.json.errors[0].code, 'csrf-invalid');

      const noOrig = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: true },
        headers: { ...baseWriteHeaders, Origin: '' }
      });
      assert.equal(noOrig.status, 403);
      assert.equal(noOrig.json.errors[0].code, 'origin-missing');

      const badOrig = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: true },
        headers: { ...baseWriteHeaders, Origin: 'https://evil.example' }
      });
      assert.equal(badOrig.status, 403);
      assert.equal(badOrig.json.errors[0].code, 'origin-mismatch');

      const logout = await request(app.port, 'POST', '/manage/api/logout', {
        body: {},
        headers: { Cookie: ok.cookie, Origin: origin, 'X-CSRF-Token': ok.csrf }
      });
      assert.equal(logout.status, 200);
      assert.match(String(logout.headers['set-cookie']), /Max-Age=0/);

      const afterLogout = await request(app.port, 'GET', '/manage/api/session', {
        headers: { Cookie: ok.cookie }
      });
      assert.equal(afterLogout.status, 401);

      // 登录失败限速：同一 IP 连续 5 次失败后第 6 次即使 token 正确也返回 429
      for (let i = 0; i < 5; i++) {
        const fail = await login(app.port, `wrong-token-${i}`);
        assert.equal(fail.res.status, 401);
      }
      const blocked = await login(app.port, token);
      assert.equal(blocked.res.status, 429);
      assert.ok(blocked.res.headers['retry-after']);

      const audits = readAuditLines(env.profilesDir);
      const failed = audits.filter(item => item.action === 'login_failed');
      assert.ok(failed.length >= 5);
      const firstFail = failed[0];
      assert.match(firstFail.tokenHashPrefix, /^sha256:[0-9a-f]{12}$/);
      const rawAudit = fs.readFileSync(getAuditLogPath(env.profilesDir), 'utf8');
      assert.ok(!rawAudit.includes(token), '审计日志不得写入 token 明文');
      assert.ok(!rawAudit.includes('wrong-token-0'), '审计日志不得写入失败凭据明文');
      assert.ok(audits.some(item => item.action === 'login' && item.result === 'ok'));
      assert.ok(audits.some(item => item.action === 'logout' && item.result === 'ok'));
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(getAuditLogPath(env.profilesDir)).mode & 0o777, 0o600);
      }
    } finally {
      await app.close();
    }
  });

  it('registry 热重载：轮换/吊销/停用 token 立即失效已有会话', async () => {
    const token = generateToken();
    const env = setupManageEnv({
      profiles: [{ id: 'alice', name: 'Alice', token, raw: ALICE_YAML }]
    });
    const app = await startTestServer({ configPath: env.rootConfigPath, profilesDir: env.profilesDir });
    try {
      const session = await login(app.port, token);
      assert.equal(session.res.status, 200);
      const s1 = await request(app.port, 'GET', '/manage/api/session', { headers: { Cookie: session.cookie } });
      assert.equal(s1.status, 200);

      const newToken = generateToken();
      saveRegistry(env.profilesDir, [{
        ...env.entries[0],
        tokenHash: hashToken(newToken)
      }]);

      const expired = await request(app.port, 'GET', '/manage/api/session', { headers: { Cookie: session.cookie } });
      assert.equal(expired.status, 401);

      const oldTokenLogin = await login(app.port, token);
      assert.equal(oldTokenLogin.res.status, 401);
      const newLogin = await login(app.port, newToken);
      assert.equal(newLogin.res.status, 200, newLogin.res.body);

      // 停用账号：会话失效且无法重新登录
      saveRegistry(env.profilesDir, [{
        ...env.entries[0],
        tokenHash: hashToken(newToken),
        disabled: true
      }]);
      const disabledSession = await request(app.port, 'GET', '/manage/api/session', {
        headers: { Cookie: newLogin.cookie }
      });
      assert.equal(disabledSession.status, 401);
      const disabledLogin = await login(app.port, newToken);
      assert.equal(disabledLogin.res.status, 401);

      // 吊销 token：无 tokenHash 时登录失败
      saveRegistry(env.profilesDir, [{
        ...env.entries[0],
        tokenHash: '',
        disabled: false
      }]);
      const revoked = await login(app.port, newToken);
      assert.equal(revoked.res.status, 401);
    } finally {
      await app.close();
    }
  });

  it('会话空闲/绝对过期与 HTTPS 公开来源 Cookie 属性', async () => {
    const token = generateToken();
    const env = setupManageEnv({
      profiles: [{ id: 'alice', name: 'Alice', token, raw: ALICE_YAML }]
    });
    let clock = Date.now();
    const app = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir,
      manage: { now: () => clock }
    });
    try {
      const session = await login(app.port, token);
      assert.equal(session.res.status, 200);

      // 空闲 31 分钟过期
      clock += 31 * 60 * 1000;
      const idle = await request(app.port, 'GET', '/manage/api/session', {
        headers: { Cookie: session.cookie }
      });
      assert.equal(idle.status, 401);

      // 绝对 12 小时过期：期间不断活跃（每次 29 分钟，不触发 30 分钟空闲过期）也不能续命
      const again = await login(app.port, token);
      assert.equal(again.res.status, 200);
      for (let i = 0; i < 24; i++) {
        clock += 29 * 60 * 1000;
        const mid = await request(app.port, 'GET', '/manage/api/session', {
          headers: { Cookie: again.cookie }
        });
        assert.equal(mid.status, 200, `第 ${i + 1} 次活跃应仍有效（累计约 ${(i + 1) * 29} 分钟）`);
      }
      clock += 29 * 60 * 1000;
      const absolute = await request(app.port, 'GET', '/manage/api/session', {
        headers: { Cookie: again.cookie }
      });
      assert.equal(absolute.status, 401);
    } finally {
      await app.close();
    }

    const secureToken = generateToken();
    const env2 = setupManageEnv({
      profiles: [{ id: 'alice', name: 'Alice', token: secureToken, raw: ALICE_YAML }]
    });
    const app2 = await startTestServer({
      configPath: env2.rootConfigPath,
      profilesDir: env2.profilesDir,
      manage: { publicOrigin: 'https://panel.example.com' }
    });
    try {
      const res = await request(app2.port, 'POST', '/manage/api/login', {
        body: { token: secureToken },
        headers: { Host: 'panel.example.com', Origin: 'https://panel.example.com' }
      });
      assert.equal(res.status, 200, res.body);
      const raw = String(res.headers['set-cookie']);
      assert.match(raw, /^__Host-mtk_session=/);
      assert.match(raw, /Secure/);
      assert.match(raw, /Path=\//);
      assert.match(raw, /HttpOnly/);
      assert.match(raw, /SameSite=Strict/);

      const httpOrigin = await request(app2.port, 'POST', '/manage/api/login', {
        body: { token: secureToken },
        headers: { Host: 'panel.example.com', Origin: 'http://panel.example.com' }
      });
      assert.equal(httpOrigin.status, 403);
    } finally {
      await app2.close();
    }
  });

  it('Profile GET/reveal 与保存：白名单、etag 并发、注释/未纳管字段保留、备份与审计', async () => {
    const token = generateToken();
    const env = setupManageEnv({
      profiles: [
        { id: 'alice', name: 'Alice', token, raw: ALICE_YAML },
        { id: 'bob', name: 'Bob', raw: ALICE_YAML }
      ]
    });
    const app = await startTestServer({ configPath: env.rootConfigPath, profilesDir: env.profilesDir });
    const configPath = getProfileConfigPath(env.profilesDir, 'alice');
    const originalRaw = fs.readFileSync(configPath, 'utf8');
    try {
      const session = await login(app.port, token);
      const cookie = session.cookie;
      const csrf = session.csrf;
      const origin = `http://127.0.0.1:${app.port}`;
      const profileHeaders = { Cookie: cookie };

      const masked = await request(app.port, 'GET', '/manage/api/profile', { headers: profileHeaders });
      assert.equal(masked.status, 200, masked.body);
      assert.equal(masked.json.profile.id, 'alice');
      assert.equal(masked.json.revealed, false);
      assert.equal(masked.json.redactPlaceholder, PROFILE_REDACT_PLACEHOLDER);
      assert.ok(Array.isArray(masked.json.fields));
      const fieldKeys = masked.json.fields.map(item => item.key);
      for (const key of ['subscriptions', 'enableDedupe', 'enableNodeSort', 'removeInfoNodes', 'enableNodeRename', 'renameTemplate', 'strictRegionMatch', 'routing']) {
        assert.ok(fieldKeys.includes(key), `缺少纳管字段 ${key}`);
      }
      // 分流开关因与 routing DSL 语义冲突已移除：不再暴露预设/状态元数据或合成字段
      assert.equal(fieldKeys.includes('routingPresets'), false);
      assert.equal(masked.json.presets, undefined);
      assert.equal(masked.json.presetStatus, undefined);
      assert.equal(masked.json.managed.routingPresets, undefined);
      const routingField = masked.json.fields.find(item => item.key === 'routing');
      assert.equal(routingField.kind, 'routing-yaml');
      assert.equal(routingField.phase, 3);
      assert.equal(routingField.resettable, true);
      assert.equal(typeof masked.json.managed.routing, 'string');
      assert.match(masked.json.managed.routing, /preset: ai/);
      assert.match(masked.json.managed.routing, /direction: split/);
      assert.ok(masked.json.routingHelp && typeof masked.json.routingHelp === 'object');
      assert.ok(masked.json.routingHelp.presets.some(item => item.key === 'ai'));
      assert.ok(masked.json.routingHelp.serviceGroups.some(group => (
        Array.isArray(group.services) && group.services.some(item => item.key === 'netflix')
      )));
      assert.ok(masked.json.routingHelp.builtinTargets.includes('DIRECT'));
      assert.ok(masked.json.routingHelp.pools.includes('@pool:低倍率节点'));
      assert.ok(masked.json.routingHelp.pools.includes('@pool:保留池'));
      assert.equal(masked.json.routingHelp.pools.includes('@pool:家宽优选'), false);
      assert.ok(Array.isArray(masked.json.routingHelp.entryFields) && masked.json.routingHelp.entryFields.length >= 6);
      assert.match(masked.json.routingHelp.defaultYaml, /- preset: final/);
      assert.ok(Array.isArray(masked.json.routingHelp.examples) && masked.json.routingHelp.examples.length > 0);
      assert.ok(Array.isArray(masked.json.routingHelp.notes) && masked.json.routingHelp.notes.length > 0);
      assert.equal(masked.json.fields.find(item => item.key === 'subscriptions').redact[0], 'url');
      assert.equal(masked.json.managed.subscriptions[0].url, PROFILE_REDACT_PLACEHOLDER);
      assert.equal(masked.json.managed.subscriptions[1].url, PROFILE_REDACT_PLACEHOLDER);
      assert.equal(masked.json.config.subscriptions[0].url, PROFILE_REDACT_PLACEHOLDER);
      assert.equal(masked.json.config.subscriptions[1].url, PROFILE_REDACT_PLACEHOLDER);
      assert.ok(!masked.body.includes('example.com/sub-a'));
      assert.ok(!masked.body.includes('example.com/sub-b'));
      assert.equal(masked.json.config.groups[0].name, '自定义组');

      const revealed = await request(app.port, 'GET', '/manage/api/profile?reveal=1', { headers: profileHeaders });
      assert.equal(revealed.status, 200);
      assert.equal(revealed.json.revealed, true);
      assert.equal(revealed.json.managed.subscriptions[0].url, 'https://example.com/sub-a');
      assert.equal(revealed.json.managed.subscriptions[1].url, 'https://example.com/sub-b');
      assert.ok(readAuditLines(env.profilesDir).some(item => item.action === 'profile_reveal' && item.profileId === 'alice'));
      assert.ok(!readAuditLines(env.profilesDir).some(item => JSON.stringify(item).includes('example.com/sub-a')));

      const etag = revealed.headers.etag;
      const writeHeaders = {
        Cookie: cookie,
        Origin: origin,
        'X-CSRF-Token': csrf,
        'If-Match': etag
      };

      // 缺失 / 不匹配 If-Match
      const noIfMatch = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: true },
        headers: { ...writeHeaders, 'If-Match': '' }
      });
      assert.equal(noIfMatch.status, 428);
      const mismatch = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: true },
        headers: { ...writeHeaders, 'If-Match': '"stale"' }
      });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.headers.etag, etag);
      assert.equal(mismatch.json.etag, etag);

      // server 字段 / 未纳管 profile 字段 / 未知字段 / 打码占位符 / 非法类型
      const serverField = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { authToken: 'x' },
        headers: writeHeaders
      });
      assert.equal(serverField.status, 403);
      assert.equal(serverField.json.errors[0].code, 'server-field');

      const unmanaged = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { groups: [] },
        headers: writeHeaders
      });
      assert.equal(unmanaged.status, 400);
      assert.equal(unmanaged.json.errors[0].code, 'unmanaged-field');

      const unknown = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { notAField: 1 },
        headers: writeHeaders
      });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.json.errors[0].code, 'unknown-field');

      const maskedEcho = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { subscriptions: [{ tag: 'x', url: PROFILE_REDACT_PLACEHOLDER }] },
        headers: writeHeaders
      });
      assert.equal(maskedEcho.status, 400);
      assert.equal(maskedEcho.json.errors[0].code, 'masked-value');
      assert.ok(!fs.readFileSync(configPath, 'utf8').includes(PROFILE_REDACT_PLACEHOLDER));
      assert.equal(fs.readFileSync(configPath, 'utf8'), originalRaw);

      const badType = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: 'yes' },
        headers: writeHeaders
      });
      assert.equal(badType.status, 422);
      assert.equal(badType.json.errors[0].code, 'invalid-type');

      const badPreset = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { routingPresets: { ai: true } },
        headers: writeHeaders
      });
      assert.equal(badPreset.status, 400);
      assert.equal(badPreset.json.errors[0].code, 'unknown-field');
      assert.equal(badPreset.json.errors[0].path, 'routingPresets');

      // 校验失败均不得落盘
      assert.equal(fs.readFileSync(configPath, 'utf8'), originalRaw);

      // 正常保存：只改 dirty 字段
      const originalRouting = yaml.parse(originalRaw).routing;
      const subscriptionPatch = revealed.json.managed.subscriptions.map((sub, index) => (
        index === 0 ? { ...sub, tag: '主力（新）' } : { ...sub, enabled: true }
      ));
      const save = await request(app.port, 'PUT', '/manage/api/profile', {
        body: {
          subscriptions: subscriptionPatch,
          enableDedupe: true,
          renameTemplate: '{region} {index}',
          strictRegionMatch: true
        },
        headers: writeHeaders
      });
      assert.equal(save.status, 200, save.body);
      assert.equal(save.json.ok, true);
      assert.equal(save.json.changed, true);
      assert.ok(save.headers.etag && save.headers.etag !== etag);
      assert.equal(save.json.etag, save.headers.etag);
      assert.deepEqual([...save.json.fields].sort(), ['enableDedupe', 'renameTemplate', 'strictRegionMatch', 'subscriptions'].sort());

      const updatedRaw = fs.readFileSync(configPath, 'utf8');
      assert.match(updatedRaw, /# 用户配置注释：请保留我/);
      assert.match(updatedRaw, /# 自定义组注释：未纳管字段注释保留/);
      const updated = yaml.parse(updatedRaw);
      assert.equal(updated.subscriptions[0].tag, '主力（新）');
      assert.equal(updated.subscriptions[0].url, 'https://example.com/sub-a');
      assert.equal(updated.subscriptions[1].enabled, true);
      assert.equal(updated.enableDedupe, true);
      assert.equal(updated.renameTemplate, '{region} {index}');
      assert.equal(updated.strictRegionMatch, true);
      assert.equal(updated.groups[0].name, '自定义组');
      assert.equal(updated.pools[0].name, '保留池');
      // 本次未提交 routing 时，纳管 routing（含 preset / direction 等 DSL 条目）也必须原样保留
      assert.deepEqual(updated.routing, originalRouting);
      // 归一化默认值不灌入文件
      assert.equal(updated.cacheTtl, undefined);
      assert.equal(updated.outputMode, undefined);

      // 备份与备份轮转上限 5
      const historyDir = path.join(getProfilesRoot(env.profilesDir), 'alice.history');
      const backups = fs.readdirSync(historyDir).filter(name => name.endsWith('.yaml'));
      assert.equal(backups.length, 1);
      assert.equal(fs.readFileSync(path.join(historyDir, backups[0]), 'utf8'), originalRaw);

      // 使用新 etag 再保存 6 次，确认备份只保留最近 5 版
      let currentEtag = save.headers.etag;
      for (let i = 0; i < 6; i++) {
        const res = await request(app.port, 'PUT', '/manage/api/profile', {
          body: { renameTemplate: `模板-${i}` },
          headers: { ...writeHeaders, 'If-Match': currentEtag }
        });
        assert.equal(res.status, 200, res.body);
        currentEtag = res.headers.etag;
      }
      const backupsAfter = fs.readdirSync(historyDir).filter(name => name.endsWith('.yaml'));
      assert.equal(backupsAfter.length, 5);
      assert.equal(yaml.parse(fs.readFileSync(configPath, 'utf8')).renameTemplate, '模板-5');

      // 审计日志不记录字段取值（订阅 URL / 模板字符串）
      const auditRaw = fs.readFileSync(getAuditLogPath(env.profilesDir), 'utf8');
      assert.ok(!auditRaw.includes('example.com/sub-a'));
      assert.ok(!auditRaw.includes('模板-5'));
      const audits = readAuditLines(env.profilesDir);
      const saves = audits.filter(item => item.action === 'profile_save' && item.result === 'ok');
      assert.ok(saves.length >= 2);
      assert.ok(Array.isArray(saves[0].fields));
      assert.ok(!audits.some(item => item.profileId === 'bob'));

      // 并发双写：同一旧 etag 两个请求只有一个成功，另一个 409
      const beforeConcurrent = fs.readFileSync(configPath, 'utf8');
      const staleEtag = currentEtag;
      const [a, b] = await Promise.all([
        request(app.port, 'PUT', '/manage/api/profile', {
          body: { renameTemplate: '并发-A' },
          headers: { ...writeHeaders, 'If-Match': staleEtag }
        }),
        request(app.port, 'PUT', '/manage/api/profile', {
          body: { renameTemplate: '并发-B' },
          headers: { ...writeHeaders, 'If-Match': staleEtag }
        })
      ]);
      const statuses = [a.status, b.status].sort();
      assert.deepEqual(statuses, [200, 409]);
      const winner = a.status === 200 ? a : b;
      const loser = a.status === 200 ? b : a;
      assert.equal(loser.headers.etag, winner.headers.etag);
      const finalConfig = yaml.parse(fs.readFileSync(configPath, 'utf8'));
      assert.ok(['并发-A', '并发-B'].includes(finalConfig.renameTemplate));
      assert.notEqual(fs.readFileSync(configPath, 'utf8'), beforeConcurrent);
      assert.ok(readAuditLines(env.profilesDir).some(item => item.action === 'profile_save' && item.result === 'conflict'));
    } finally {
      await app.close();
    }
  });

  it('保存后 /sub 即时生效；非法保存不改动产物；预览/健康/缓存 peek 非变更读取', async () => {
    const token = generateToken();
    const env = setupManageEnv({
      profiles: [
        {
          id: 'alice',
          name: 'Alice',
          token,
          config: { subscriptions: [inlineNode('旧节点', '198.51.100.44')] }
        },
        {
          id: 'bob',
          name: 'Bob',
          config: { subscriptions: [inlineNode('Bob 节点', '198.51.100.45')] }
        }
      ],
      rootConfig: { security: { maxSubscriptionUrls: 4 } }
    });
    const app = await startTestServer({ configPath: env.rootConfigPath, profilesDir: env.profilesDir });
    try {
      const session = await login(app.port, token);
      const cookie = session.cookie;
      const csrf = session.csrf;
      const origin = `http://127.0.0.1:${app.port}`;

      // 首次 /sub：MISS，写入已保存配置的缓存条目
      const sub1 = await request(app.port, 'GET', `/sub?token=${encodeURIComponent(token)}`);
      assert.equal(sub1.status, 200, sub1.body);
      assert.equal(sub1.headers['x-cache'], 'MISS');
      assert.match(sub1.body, /旧节点/);

      const health1 = await request(app.port, 'GET', '/manage/api/profile/health', {
        headers: { Cookie: cookie }
      });
      assert.equal(health1.status, 200, health1.body);
      assert.equal(health1.json.health.id, 'alice');
      assert.ok(!health1.body.includes('bob'));
      assert.equal(health1.json.health.cache.hits, 0);
      assert.equal(health1.json.health.cache.misses, 1);
      assert.equal(health1.json.health.cache.size, 1);

      const revealed = await request(app.port, 'GET', '/manage/api/profile?reveal=1', {
        headers: { Cookie: cookie }
      });
      assert.equal(revealed.status, 200, revealed.body);
      const etag = revealed.headers.etag;
      const writeHeaders = { Cookie: cookie, Origin: origin, 'X-CSRF-Token': csrf, 'If-Match': etag };

      // 预览合法草稿：不落盘、不改健康/缓存统计，peek 显示已保存配置的缓存摘要（非草稿）
      const preview = await request(app.port, 'POST', '/manage/api/profile/preview', {
        body: { enableDedupe: true, subscriptions: [inlineNode('草稿节点', '198.51.100.99')] },
        headers: { Cookie: cookie, Origin: origin, 'X-CSRF-Token': csrf }
      });
      assert.equal(preview.status, 200, preview.body);
      assert.equal(preview.json.valid, true);
      assert.equal(preview.json.summary.proxies, 1);
      assert.equal(preview.json.summary.subscriptions.total, 1);
      assert.equal(preview.json.savedCache.draft, false);
      assert.equal(preview.json.savedCache.source, 'saved-config');
      assert.equal(preview.json.savedCache.available, true);
      assert.equal(preview.json.savedCache.status, 'fresh');
      assert.ok(preview.json.savedCache.label.includes('已保存配置'));
      assert.equal(preview.json.savedCache.artifact.proxies, 1);
      assert.ok(!JSON.stringify(preview.json).includes('草稿节点'));

      const afterPreviewRaw = fs.readFileSync(getProfileConfigPath(env.profilesDir, 'alice'), 'utf8');
      assert.ok(!afterPreviewRaw.includes('enableDedupe'));
      const health2 = await request(app.port, 'GET', '/manage/api/profile/health', {
        headers: { Cookie: cookie }
      });
      assert.equal(health2.json.health.cache.hits, 0);
      assert.equal(health2.json.health.cache.misses, 1);
      assert.equal(health2.json.health.cache.lookups, 1);
      assert.equal(health2.json.health.cache.size, 1);

      // 预览非法草稿：错误路径与保存门禁一致，不落盘
      const badPreview = await request(app.port, 'POST', '/manage/api/profile/preview', {
        body: { enableDedupe: 'yes' },
        headers: { Cookie: cookie, Origin: origin, 'X-CSRF-Token': csrf }
      });
      assert.equal(badPreview.status, 422);
      assert.equal(badPreview.json.errors[0].code, 'invalid-type');
      assert.equal(badPreview.json.errors[0].path, 'enableDedupe');

      const badSave = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: 'yes' },
        headers: writeHeaders
      });
      assert.equal(badSave.status, 422);
      assert.deepEqual(badSave.json.errors, badPreview.json.errors);

      // 合法保存后 /sub 立即返回新节点
      const save = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { subscriptions: [inlineNode('新节点', '198.51.100.88')], enableDedupe: true },
        headers: writeHeaders
      });
      assert.equal(save.status, 200, save.body);
      const sub2 = await request(app.port, 'GET', `/sub?token=${encodeURIComponent(token)}`);
      assert.equal(sub2.status, 200, sub2.body);
      assert.match(sub2.body, /新节点/);
      assert.doesNotMatch(sub2.body, /旧节点/);
      assert.equal(sub2.headers['x-cache'], 'MISS');

      // 保存后的配置仍然不能包含 server 字段或超配额
      const overQuota = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { subscriptions: [
          inlineNode('N1', '198.51.100.1'),
          inlineNode('N2', '198.51.100.2'),
          inlineNode('N3', '198.51.100.3'),
          inlineNode('N4', '198.51.100.4'),
          inlineNode('N5', '198.51.100.5')
        ] },
        headers: { ...writeHeaders, 'If-Match': save.headers.etag }
      });
      assert.equal(overQuota.status, 422);
      assert.match(JSON.stringify(overQuota.json), /配额/);
      const sub3 = await request(app.port, 'GET', `/sub?token=${encodeURIComponent(token)}`);
      assert.equal(sub3.status, 200);
      assert.match(sub3.body, /新节点/);
    } finally {
      await app.close();
    }
  });

  it('二期清洗/重命名开关：保存、null 删键回退默认、无变更不重写与未纳管字段保留', async () => {
    const token = generateToken();
    const env = setupManageEnv({
      profiles: [{ id: 'alice', name: 'Alice', token, raw: ALICE_YAML }]
    });
    const app = await startTestServer({ configPath: env.rootConfigPath, profilesDir: env.profilesDir });
    const configPath = getProfileConfigPath(env.profilesDir, 'alice');
    const originalRaw = fs.readFileSync(configPath, 'utf8');
    try {
      const session = await login(app.port, token);
      const origin = `http://127.0.0.1:${app.port}`;
      const baseHeaders = {
        Cookie: session.cookie,
        Origin: origin,
        'X-CSRF-Token': session.csrf
      };
      const initial = await request(app.port, 'GET', '/manage/api/profile', {
        headers: { Cookie: session.cookie }
      });
      assert.equal(initial.status, 200, initial.body);
      const initialManaged = initial.json.managed;
      assert.equal(initialManaged.enableDedupe, null);
      assert.equal(initialManaged.enableNodeSort, null);
      assert.equal(initialManaged.removeInfoNodes, null);
      assert.equal(initialManaged.enableNodeRename, null);
      assert.equal(initialManaged.renameTemplate, null);
      assert.equal(initialManaged.strictRegionMatch, null);
      const secondPhaseKeys = [
        'enableDedupe', 'enableNodeSort', 'removeInfoNodes',
        'enableNodeRename', 'renameTemplate', 'strictRegionMatch'
      ];
      for (const key of secondPhaseKeys) {
        const meta = initial.json.fields.find(field => field.key === key);
        assert.ok(meta, `缺少二期字段 ${key}`);
        assert.equal(meta.phase, 2);
        assert.equal(meta.resettable, true);
        assert.ok(meta.doc.length > 0);
      }

      const saveHeaders = { ...baseHeaders, 'If-Match': initial.headers.etag };
      // 空 patch / 类型错误不落盘
      const badRename = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { renameTemplate: 123 },
        headers: saveHeaders
      });
      assert.equal(badRename.status, 422);
      assert.equal(badRename.json.errors[0].code, 'invalid-type');
      assert.equal(fs.readFileSync(configPath, 'utf8'), originalRaw);

      const save = await request(app.port, 'PUT', '/manage/api/profile', {
        body: {
          enableDedupe: true,
          enableNodeSort: true,
          removeInfoNodes: false,
          enableNodeRename: true,
          renameTemplate: '{region}-{index}',
          strictRegionMatch: false
        },
        headers: saveHeaders
      });
      assert.equal(save.status, 200, save.body);
      assert.equal(save.json.changed, true);
      const savedConfig = yaml.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(savedConfig.enableDedupe, true);
      assert.equal(savedConfig.enableNodeSort, true);
      assert.equal(savedConfig.removeInfoNodes, false);
      assert.equal(savedConfig.enableNodeRename, true);
      assert.equal(savedConfig.renameTemplate, '{region}-{index}');
      assert.equal(savedConfig.strictRegionMatch, false);
      // 未纳管字段与注释保持不变
      assert.match(fs.readFileSync(configPath, 'utf8'), /# 用户配置注释：请保留我/);
      assert.deepEqual(savedConfig.groups, yaml.parse(originalRaw).groups);
      assert.deepEqual(savedConfig.pools, yaml.parse(originalRaw).pools);
      assert.deepEqual(savedConfig.subscriptions, yaml.parse(originalRaw).subscriptions);

      // 写入相同值：语义未变化，不重写文件、不新增备份
      const historyDir = path.join(getProfilesRoot(env.profilesDir), 'alice.history');
      const backupsBeforeNoop = fs.readdirSync(historyDir).filter(name => name.endsWith('.yaml')).length;
      const rawBeforeNoop = fs.readFileSync(configPath, 'utf8');
      const noop = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: true, renameTemplate: '{region}-{index}' },
        headers: { ...baseHeaders, 'If-Match': save.headers.etag }
      });
      assert.equal(noop.status, 200, noop.body);
      assert.equal(noop.json.changed, false);
      assert.equal(noop.headers.etag, save.headers.etag);
      assert.equal(fs.readFileSync(configPath, 'utf8'), rawBeforeNoop);
      assert.equal(fs.readdirSync(historyDir).filter(name => name.endsWith('.yaml')).length, backupsBeforeNoop);

      // 全部置 null：删除键回退默认，未纳管字段继续保留
      const reset = await request(app.port, 'PUT', '/manage/api/profile', {
        body: {
          enableDedupe: null,
          enableNodeSort: null,
          removeInfoNodes: null,
          enableNodeRename: null,
          renameTemplate: null,
          strictRegionMatch: null
        },
        headers: { ...baseHeaders, 'If-Match': noop.headers.etag }
      });
      assert.equal(reset.status, 200, reset.body);
      assert.equal(reset.json.changed, true);
      const resetRaw = fs.readFileSync(configPath, 'utf8');
      const resetConfig = yaml.parse(resetRaw);
      for (const key of secondPhaseKeys) {
        assert.equal(Object.prototype.hasOwnProperty.call(resetConfig, key), false, `${key} 应已删除回退默认`);
      }
      assert.match(resetRaw, /# 用户配置注释：请保留我/);
      assert.match(resetRaw, /# 自定义组注释：未纳管字段注释保留/);
      assert.deepEqual(resetConfig.groups, yaml.parse(originalRaw).groups);
      assert.deepEqual(resetConfig.pools, yaml.parse(originalRaw).pools);
    } finally {
      await app.close();
    }
  });

  it('三期 routing DSL 文本编辑：YAML 校验、注释与未纳管字段保留、预览、重置默认', async () => {
    const token = generateToken();
    const env = setupManageEnv({
      profiles: [{ id: 'alice', name: 'Alice', token, raw: ALICE_YAML }]
    });
    const app = await startTestServer({ configPath: env.rootConfigPath, profilesDir: env.profilesDir });
    const configPath = getProfileConfigPath(env.profilesDir, 'alice');
    const originalRaw = fs.readFileSync(configPath, 'utf8');
    try {
      const session = await login(app.port, token);
      const cookie = session.cookie;
      const origin = `http://127.0.0.1:${app.port}`;
      const baseHeaders = {
        Cookie: cookie,
        Origin: origin,
        'X-CSRF-Token': session.csrf
      };
      const initial = await request(app.port, 'GET', '/manage/api/profile', {
        headers: { Cookie: cookie }
      });
      assert.equal(initial.status, 200, initial.body);
      assert.match(initial.json.managed.routing, /- preset: ai/);
      const etag0 = initial.headers.etag;

      const badYaml = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { routing: '- preset: [unclosed' },
        headers: { ...baseHeaders, 'If-Match': etag0 }
      });
      assert.equal(badYaml.status, 422);
      assert.equal(badYaml.json.errors[0].code, 'invalid-yaml');
      assert.equal(badYaml.json.errors[0].path, 'routing');

      const nonArray = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { routing: 'preset: ai' },
        headers: { ...baseHeaders, 'If-Match': etag0 }
      });
      assert.equal(nonArray.status, 422);
      assert.equal(nonArray.json.errors[0].code, 'invalid-type');
      assert.equal(nonArray.json.errors[0].path, 'routing');

      const badService = await request(app.port, 'POST', '/manage/api/profile/preview', {
        body: { routing: '- service: nope\n- preset: final\n' },
        headers: baseHeaders
      });
      assert.equal(badService.status, 422, badService.body);
      assert.equal(badService.json.errors[0].path, 'routing[0].service');
      assert.equal(fs.readFileSync(configPath, 'utf8'), originalRaw, '校验失败不得落盘');

      const nextRouting = '# 分流注释：保留我\n- service: netflix\n  to: chatgpt\n- preset: final\n';
      const save = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { routing: nextRouting },
        headers: { ...baseHeaders, 'If-Match': etag0 }
      });
      assert.equal(save.status, 200, save.body);
      assert.equal(save.json.changed, true);
      assert.deepEqual(save.json.fields, ['routing']);
      const savedRaw = fs.readFileSync(configPath, 'utf8');
      assert.match(savedRaw, /# 用户配置注释：请保留我/);
      assert.match(savedRaw, /# 分流注释：保留我/);
      assert.match(savedRaw, /# 自定义组注释：未纳管字段注释保留/);
      assert.doesNotMatch(savedRaw, /disabled: true\n  - preset: streaming/);
      const savedConfig = yaml.parse(savedRaw);
      assert.deepEqual(savedConfig.routing, [{ service: 'netflix', to: 'chatgpt' }, { preset: 'final' }]);
      assert.deepEqual(savedConfig.groups, yaml.parse(originalRaw).groups);
      assert.deepEqual(savedConfig.pools, yaml.parse(originalRaw).pools);
      assert.deepEqual(savedConfig.subscriptions, yaml.parse(originalRaw).subscriptions);
      assert.ok(!fs.readFileSync(getAuditLogPath(env.profilesDir), 'utf8').includes('service: netflix'));

      // 其他字段保存不覆盖已编辑的 routing
      const otherSave = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { enableDedupe: true },
        headers: { ...baseHeaders, 'If-Match': save.headers.etag }
      });
      assert.equal(otherSave.status, 200, otherSave.body);
      assert.deepEqual(yaml.parse(fs.readFileSync(configPath, 'utf8')).routing, [
        { service: 'netflix', to: 'chatgpt' },
        { preset: 'final' }
      ]);

      // null 删除 routing 键回退默认分流表
      const reset = await request(app.port, 'PUT', '/manage/api/profile', {
        body: { routing: null },
        headers: { ...baseHeaders, 'If-Match': otherSave.headers.etag }
      });
      assert.equal(reset.status, 200, reset.body);
      assert.equal(reset.json.changed, true);
      const resetRaw = fs.readFileSync(configPath, 'utf8');
      const resetConfig = yaml.parse(resetRaw);
      assert.equal(Object.prototype.hasOwnProperty.call(resetConfig, 'routing'), false);
      assert.match(resetRaw, /# 用户配置注释：请保留我/);
      assert.deepEqual(resetConfig.groups, yaml.parse(originalRaw).groups);
      const afterReset = await request(app.port, 'GET', '/manage/api/profile', { headers: { Cookie: cookie } });
      assert.equal(afterReset.json.managed.routing, null);
    } finally {
      await app.close();
    }
  });

  it('routingHelp：预设/字段/服务来自目录，包含自定义服务，池与示例均可通过真实校验', () => {
    const config = {
      customServices: {
        ai: {
          myai: { name: '我的 AI', providerPath: 'geosite/myai' }
        }
      },
      pools: [{ name: '专线池', match: { pattern: '专线' } }]
    };
    const help = buildRoutingHelp(config);
    assert.ok(help.presets.some(item => item.key === 'ai' && item.label));
    assert.deepEqual(help.entryFields.map(item => item.key), [
      'preset', 'service', 'rule', 'to', 'direction', 'disabled'
    ]);
    const aiGroup = help.serviceGroups.find(group => group.key === 'ai');
    assert.ok(aiGroup.services.some(item => item.key === 'myai' && item.name === '我的 AI'));
    const gameGroup = help.serviceGroups.find(group => group.key === 'game');
    assert.equal(gameGroup.services.some(item => item.key === 'steam-cn'), false, 'providerOnly 伴随条目不应作为服务键展示');
    assert.ok(help.pools.includes('@pool:低倍率节点'));
    assert.ok(help.pools.includes('@pool:专线池'));
    assert.equal(help.pools.includes('@pool:家宽优选'), false);
    assert.ok(buildRoutingHelp({ ...config, enableIsolation: true }).pools.includes('@pool:家宽优选'));

    const assertDraftValid = (routingYaml, label) => {
      const routing = yaml.parse(`${routingYaml}\n- preset: final\n`);
      assert.doesNotThrow(
        () => validateProfileDraft({ ...config, routing }),
        `routingHelp 示例应可通过校验：${label}`
      );
    };
    for (const example of help.examples) assertDraftValid(example.yaml, example.title);
    for (const preset of help.presets) assertDraftValid(`- preset: ${preset.key}`, `preset:${preset.key}`);
    for (const group of help.serviceGroups) {
      for (const service of group.services) {
        assertDraftValid(`- service: ${service.key}`, `service:${service.key}`);
      }
    }
  });

  it('写接口限速与审计轮转（小上限配置）', async () => {
    const token = generateToken();
    const env = setupManageEnv({
      profiles: [{ id: 'alice', name: 'Alice', token, raw: ALICE_YAML }]
    });
    const app = await startTestServer({
      configPath: env.rootConfigPath,
      profilesDir: env.profilesDir,
      manage: { writeLimit: 2, writeWindowMs: 60000, auditMaxBytes: 260, auditKeepRotations: 2 }
    });
    try {
      const session = await login(app.port, token);
      const cookie = session.cookie;
      const origin = `http://127.0.0.1:${app.port}`;
      const previewHeaders = { Cookie: cookie, Origin: origin, 'X-CSRF-Token': session.csrf };

      const p1 = await request(app.port, 'POST', '/manage/api/profile/preview', {
        body: {}, headers: previewHeaders
      });
      assert.equal(p1.status, 200, p1.body);
      assert.equal(p1.json.savedCache.available, false);
      assert.equal(p1.json.savedCache.status, 'miss');
      assert.match(p1.json.savedCache.message, /保存后访问 \/sub/);

      const p2 = await request(app.port, 'POST', '/manage/api/profile/preview', {
        body: {}, headers: previewHeaders
      });
      assert.equal(p2.status, 200);
      const p3 = await request(app.port, 'POST', '/manage/api/profile/preview', {
        body: {}, headers: previewHeaders
      });
      assert.equal(p3.status, 429);
      assert.ok(p3.headers['retry-after']);

      // 触发多条审计 + 轮转（单测保底直接验证 appendAuditLog 轮转行为）
      for (let i = 0; i < 8; i++) {
        appendAuditLog(env.profilesDir, { action: 'test_rotate', profileId: 'alice', result: 'ok', seq: i }, {
          maxBytes: 260,
          keepRotations: 2
        });
      }
      const auditDir = env.profilesDir;
      assert.ok(fs.existsSync(path.join(auditDir, 'audit.jsonl')));
      assert.ok(fs.existsSync(path.join(auditDir, 'audit.jsonl.1')));
      assert.ok(fs.existsSync(path.join(auditDir, 'audit.jsonl.2')));
      assert.ok(!fs.existsSync(path.join(auditDir, 'audit.jsonl.3')));
      const lines = readAuditLines(auditDir);
      assert.ok(lines.length > 0);
      for (const line of lines) JSON.parse(JSON.stringify(line));
    } finally {
      await app.close();
    }
  });
});
