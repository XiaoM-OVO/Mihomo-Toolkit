/**
 * -----------------------------------------------------------------------------
 * Target: HTTP 订阅转换与策略构建服务端（兼容入口）
 * -----------------------------------------------------------------------------
 * 保持原有 require 路径与直接执行路径兼容；实现位于 ./server/ 子目录。
 */

'use strict';

const server = require('./server/index');

if (require.main === module) {
  server.startServer();
}

module.exports = server;
