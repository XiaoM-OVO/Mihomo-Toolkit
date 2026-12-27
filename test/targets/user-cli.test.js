/**
 * CLI `user` 子命令：多租户账号登记表的增删改查与一次性 token 输出
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const yaml = require('yaml');
const { spawnSync } = require('node:child_process');
const {
  loadRegistry,
  getProfilesRoot,
  getProfileConfigPath,
  getAuditLogPath,
  hashToken
} = require('../../src/config/profiles');

const CLI_PATH = path.join(__dirname, '..', '..', 'src', 'targets', 'cli.js');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-user-cli-'));
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, NO_COLOR: '1', ...env }
  });
}

function extractToken(stdout) {
  const match = stdout.match(/mtk_[A-Za-z0-9_-]{43}/);
  assert.ok(match, `stdout 未输出 token：${stdout}`);
  return match[0];
}

describe('CLI user 子命令（多租户账号管理）', () => {
  it('list 无 registry 时提示未配置且退出码 0', () => {
    const tmpDir = makeTmpDir();
    try {
      const res = runCli(['user', 'list', '--profiles-dir', tmpDir]);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /未配置账号登记表/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('add - 生成一次性 token，registry 只落哈希，默认模板不含 example.com 与服务端字段', () => {
    const tmpDir = makeTmpDir();
    try {
      const res = runCli([
        'user', 'add', 'alice',
        '--profiles-dir', tmpDir,
        '--name', 'Alice',
        '--max-concurrent', '3',
        '--max-subscriptions', '4'
      ]);
      assert.equal(res.status, 0, res.stderr);
      const token = extractToken(res.stdout);
      const registry = loadRegistry(tmpDir, { verifyFiles: true });
      assert.equal(registry.entries.length, 1);
      const entry = registry.entries[0];
      assert.equal(entry.id, 'alice');
      assert.equal(entry.name, 'Alice');
      assert.equal(entry.role, 'user');
      assert.equal(entry.tokenHash, hashToken(token));
      assert.equal(entry.tokenHash.includes(token), false);
      assert.deepEqual(entry.limits, { maxConcurrentBuilds: 3, maxSubscriptions: 4 });

      const rawRegistry = fs.readFileSync(registry.registryPath, 'utf-8');
      assert.equal(rawRegistry.includes(token), false, 'registry.yaml 不得出现 token 明文');
      assert.equal(rawRegistry.includes('Alice'), true);

      const configPath = getProfileConfigPath(tmpDir, 'alice');
      assert.equal(fs.existsSync(configPath), true);
      const profileConfig = yaml.parse(fs.readFileSync(configPath, 'utf-8')) || {};
      assert.equal(profileConfig.authToken, undefined);
      assert.equal(profileConfig.include, undefined);
      assert.equal(JSON.stringify(profileConfig.subscriptions || []).includes('example.com'), false);

      const auditPath = getAuditLogPath(tmpDir);
      assert.equal(fs.existsSync(auditPath), true);
      const auditRaw = fs.readFileSync(auditPath, 'utf-8');
      assert.equal(auditRaw.includes(token), false, '审计日志不得记录 token 明文');
      const audits = auditRaw.trim().split('\n').map(line => JSON.parse(line));
      assert.equal(audits.length, 1);
      assert.equal(audits[0].action, 'user_add');
      assert.equal(audits[0].profileId, 'alice');
      assert.equal(audits[0].role, 'user');
      assert.equal(audits[0].result, 'ok');
      assert.equal(audits[0].actor, 'cli');
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(auditPath).mode & 0o777, 0o600);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('add --from-config 抽取用户层字段并丢弃服务端字段；--role admin 生效', () => {
    const tmpDir = makeTmpDir();
    try {
      const sourceConfig = path.join(tmpDir, 'legacy-config.yaml');
      fs.writeFileSync(path.join(tmpDir, 'extra.yaml'), '{}\n', 'utf-8');
      fs.writeFileSync(sourceConfig, yaml.stringify({
        logLevel: 'debug',
        authToken: 'legacy-token-secret',
        include: ['./extra.yaml'],
        security: { maxSubscriptionUrls: 5 },
        subscriptions: [{
          name: 'HK-01',
          type: 'ss',
          server: '198.51.100.1',
          port: 443,
          cipher: 'aes-256-gcm',
          password: 'p'
        }],
        routing: false,
        exemptGroups: ['常驻']
      }), 'utf-8');

      const dataDir = path.join(tmpDir, 'data');
      const res = runCli([
        'user', 'add', 'me',
        '--profiles-dir', dataDir,
        '--role', 'admin',
        '--from-config', sourceConfig
      ]);
      assert.equal(res.status, 0, res.stderr);
      const token = extractToken(res.stdout);
      const registry = loadRegistry(dataDir, { verifyFiles: true });
      const entry = registry.entries.find(e => e.id === 'me');
      assert.ok(entry);
      assert.equal(entry.role, 'admin');
      assert.equal(entry.tokenHash, hashToken(token));

      const profileConfig = yaml.parse(
        fs.readFileSync(getProfileConfigPath(dataDir, 'me'), 'utf-8')
      ) || {};
      assert.equal(Array.isArray(profileConfig.subscriptions), true);
      assert.equal(profileConfig.subscriptions.length, 1);
      assert.equal(profileConfig.routing, false);
      assert.deepEqual(profileConfig.exemptGroups, ['常驻']);
      for (const forbidden of ['logLevel', 'authToken', 'include', 'security']) {
        assert.equal(profileConfig[forbidden], undefined, `抽取结果不得包含 ${forbidden}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('list（人类可读 / --json）不泄露 token 明文与完整哈希', () => {
    const tmpDir = makeTmpDir();
    try {
      const add = runCli(['user', 'add', 'alice', '--profiles-dir', tmpDir]);
      assert.equal(add.status, 0, add.stderr);
      const token = extractToken(add.stdout);

      const text = runCli(['user', 'list', '--profiles-dir', tmpDir]);
      assert.equal(text.status, 0, text.stderr);
      assert.match(text.stdout, /alice \[user\]/);
      assert.equal(text.stdout.includes(token), false);
      assert.equal(text.stdout.includes(hashToken(token).slice('sha256:'.length)), false);

      const json = runCli(['user', 'list', '--profiles-dir', tmpDir, '--json']);
      assert.equal(json.status, 0, json.stderr);
      const parsed = JSON.parse(json.stdout);
      assert.equal(parsed.count, 1);
      const profile = parsed.profiles[0];
      assert.equal(profile.id, 'alice');
      assert.equal(profile.hasToken, true);
      assert.equal(profile.tokenHashPrefix.length, 16);
      assert.equal(json.stdout.includes(token), false);
      assert.equal(json.stdout.includes(hashToken(token).slice('sha256:'.length)), false);
      assert.equal(json.stdout.includes('tokenHash"'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rotate / revoke / disable / enable 状态即时落盘', () => {
    const tmpDir = makeTmpDir();
    try {
      const add = runCli(['user', 'add', 'bob', '--profiles-dir', tmpDir]);
      assert.equal(add.status, 0, add.stderr);
      const token1 = extractToken(add.stdout);

      const rotate = runCli(['user', 'rotate', 'bob', '--profiles-dir', tmpDir]);
      assert.equal(rotate.status, 0, rotate.stderr);
      const token2 = extractToken(rotate.stdout);
      assert.notEqual(token1, token2);
      let entry = loadRegistry(tmpDir).byId.get('bob');
      assert.equal(entry.tokenHash, hashToken(token2));
      assert.equal(entry.tokenHash === hashToken(token1), false);

      const revoke = runCli(['user', 'revoke', 'bob', '--profiles-dir', tmpDir]);
      assert.equal(revoke.status, 0, revoke.stderr);
      entry = loadRegistry(tmpDir).byId.get('bob');
      assert.equal(entry.tokenHash, '');
      const rawRegistry = fs.readFileSync(path.join(tmpDir, 'registry.yaml'), 'utf-8');
      assert.equal(rawRegistry.includes(token1), false);
      assert.equal(rawRegistry.includes(token2), false);

      const listRevoked = runCli(['user', 'list', '--profiles-dir', tmpDir, '--json']);
      assert.equal(JSON.parse(listRevoked.stdout).profiles[0].hasToken, false);

      const disable = runCli(['user', 'disable', 'bob', '--profiles-dir', tmpDir]);
      assert.equal(disable.status, 0, disable.stderr);
      assert.equal(loadRegistry(tmpDir).byId.get('bob').disabled, true);

      const enable = runCli(['user', 'enable', 'bob', '--profiles-dir', tmpDir]);
      assert.equal(enable.status, 0, enable.stderr);
      assert.equal(loadRegistry(tmpDir).byId.get('bob').disabled, false);

      const auditRaw = fs.readFileSync(getAuditLogPath(tmpDir), 'utf-8');
      assert.equal(auditRaw.includes(token1), false);
      assert.equal(auditRaw.includes(token2), false);
      const audits = auditRaw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      assert.deepEqual(audits.map(item => item.action), [
        'user_add',
        'user_token_rotate',
        'user_token_revoke',
        'user_disable',
        'user_enable'
      ]);
      assert.ok(audits.every(item => item.profileId === 'bob' && item.result === 'ok' && item.actor === 'cli'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('异常输入 fail-closed：重复 id / 非法 id / 非法 role / 非法配额 / 不存在 profile', () => {
    const tmpDir = makeTmpDir();
    try {
      const add = runCli(['user', 'add', 'alice', '--profiles-dir', tmpDir]);
      assert.equal(add.status, 0, add.stderr);

      const duplicate = runCli(['user', 'add', 'alice', '--profiles-dir', tmpDir]);
      assert.notEqual(duplicate.status, 0);
      assert.match(duplicate.stderr, /已存在/);

      const badId = runCli(['user', 'add', 'Bad/Id', '--profiles-dir', tmpDir]);
      assert.notEqual(badId.status, 0);
      assert.match(badId.stderr, /非法 profile id/);

      const badRole = runCli(['user', 'add', 'bob', '--profiles-dir', tmpDir, '--role', 'root']);
      assert.notEqual(badRole.status, 0);
      assert.match(badRole.stderr, /role/);

      const badLimit = runCli(['user', 'add', 'carol', '--profiles-dir', tmpDir, '--max-concurrent', '0']);
      assert.notEqual(badLimit.status, 0);
      assert.match(badLimit.stderr, /正整数/);

      const missing = runCli(['user', 'rotate', 'nobody', '--profiles-dir', tmpDir]);
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr, /不存在/);

      // 失败操作不得留下半截 registry 条目
      const registry = loadRegistry(tmpDir);
      assert.deepEqual(registry.entries.map(e => e.id), ['alice']);
      assert.equal(fs.existsSync(path.join(getProfilesRoot(tmpDir), 'carol.yaml')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('未传 --profiles-dir 时按 PROFILES_DIR 环境变量定位数据目录', () => {
    const tmpDir = makeTmpDir();
    try {
      const add = runCli(['user', 'add', 'envuser'], { PROFILES_DIR: tmpDir });
      assert.equal(add.status, 0, add.stderr);
      const registry = loadRegistry(tmpDir);
      assert.equal(registry.entries.length, 1);
      assert.equal(registry.entries[0].id, 'envuser');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
