/**
 * Target /manage: profile 读取/保存/预览/健康接口与并发临界区
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  PROFILE_REDACT_PLACEHOLDER,
  ProfileEditError,
  profileError,
  toProfileErrorPayload,
  toProfileEditError,
  patchProfileConfigDocument,
  getFileSignature,
  getProfilesRoot,
  atomicWriteFile,
  DEFAULT_PROFILE_LIMITS
} = require('../../config/profiles');
const { validateProfileDraft } = require('../../pipeline/config-schema');
const { getProfileCacheStats } = require('../../pipeline/engine');
const {
  ensureManageRuntime,
  getSessionCookieName,
  writeAudit,
  auditRejected,
  consumeWriteRate,
  normalizePatchBody
} = require('./runtime');
const {
  cloneValue,
  firstHeader,
  statusForErrors,
  buildClearCookie,
  getClientIpForRequest,
  readJsonBody,
  sendBodyError,
  sendJson,
  sendEditError,
  sendError
} = require('./http');
const {
  effectiveProfileMaxSubscriptions,
  computeEtag,
  readProfileSnapshot,
  maskProfileConfig,
  buildManagedFieldMetadata,
  buildManagedValues,
  summarizeDraft,
  peekSavedConfigCache
} = require('./profile-view');
const { buildRoutingHelp } = require('./routing-help');
const {
  MAX_BODY_BYTES,
  MAX_PROFILE_CONFIG_BYTES,
  MAX_PROFILE_BACKUPS
} = require('./constants');

async function withProfileLock(ctx, profileId, fn) {
  const state = ensureManageRuntime(ctx);
  const locks = state.profileLocks;
  const previous = locks.get(profileId) || Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.then(() => undefined, () => undefined);
  locks.set(profileId, tail);
  try {
    return await run;
  } finally {
    if (locks.get(profileId) === tail) locks.delete(profileId);
  }
}

function backupProfileConfig(ctx, profileId, rawContent) {
  const historyDir = path.join(getProfilesRoot(ctx.registry.dir), `${profileId}.history`);
  fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  let stamp = String(now);
  let backupPath = path.join(historyDir, `${stamp}.yaml`);
  let seq = 1;
  while (fs.existsSync(backupPath)) {
    stamp = `${now}-${seq}`;
    backupPath = path.join(historyDir, `${stamp}.yaml`);
    seq++;
  }
  atomicWriteFile(backupPath, rawContent, { mode: 0o600 });

  const parseStamp = (name) => {
    const matched = /^(\d+)(?:-(\d+))?\.yaml$/.exec(name);
    return matched ? [Number(matched[1]), Number(matched[2] || 0)] : null;
  };
  const entries = fs.readdirSync(historyDir)
    .map(name => ({ name, stamp: parseStamp(name) }))
    .filter(item => item.stamp !== null)
    .sort((a, b) => (a.stamp[0] - b.stamp[0]) || (a.stamp[1] - b.stamp[1]));
  while (entries.length > MAX_PROFILE_BACKUPS) {
    const oldest = entries.shift();
    try {
      fs.unlinkSync(path.join(historyDir, oldest.name));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return backupPath;
}

function handleGetProfile(ctx, reqUrl, res, settings, auth, clientIp) {
  const reveal = reqUrl.searchParams.get('reveal') === '1';
  let snapshot;
  try {
    snapshot = readProfileSnapshot(ctx, auth.runtime);
  } catch (err) {
    sendEditError(res, err);
    return;
  }
  const config = reveal ? cloneValue(snapshot.config) : maskProfileConfig(snapshot.config);
  const managed = buildManagedValues(snapshot.config, reveal, snapshot.raw);
  if (reveal) {
    writeAudit(ctx, settings, {
      action: 'profile_reveal', profileId: auth.runtime.id, result: 'ok', ip: clientIp
    });
  }
  sendJson(res, 200, {
    ok: true,
    etag: snapshot.etag,
    revealed: reveal,
    profile: {
      id: auth.runtime.id,
      name: auth.runtime.name || auth.runtime.id,
      role: auth.runtime.role || 'user',
      limits: {
        maxConcurrentBuilds: auth.runtime.limits?.maxConcurrentBuilds ?? DEFAULT_PROFILE_LIMITS.maxConcurrentBuilds,
        maxSubscriptions: auth.runtime.limits?.maxSubscriptions ?? DEFAULT_PROFILE_LIMITS.maxSubscriptions
      }
    },
    fields: buildManagedFieldMetadata(),
    redactPlaceholder: PROFILE_REDACT_PLACEHOLDER,
    routingHelp: buildRoutingHelp(snapshot.config),
    config,
    managed
  }, { ETag: snapshot.etag });
}

async function handlePutProfile(ctx, req, res, settings, auth, clientIp) {
  const state = ensureManageRuntime(ctx);
  const rate = consumeWriteRate(state, auth.runtime, clientIp, settings, settings.now());
  if (rate.limited) {
    sendError(res, 429, [profileError('rate-limited', 'request', '保存请求过于频繁，请稍后重试')], {
      'Retry-After': String(rate.retryAfterSec)
    });
    return;
  }

  const ifMatchRaw = firstHeader(req.headers['if-match']).trim();
  if (!ifMatchRaw) {
    sendError(res, 428, [profileError('precondition-required', 'If-Match', '保存必须携带 If-Match（当前配置 ETag）')]);
    return;
  }
  const body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES, allowEmpty: false });
  if (!body.ok) {
    sendBodyError(res, body);
    return;
  }
  const patch = normalizePatchBody(body.value);
  if (!patch) {
    sendError(res, 400, [profileError('invalid-patch', 'patch', 'patch 必须是对象')]);
    return;
  }
  const patchFields = Object.keys(patch);

  try {
    const outcome = await withProfileLock(ctx, auth.runtime.id, async () => {
      const runtime = auth.runtime;
      if (ctx.profiles.get(runtime.id) !== runtime || runtime.disabled || runtime.tokenHash !== auth.session.tokenHash) {
        ensureManageRuntime(ctx).sessions.delete(auth.sid);
        return {
          status: 401,
          payload: toProfileErrorPayload(new ProfileEditError([
            profileError('unauthorized', 'session', '会话已失效，请重新登录')
          ])),
          headers: { 'Set-Cookie': buildClearCookie(getSessionCookieName(auth.secure), auth.secure) }
        };
      }

      let snapshot;
      try {
        snapshot = readProfileSnapshot(ctx, runtime);
      } catch (err) {
        const editError = toProfileEditError(err);
        auditRejected(ctx, settings, runtime, 'profile_save', patchFields, editError.errors, clientIp);
        return {
          status: statusForErrors(editError.errors),
          payload: toProfileErrorPayload(editError)
        };
      }

      if (ifMatchRaw !== snapshot.etag) {
        writeAudit(ctx, settings, {
          action: 'profile_save', profileId: runtime.id, result: 'conflict', fields: patchFields.slice(0, 50), ip: clientIp
        });
        return {
          status: 409,
          payload: {
            ok: false,
            errors: [profileError('etag-mismatch', 'If-Match', '配置已被其他会话更新，请重新加载后再保存')],
            etag: snapshot.etag
          },
          headers: { ETag: snapshot.etag }
        };
      }

      let patched;
      try {
        patched = patchProfileConfigDocument(snapshot.raw, patch);
      } catch (err) {
        const editError = toProfileEditError(err);
        auditRejected(ctx, settings, runtime, 'profile_save', patchFields, editError.errors, clientIp);
        return {
          status: statusForErrors(editError.errors),
          payload: toProfileErrorPayload(editError)
        };
      }

      try {
        validateProfileDraft(patched.config, {
          maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
        });
      } catch (err) {
        const editError = toProfileEditError(err);
        auditRejected(ctx, settings, runtime, 'profile_save', patchFields, editError.errors, clientIp);
        return {
          status: statusForErrors(editError.errors),
          payload: toProfileErrorPayload(editError)
        };
      }

      if (Buffer.byteLength(patched.text, 'utf8') > MAX_PROFILE_CONFIG_BYTES) {
        const errors = [profileError('config-too-large', 'config', `配置文件超过大小上限 ${MAX_PROFILE_CONFIG_BYTES} 字节`)];
        auditRejected(ctx, settings, runtime, 'profile_save', patchFields, errors, clientIp);
        return { status: 413, payload: { ok: false, errors } };
      }

      const changed = patched.text !== snapshot.raw;
      let newEtag = snapshot.etag;
      if (changed) {
        const backupPath = backupProfileConfig(ctx, runtime.id, snapshot.raw);
        atomicWriteFile(runtime.configPath, patched.text, { mode: 0o600 });
        const statAfter = fs.statSync(runtime.configPath);
        newEtag = computeEtag(Buffer.from(patched.text, 'utf8'));
        runtime.configState.localConfig = patched.config;
        runtime.configState.lastConfigMtime = statAfter.mtimeMs;
        runtime.configState.lastConfigSignature = getFileSignature(statAfter);
        runtime.configState.loadError = null;
        ctx.serverLogger.info(
          `💾 /manage 已保存 profile「${runtime.id}」：${patchFields.join(', ') || '(no-op)'}（备份 ${path.basename(backupPath)}）`
        );
      }
      writeAudit(ctx, settings, {
        action: 'profile_save',
        profileId: runtime.id,
        result: 'ok',
        changed,
        fields: patchFields.slice(0, 50),
        ip: clientIp
      });
      return {
        status: 200,
        payload: { ok: true, etag: newEtag, changed, fields: patchFields },
        headers: { ETag: newEtag }
      };
    });
    sendJson(res, outcome.status, outcome.payload, outcome.headers || {});
  } catch (err) {
    ctx.serverLogger.error(`❌ /manage 保存 profile「${auth.runtime.id}」失败：${err.message}`);
    auditRejected(ctx, settings, auth.runtime, 'profile_save', patchFields, [
      profileError('save-failed', 'config', '保存失败')
    ], clientIp);
    sendError(res, 500, [profileError('save-failed', 'config', '保存失败，请稍后重试')]);
  }
}

async function handlePreviewProfile(ctx, req, res, settings, auth) {
  const state = ensureManageRuntime(ctx);
  const clientIp = getClientIpForRequest(ctx, req);
  const rate = consumeWriteRate(state, auth.runtime, clientIp, settings, settings.now());
  if (rate.limited) {
    sendError(res, 429, [profileError('rate-limited', 'request', '预览请求过于频繁，请稍后重试')], {
      'Retry-After': String(rate.retryAfterSec)
    });
    return;
  }

  const body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES, allowEmpty: true });
  if (!body.ok) {
    sendBodyError(res, body);
    return;
  }
  const patch = normalizePatchBody(body.value);
  if (!patch) {
    sendError(res, 400, [profileError('invalid-patch', 'patch', 'patch 必须是对象')]);
    return;
  }

  const runtime = auth.runtime;
  let snapshot;
  try {
    snapshot = readProfileSnapshot(ctx, runtime);
  } catch (err) {
    sendEditError(res, err);
    return;
  }

  let patched;
  try {
    patched = patchProfileConfigDocument(snapshot.raw, patch);
  } catch (err) {
    sendEditError(res, err);
    return;
  }

  let resolved;
  try {
    resolved = validateProfileDraft(patched.config, {
      maxSubscriptions: effectiveProfileMaxSubscriptions(ctx, runtime)
    });
  } catch (err) {
    sendEditError(res, err);
    return;
  }

  if (Buffer.byteLength(patched.text, 'utf8') > MAX_PROFILE_CONFIG_BYTES) {
    sendError(res, 413, [profileError('config-too-large', 'config', `配置文件超过大小上限 ${MAX_PROFILE_CONFIG_BYTES} 字节`)]);
    return;
  }

  sendJson(res, 200, {
    ok: true,
    valid: true,
    errors: [],
    warnings: [],
    etag: snapshot.etag,
    fields: Object.keys(patch),
    summary: summarizeDraft(resolved),
    savedCache: peekSavedConfigCache(runtime, snapshot.config)
  });
}

function handleProfileHealth(ctx, res, auth) {
  const runtime = auth.runtime;
  const cfg = (runtime.configState && runtime.configState.localConfig) || {};
  const enabledSubs = Array.isArray(cfg.subscriptions)
    ? cfg.subscriptions.filter(sub => sub && sub.enabled !== false).length
    : 0;
  const health = runtime.buildHealth || {};
  const cache = runtime.pipelineRuntime
    ? getProfileCacheStats(runtime.pipelineRuntime.cache)
    : { hits: 0, misses: 0, lookups: 0, hitRate: 0, size: 0, maxEntries: 0 };
  sendJson(res, 200, {
    ok: true,
    profile: {
      id: runtime.id,
      name: runtime.name || runtime.id,
      role: runtime.role || 'user'
    },
    health: {
      id: runtime.id,
      name: runtime.name || runtime.id,
      role: runtime.role || 'user',
      disabled: runtime.disabled === true,
      activeBuilds: runtime.activeBuilds || 0,
      limits: {
        maxConcurrentBuilds: runtime.limits?.maxConcurrentBuilds ?? DEFAULT_PROFILE_LIMITS.maxConcurrentBuilds,
        maxSubscriptions: runtime.limits?.maxSubscriptions ?? DEFAULT_PROFILE_LIMITS.maxSubscriptions
      },
      config: {
        loaded: !runtime.configState?.loadError
      },
      subscriptions: {
        enabled: enabledSubs,
        lastBuildAt: health.lastBuildAt ? new Date(health.lastBuildAt).toISOString() : null,
        lastBuildOk: health.lastBuildOk === true,
        degraded: health.degraded === true,
        usableSubCount: health.usableSubCount || 0,
        failedSubCount: health.failedSubCount || 0,
        staleSubCount: health.staleSubCount || 0,
        hasFailedSub: health.hasFailedSub === true,
        hasTerminalFailure: health.hasTerminalFailure === true
      },
      cache
    }
  });
}

module.exports = {
  handleGetProfile,
  handlePutProfile,
  handlePreviewProfile,
  handleProfileHealth
};
