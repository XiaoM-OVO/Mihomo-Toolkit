/**
 * Mihomo-Toolkit 高性能与高颜值分级日志系统
 * 支持:
 * 1. 五级日志过滤: silent(0), error(1), warn(2), info(3), debug(4)
 * 2. 作用域微标 (Tag) 定宽对齐与子模块命名空间 (IO, Cleaner, Strategy, CLI, Server 等)
 * 3. 多行树形图换行自动对齐缩进 (保持 ├── └── 视觉美感)
 * 4. 敏感信息自动脱敏 (redactLogs: Token, 密码, 认证参数)
 * 5. 零依赖 ANSI 语法高亮与终端降级 (支持 NO_COLOR 及非 TTY 自动剥离色彩)
 */

const LOG_LEVELS = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4
};

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  gray: '\x1b[90m',
  red: '\x1b[31m',
  boldRed: '\x1b[1;31m',
  green: '\x1b[32m',
  boldGreen: '\x1b[1;32m',
  yellow: '\x1b[33m',
  boldYellow: '\x1b[1;33m',
  blue: '\x1b[34m',
  boldBlue: '\x1b[1;34m',
  magenta: '\x1b[35m',
  boldMagenta: '\x1b[1;35m',
  cyan: '\x1b[36m',
  boldCyan: '\x1b[1;36m',
  white: '\x1b[37m'
};

const TAG_ABBR = {
  Cleaner: 'Clean',
  Strategy: 'Strat',
  Server: 'Server',
  IO: 'IO',
  CLI: 'CLI',
  Fetcher: 'Fetch',
  Builder: 'Build',
  Config: 'Config',
  Warmup: 'Warm',
  Cron: 'Cron'
};

const TAG_COLORS = {
  CLI: ANSI.magenta,
  Server: ANSI.magenta,
  IO: ANSI.cyan,
  Fetcher: ANSI.cyan,
  Fetch: ANSI.cyan,
  Cleaner: ANSI.yellow,
  Clean: ANSI.yellow,
  Strategy: ANSI.blue,
  Strat: ANSI.blue,
  Config: ANSI.cyan,
  Warmup: ANSI.yellow,
  Warm: ANSI.yellow,
  Cron: ANSI.blue,
  Success: ANSI.boldGreen,
  Error: ANSI.boldRed,
  Warn: ANSI.boldYellow
};

/**
 * 生成带本地时区偏移的 ISO 8601 时间戳。
 *
 * 形如 `2026-11-30T13:01:22+08:00`：跨天/跨月/跨年可排序，且带偏移量，
 * 直接被 Loki / ELK / journald 识别，无需依赖读取端所在的时区猜测。
 */
function formatTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offset}`;
}

function redactText(text) {
  if (typeof text !== 'string') return text;
  return text
    // Redact query params: token, auth, password, secret, key
    .replace(/([?&](?:token|auth|password|key|secret)=)[^&\s（）()"'<>]+/gi, '$1***')
    // Redact Authorization headers: Bearer xxx
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1***')
    // Redact userinfo: http(s)://user:password@host
    .replace(/(https?:\/\/)([^:@\s]+:[^@\s]+@)/gi, '$1***@')
    // Redact Proxy URIs: ss, vless, trojan, hy2, hysteria2, tuic, socks, socks5
    .replace(/((?:ss|vless|trojan|hysteria2|hy2|tuic|socks5|socks):\/\/)[^@\s]+@/gi, '$1***@')
    // Redact VMess Base64 payload
    .replace(/(vmess:\/\/)[A-Za-z0-9+/=_-]{10,}/gi, '$1***');
}

class Logger {
  /**
   * @param {object} options
   * @param {string} [options.level='info'] - silent | error | warn | info | debug
   * @param {string} [options.tag='CLI'] - 模块标签
   * @param {boolean} [options.timestamps=true] - 是否显示时间戳
   * @param {boolean} [options.colors] - 是否启用颜色 (默认根据 TTY 和 NO_COLOR 探测)
   * @param {boolean} [options.redact=true] - 是否自动脱敏
   * @param {number} [options.tagWidth=12] - 标签对齐总宽度
   * @param {Function} [options.out] - 自定义日志输出通道 (msg, level) => void
   */
  constructor(options = {}) {
    this.tag = options.tag || 'CLI';
    this.timestamps = options.timestamps !== false;
    this.redact = options.redact !== false;
    this.tagWidth = options.tagWidth || 12;
    this.out = options.out || null;

    const hasNoColor = typeof process !== 'undefined' && (!!process.env.NO_COLOR || process.env.TERM === 'dumb');
    const isTTY = typeof process !== 'undefined' && process.stdout && Boolean(process.stdout.isTTY);
    this.enableColors = options.colors !== undefined ? Boolean(options.colors) : (!hasNoColor && isTTY);

    this.setLevel(options.level || 'info');
  }

  setLevel(levelName) {
    const norm = String(levelName || 'info').toLowerCase();
    this.levelName = norm;
    this.level = LOG_LEVELS[norm] ?? LOG_LEVELS.info;
  }

  isLevelEnabled(levelName) {
    const val = LOG_LEVELS[String(levelName).toLowerCase()] ?? 0;
    return this.level >= val;
  }

  colorize(colorCode, text) {
    if (!this.enableColors || !colorCode) return text;
    return `${colorCode}${text}${ANSI.reset}`;
  }

  /**
   * 计算指定等级下的标签显示名称
   */
  resolveTag(levelType) {
    if (levelType === 'success') return 'Success';
    const base = this.tag;
    const abbr = TAG_ABBR[base] || base;

    if (levelType === 'debug') {
      return `${abbr}:DBG`;
    }
    if (levelType === 'warn') {
      return `${abbr}:WARN`;
    }
    if (levelType === 'error') {
      return `${abbr}:ERR`;
    }
    return base;
  }

  /**
   * 格式化并输出日志
   */
  write(levelType, args) {
    // 敏感信息脱敏与参数序列化
    const rawMsg = args.map(arg => {
      if (typeof arg === 'string') {
        return this.redact ? redactText(arg) : arg;
      }
      if (arg instanceof Error) {
        return arg.stack || arg.message;
      }
      if (typeof arg === 'object' && arg !== null) {
        try {
          return JSON.stringify(arg, null, 2);
        } catch {
          return String(arg);
        }
      }
      return String(arg);
    }).join(' ');

    const displayTag = this.resolveTag(levelType);
    const bracketTag = `[${displayTag}]`;
    const paddedTag = bracketTag.padEnd(this.tagWidth, ' ');

    // 确定标签色
    let tagColor = TAG_COLORS[displayTag] || TAG_COLORS[this.tag] || ANSI.cyan;
    if (levelType === 'debug') tagColor = ANSI.cyan;
    if (levelType === 'warn') tagColor = ANSI.boldYellow;
    if (levelType === 'error') tagColor = ANSI.boldRed;
    if (levelType === 'success') tagColor = ANSI.boldGreen;

    const coloredTag = this.colorize(tagColor, paddedTag);

    // 时间戳部分 (ISO 8601 含时区偏移，宽度随输出格式自适应)
    const timeStr = this.timestamps ? `${formatTimestamp()} ` : '';
    const coloredTime = this.timestamps ? this.colorize(ANSI.gray, timeStr) : '';

    // 多行树形分支对齐 (计算前缀纯文本长度以保持对齐)
    const prefixPlainLen = timeStr.length + this.tagWidth;
    const indentSpace = ' '.repeat(prefixPlainLen);

    const lines = rawMsg.split('\n');
    const formattedLines = lines.map((line, idx) => {
      if (idx === 0) {
        return `${coloredTime}${coloredTag} ${line}`;
      }
      return `${indentSpace} ${line}`;
    });

    const outputText = formattedLines.join('\n');

    if (typeof this.out === 'function') {
      this.out(outputText, levelType);
      return;
    }

    if (levelType === 'error') {
      console.error(outputText);
    } else if (levelType === 'warn') {
      console.warn(outputText);
    } else {
      console.log(outputText);
    }
  }

  debug(...args) {
    if (this.level >= LOG_LEVELS.debug) {
      this.write('debug', args);
    }
  }

  info(...args) {
    if (this.level >= LOG_LEVELS.info) {
      this.write('info', args);
    }
  }

  log(...args) {
    this.info(...args);
  }

  success(...args) {
    if (this.level >= LOG_LEVELS.info) {
      this.write('success', args);
    }
  }

  warn(...args) {
    if (this.level >= LOG_LEVELS.warn) {
      this.write('warn', args);
    }
  }

  error(...args) {
    if (this.level >= LOG_LEVELS.error) {
      this.write('error', args);
    }
  }

  /**
   * 衍生带有新命名空间的子 Logger (继承父级级别、色彩、脱敏配置)
   */
  child(childTag, overrides = {}) {
    return new Logger({
      level: this.levelName,
      timestamps: this.timestamps,
      colors: this.enableColors,
      redact: this.redact,
      tagWidth: this.tagWidth,
      out: this.out,
      ...overrides,
      tag: childTag
    });
  }
}

function createLogger(options = {}) {
  return new Logger(options);
}

/**
 * 重复事件门：按「来源 + 审计结果」隔离计数，用于安全审计类日志的降噪。
 * 仅服务于日志分级，不参与任何安全判定，调用方必须始终执行真实的检查与剥离。
 *
 * @param {number} [limit=200] 最大记忆条目数（超出后按插入顺序淘汰最旧键）
 * @returns {(key: string) => number} 返回该键的出现次数（1 表示首次）
 */
function createRepeatGate(limit = 200) {
  const counts = new Map();
  return function hit(key) {
    const next = (counts.get(key) || 0) + 1;
    if (counts.has(key)) counts.delete(key);
    counts.set(key, next);
    if (counts.size > limit) {
      const oldest = counts.keys().next().value;
      counts.delete(oldest);
    }
    return next;
  };
}

/**
 * 将毫秒时长格式化为紧凑可读文本（30s / 5m / 2h），供退避、冷却与轮询日志统一使用。
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec / 3600)}h`;
}

module.exports = {
  Logger,
  createLogger,
  createRepeatGate,
  formatDuration,
  redactText
};
