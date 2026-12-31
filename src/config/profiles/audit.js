/**
 * Config Layer: /manage 操作审计日志（JSONL、权限 600、大小上限与轮转）
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** 审计日志文件名 / 默认大小上限（1 MiB） / 轮转保留份数 */
const AUDIT_LOG_FILENAME = 'audit.jsonl';
const AUDIT_LOG_MAX_BYTES = 1024 * 1024;
const AUDIT_LOG_KEEP_ROTATIONS = 3;

function getAuditLogPath(profilesDir) {
  return path.join(path.resolve(profilesDir), AUDIT_LOG_FILENAME);
}

/** 审计日志轮转：audit.jsonl -> .1 -> .2 ...，保留 keep 份 */
function rotateAuditLog(logPath, keep) {
  if (keep <= 0) {
    try { fs.unlinkSync(logPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return;
  }
  for (let i = keep; i >= 1; i--) {
    const dest = `${logPath}.${i}`;
    if (i === keep) {
      try { fs.unlinkSync(dest); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
    try {
      fs.renameSync(src, dest);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

/**
 * 追加一条审计记录（JSONL，权限 600，带大小上限与轮转）。
 * 调用方只传入动作/字段名/结果/脱敏地址等元数据，**严禁写入字段取值或 token 明文**。
 * @param {string} profilesDir
 * @param {object} record
 * @param {{ maxBytes?: number, keepRotations?: number }} [options]
 */
function appendAuditLog(profilesDir, record, options = {}) {
  const dir = path.resolve(profilesDir);
  fs.mkdirSync(dir, { recursive: true });
  const logPath = getAuditLogPath(dir);
  try {
    const lst = fs.lstatSync(logPath);
    if (lst.isSymbolicLink()) {
      throw new Error(`[Profile] 拒绝写入符号链接审计文件：${logPath}`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : AUDIT_LOG_MAX_BYTES;
  const keepRotations = Number.isInteger(options.keepRotations) && options.keepRotations >= 0
    ? options.keepRotations
    : AUDIT_LOG_KEEP_ROTATIONS;
  const payload = {
    ts: new Date().toISOString(),
    ...(record && typeof record === 'object' ? record : {})
  };
  const line = `${JSON.stringify(payload)}\n`;
  let currentSize = 0;
  try {
    currentSize = fs.statSync(logPath).size;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (currentSize > 0 && currentSize + Buffer.byteLength(line, 'utf8') > maxBytes) {
    rotateAuditLog(logPath, keepRotations);
  }
  const fd = fs.openSync(logPath, 'a', 0o600);
  try {
    fs.writeSync(fd, line, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(logPath, 0o600); } catch (_) {}
}

module.exports = {
  AUDIT_LOG_FILENAME,
  AUDIT_LOG_MAX_BYTES,
  AUDIT_LOG_KEEP_ROTATIONS,
  getAuditLogPath,
  appendAuditLog
};
