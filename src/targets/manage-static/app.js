/* global document */
/**
 * `/manage` 自助配置管理前端（零依赖、无内联脚本/样式）。
 * 只用原生 DOM API 与 textContent 渲染服务端数据，避免 HTML 注入。
 */

'use strict';

(function initManageApp() {
  const state = {
    csrfToken: '',
    profile: null,
    fields: [],
    fieldByKey: new Map(),
    etag: '',
    revealed: false,
    baseManaged: {},
    model: {},
    routingHelp: null,
    busy: false,
    activeTab: 'basic'
  };

  const qs = (id) => document.getElementById(id);

  const dom = {
    loginView: qs('login-view'),
    loginForm: qs('login-form'),
    loginToken: qs('login-token'),
    loginError: qs('login-error'),
    loginSubmit: qs('login-submit'),
    appView: qs('app-view'),
    profileSummary: qs('profile-summary'),
    logoutBtn: qs('logout-btn'),
    banner: qs('banner'),
    tabs: [qs('tab-basic'), qs('tab-advanced'), qs('tab-health')],
    panels: {
      basic: qs('panel-basic'),
      advanced: qs('panel-advanced'),
      health: qs('panel-health')
    },
    revealToggle: qs('reveal-toggle'),
    subscriptionsHint: qs('subscriptions-hint'),
    subscriptionsList: qs('subscriptions-list'),
    addSubscription: qs('add-subscription'),
    routingYaml: qs('routing-yaml'),
    routingHint: qs('routing-hint'),
    routingDefault: qs('routing-default'),
    routingReset: qs('routing-reset'),
    routingHelpContent: qs('routing-help-content'),
    advancedFields: qs('advanced-fields'),
    healthContent: qs('health-content'),
    refreshHealth: qs('refresh-health'),
    dirtyIndicator: qs('dirty-indicator'),
    reloadBtn: qs('reload-btn'),
    previewBtn: qs('preview-btn'),
    saveBtn: qs('save-btn'),
    previewCard: qs('preview-card'),
    previewContent: qs('preview-content'),
    closePreview: qs('close-preview')
  };

  // ─── 通用 DOM 与数据工具 ──────────────────────────────────────────────────

  function cloneData(value) {
    if (value === undefined) return null;
    return JSON.parse(JSON.stringify(value));
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    const settings = attrs || {};
    for (const [key, value] of Object.entries(settings)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'text') {
        node.textContent = String(value);
      } else if (key === 'className') {
        node.className = String(value);
      } else if (key === 'dataset') {
        for (const [dataKey, dataValue] of Object.entries(value)) {
          node.dataset[dataKey] = String(dataValue);
        }
      } else if (
        key === 'role' || key === 'for' || key === 'type' || key === 'id' || key === 'name'
        || key === 'placeholder' || key === 'autocomplete' || key === 'spellcheck'
        || key === 'min' || key === 'max' || key === 'step' || key.startsWith('aria-')
      ) {
        node.setAttribute(key, String(value));
      } else if (key in node) {
        node[key] = value;
      } else {
        node.setAttribute(key, String(value));
      }
    }
    appendChildren(node, children);
    return node;
  }

  function appendChildren(node, children) {
    if (children === undefined || children === null) return;
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child === undefined || child === null || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        node.appendChild(document.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    }
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatErrorText(data) {
    const errors = data && Array.isArray(data.errors) ? data.errors : [];
    if (errors.length === 0) {
      if (data && data.message) return String(data.message);
      return '请求失败，请稍后重试';
    }
    return errors.map((item) => {
      const path = item && item.path ? `[${item.path}] ` : '';
      const message = item && item.message ? item.message : '未知错误';
      return `${path}${message}`;
    }).join('\n');
  }

  function describeValue(value) {
    if (value === null || value === undefined) return '默认';
    if (typeof value === 'boolean') return value ? '开启' : '关闭';
    if (typeof value === 'string') return value === '' ? '（空）' : value;
    if (typeof value === 'number') return String(value);
    return JSON.stringify(value);
  }

  // ─── 提示与视图切换 ───────────────────────────────────────────────────────

  function showBanner(message, kind) {
    dom.banner.textContent = String(message || '');
    dom.banner.className = `alert alert-${kind || 'info'}`;
    dom.banner.classList.remove('hidden');
  }

  function clearBanner() {
    dom.banner.textContent = '';
    dom.banner.className = 'alert hidden';
  }

  function setLoginError(message) {
    if (!message) {
      dom.loginError.textContent = '';
      dom.loginError.classList.add('hidden');
      return;
    }
    dom.loginError.textContent = String(message);
    dom.loginError.classList.remove('hidden');
  }

  function showLogin(message) {
    state.csrfToken = '';
    state.etag = '';
    state.profile = null;
    state.model = {};
    state.baseManaged = {};
    state.revealed = false;
    state.busy = false;
    dom.appView.classList.add('hidden');
    dom.loginView.classList.remove('hidden');
    clearBanner();
    dom.previewCard.classList.add('hidden');
    clearNode(dom.previewContent);
    setLoginError(message || '');
    dom.loginToken.value = '';
    dom.loginSubmit.disabled = false;
    dom.loginToken.focus();
  }

  function enterApp() {
    clearBanner();
    setLoginError('');
    dom.loginView.classList.add('hidden');
    dom.appView.classList.remove('hidden');
  }

  function switchTab(name) {
    state.activeTab = name;
    const order = ['basic', 'advanced', 'health'];
    dom.tabs.forEach((tab, index) => {
      const key = order[index];
      const active = key === name;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    for (const key of order) {
      dom.panels[key].classList.toggle('hidden', key !== name);
    }
    if (name === 'health') loadHealth();
  }

  // ─── API 请求 ─────────────────────────────────────────────────────────────

  async function apiRequest(method, path, options) {
    const opts = options || {};
    const headers = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && opts.csrf !== false) {
      headers['X-CSRF-Token'] = state.csrfToken;
    }
    if (opts.headers) Object.assign(headers, opts.headers);
    const init = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers
    };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    try {
      const response = await fetch(path, init);
      let data = null;
      try {
        data = await response.json();
      } catch (_) {
        data = null;
      }
      return { status: response.status, ok: response.ok, data };
    } catch (_) {
      return {
        status: 0,
        ok: false,
        data: {
          ok: false,
          errors: [{ code: 'network-error', path: '', message: '无法连接服务，请检查网络或服务状态' }]
        }
      };
    }
  }

  // ─── 模型初始化与脏字段追踪 ───────────────────────────────────────────────

  function normalizeBaseValue(field, raw) {
    if (field.kind === 'subscription-list') {
      return Array.isArray(raw) ? cloneData(raw) : [];
    }
    if (field.kind === 'routing-yaml') {
      return typeof raw === 'string' ? raw : null;
    }
    return raw === undefined ? null : cloneData(raw);
  }

  function initModel(data) {
    state.fields = Array.isArray(data.fields) ? data.fields : [];
    state.fieldByKey = new Map(state.fields.map((field) => [field.key, field]));
    state.etag = typeof data.etag === 'string' ? data.etag : '';
    state.profile = data.profile && typeof data.profile === 'object' ? data.profile : null;
    state.revealed = data.revealed === true;
    state.routingHelp = data.routingHelp && typeof data.routingHelp === 'object' ? data.routingHelp : null;

    const managed = data.managed && typeof data.managed === 'object' ? data.managed : {};
    state.baseManaged = {};
    state.model = {};
    for (const field of state.fields) {
      const base = normalizeBaseValue(field, managed[field.key]);
      state.baseManaged[field.key] = base;
      state.model[field.key] = cloneData(base);
    }
  }

  function subscriptionListEditable() {
    return state.revealed === true;
  }

  function computeDirtyKeys() {
    const dirty = [];
    for (const field of state.fields) {
      const key = field.key;
      if (field.kind === 'subscription-list') {
        if (!subscriptionListEditable()) continue;
        const base = state.baseManaged[key] || [];
        const current = state.model[key] || [];
        if (JSON.stringify(current) !== JSON.stringify(base)) dirty.push(key);
      } else if (state.model[key] !== state.baseManaged[key]) {
        dirty.push(key);
      }
    }
    return dirty;
  }

  function buildPatch() {
    const patch = {};
    const dirty = computeDirtyKeys();
    for (const key of dirty) {
      const field = state.fieldByKey.get(key);
      if (!field) continue;
      if (field.kind === 'subscription-list') {
        patch[key] = cloneData(state.model[key]);
      } else {
        patch[key] = state.model[key];
      }
    }
    return patch;
  }

  function updateDirtyIndicator() {
    const dirty = computeDirtyKeys();
    if (dirty.length === 0) {
      dom.dirtyIndicator.textContent = '没有未保存的修改';
    } else {
      dom.dirtyIndicator.textContent = `有 ${dirty.length} 项未保存的修改`;
    }
    const dirtySet = new Set(dirty);
    for (const badge of document.querySelectorAll('[data-dirty-key]')) {
      const key = badge.getAttribute('data-dirty-key');
      badge.classList.toggle('hidden', !dirtySet.has(key));
    }
    for (const current of document.querySelectorAll('[data-current-key]')) {
      const key = current.getAttribute('data-current-key');
      const field = state.fieldByKey.get(key);
      current.textContent = `默认：${describeValue(field ? field.default : null)} · 当前：${describeValue(state.model[key])}`;
    }
    for (const resetBtn of document.querySelectorAll('[data-reset-field]')) {
      const key = resetBtn.getAttribute('data-reset-field');
      resetBtn.disabled = state.busy || state.model[key] === null;
    }
    if (dom.routingReset) dom.routingReset.disabled = state.busy || state.model.routing === null;
    if (dom.routingDefault) dom.routingDefault.disabled = state.busy || !state.routingHelp;
  }

  function setBusy(busy) {
    state.busy = busy;
    dom.saveBtn.disabled = busy;
    dom.previewBtn.disabled = busy;
    dom.reloadBtn.disabled = busy;
    dom.addSubscription.disabled = busy || !subscriptionListEditable();
    dom.logoutBtn.disabled = busy;
    if (dom.routingYaml) dom.routingYaml.disabled = busy;
    if (dom.routingReset) dom.routingReset.disabled = busy || state.model.routing === null;
    if (dom.routingDefault) dom.routingDefault.disabled = busy || !state.routingHelp;
  }

  // ─── 渲染：订阅源 ─────────────────────────────────────────────────────────

  function getUrlProp(entry) {
    if (Object.prototype.hasOwnProperty.call(entry, 'uri') && !Object.prototype.hasOwnProperty.call(entry, 'url')) {
      return 'uri';
    }
    return 'url';
  }

  function renderSubscriptions() {
    const list = state.model.subscriptions || [];
    const editable = subscriptionListEditable() && !state.busy;
    clearNode(dom.subscriptionsList);

    if (editable) {
      dom.subscriptionsHint.textContent = '可新增、修改或移除订阅源；保存后访问 /sub 即生效。';
    } else if (subscriptionListEditable()) {
      dom.subscriptionsHint.textContent = '正在处理请求，请稍候…';
    } else {
      dom.subscriptionsHint.textContent = '订阅链接已打码隐藏。勾选上方「显示真实订阅链接」后即可编辑订阅源。';
    }
    dom.revealToggle.checked = state.revealed;
    dom.addSubscription.disabled = !editable;

    if (list.length === 0) {
      dom.subscriptionsList.appendChild(el('p', { className: 'muted', text: '暂无订阅源，点击「新增订阅」添加。' }));
      return;
    }

    list.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        dom.subscriptionsList.appendChild(el('div', { className: 'sub-card' }, [
          el('p', { className: 'muted', text: `第 ${index + 1} 项格式异常（非对象），请移除后重新添加。` }),
          el('div', { className: 'card-foot' }, [
            el('button', {
              className: 'btn btn-small btn-danger',
              type: 'button',
              dataset: { removeSub: index },
              disabled: !editable,
              text: '移除'
            })
          ])
        ]));
        return;
      }
      const urlProp = getUrlProp(entry);
      const card = el('fieldset', { className: 'sub-card' });
      card.appendChild(el('legend', {}, [
        `订阅 ${index + 1}`,
        el('span', { className: 'dirty-badge hidden', dataset: { dirtyKey: 'subscriptions' }, text: '已修改' })
      ]));
      const tagInput = el('input', {
        type: 'text',
        id: `sub-tag-${index}`,
        value: typeof entry.tag === 'string' ? entry.tag : '',
        placeholder: '例如：机场 A',
        disabled: !editable,
        dataset: { subIndex: index, prop: 'tag' }
      });
      const urlInput = el('input', {
        type: 'url',
        id: `sub-url-${index}`,
        value: typeof entry[urlProp] === 'string' ? entry[urlProp] : '',
        placeholder: 'https://example.com/subscription',
        spellcheck: false,
        autocomplete: 'off',
        disabled: !editable,
        dataset: { subIndex: index, prop: urlProp }
      });
      const enabledInput = el('input', {
        type: 'checkbox',
        id: `sub-enabled-${index}`,
        checked: entry.enabled !== false,
        disabled: !editable,
        dataset: { subIndex: index, prop: 'enabled' }
      });
      const retryInput = el('input', {
        type: 'number',
        id: `sub-retry-${index}`,
        min: 0,
        step: 1,
        value: typeof entry.retry === 'number' ? String(entry.retry) : '',
        placeholder: '默认',
        disabled: !editable,
        dataset: { subIndex: index, prop: 'retry', numeric: '1' }
      });
      const resetDayInput = el('input', {
        type: 'number',
        id: `sub-reset-day-${index}`,
        min: 1,
        max: 31,
        step: 1,
        value: typeof entry.resetDay === 'number' ? String(entry.resetDay) : '',
        placeholder: '1-31',
        disabled: !editable,
        dataset: { subIndex: index, prop: 'resetDay', numeric: '1' }
      });

      card.appendChild(el('div', { className: 'sub-grid' }, [
        el('div', { className: 'field' }, [
          el('label', { for: `sub-tag-${index}`, text: '备注名称' }),
          tagInput
        ]),
        el('div', { className: 'field' }, [
          el('label', { for: `sub-url-${index}`, text: '订阅链接' }),
          urlInput
        ]),
        el('div', { className: 'field' }, [
          el('label', { for: `sub-retry-${index}`, text: '失败重试次数（可选）' }),
          retryInput
        ]),
        el('div', { className: 'field' }, [
          el('label', { for: `sub-reset-day-${index}`, text: '每月流量重置日（可选）' }),
          resetDayInput
        ])
      ]));
      card.appendChild(el('div', { className: 'inline-actions' }, [
        el('label', { className: 'checkbox-row', for: `sub-enabled-${index}` }, [
          enabledInput,
          el('span', { text: '启用该订阅' })
        ]),
        el('button', {
          className: 'btn btn-small btn-danger',
          type: 'button',
          dataset: { removeSub: index },
          disabled: !editable,
          text: '移除'
        })
      ]));
      dom.subscriptionsList.appendChild(card);
    });
  }

  // ─── 渲染：分流 DSL 编辑器与参考说明 ──────────────────────────────────────

  function updateRoutingHint(raw) {
    if (raw === null || raw === undefined) {
      dom.routingHint.textContent = '当前使用默认分流表（profile 中未写入 routing 键）。留空保存会保持默认；可点击「填入默认分流表」后在此基础上修改。';
    } else {
      dom.routingHint.textContent = '当前正在编辑 profile 中的 routing 表。留空并保存会删除 routing 键、回退默认分流表；非空内容保存后立即生效。';
    }
  }

  function renderRoutingEditor() {
    const raw = state.model.routing;
    const text = raw === null || raw === undefined ? '' : String(raw);
    if (dom.routingYaml.value !== text) dom.routingYaml.value = text;
    dom.routingYaml.disabled = state.busy;
    dom.routingReset.disabled = state.busy || raw === null;
    dom.routingDefault.disabled = state.busy || !state.routingHelp;
    updateRoutingHint(raw);
  }

  function buildTokenTags(list) {
    const row = el('div', { className: 'help-row' });
    for (const item of list) {
      row.appendChild(el('span', { className: 'token-tag', text: item }));
    }
    return row;
  }

  function buildRoutingHelpSection(title, children) {
    return el('div', { className: 'help-section' }, [
      el('h3', { text: title }),
      ...(Array.isArray(children) ? children : [children])
    ]);
  }

  function renderRoutingHelp() {
    clearNode(dom.routingHelpContent);
    const help = state.routingHelp;
    if (!help) {
      dom.routingHelpContent.appendChild(el('p', { className: 'muted', text: '暂无可用的分流写法说明。' }));
      return;
    }

    const notes = Array.isArray(help.notes) ? help.notes : [];
    if (notes.length > 0) {
      const list = el('ul', { className: 'help-notes' });
      for (const note of notes) list.appendChild(el('li', { text: String(note) }));
      dom.routingHelpContent.appendChild(list);
    }

    const entryFields = Array.isArray(help.entryFields) ? help.entryFields : [];
    if (entryFields.length > 0) {
      const list = el('ul', { className: 'help-notes' });
      for (const field of entryFields) {
        const item = el('li', {}, [
          el('code', { text: String(field.syntax || field.key || '') }),
          `：${String(field.description || '')}`
        ]);
        list.appendChild(item);
      }
      dom.routingHelpContent.appendChild(buildRoutingHelpSection('字段速查', list));
    }

    const examples = Array.isArray(help.examples) ? help.examples : [];
    if (examples.length > 0) {
      const cards = examples.map((example) => el('div', { className: 'example-card' }, [
        el('div', { className: 'example-head' }, [
          el('span', { text: String(example.title || '示例') }),
          el('button', {
            className: 'btn btn-small',
            type: 'button',
            dataset: { snippet: String(example.yaml || '') },
            disabled: state.busy,
            text: '追加此示例'
          })
        ]),
        el('pre', { className: 'code-block', text: String(example.yaml || '') })
      ]));
      const list = el('div', { className: 'stack' });
      for (const card of cards) list.appendChild(card);
      dom.routingHelpContent.appendChild(buildRoutingHelpSection('常见写法示例', list));
    }

    const presets = Array.isArray(help.presets) ? help.presets : [];
    if (presets.length > 0) {
      const row = el('div', { className: 'help-row' });
      for (const preset of presets) {
        row.appendChild(el('button', {
          className: 'token-btn',
          type: 'button',
          dataset: { snippet: `- preset: ${preset.key}` },
          disabled: state.busy,
          title: `追加 - preset: ${preset.key}`
        }, [
          `${preset.label || preset.key} `,
          el('code', { text: String(preset.key) })
        ]));
      }
      dom.routingHelpContent.appendChild(buildRoutingHelpSection('可用预设（preset）', row));
    }

    const serviceGroups = Array.isArray(help.serviceGroups) ? help.serviceGroups : [];
    if (serviceGroups.length > 0) {
      const blocks = [];
      for (const group of serviceGroups) {
        const services = Array.isArray(group.services) ? group.services : [];
        if (services.length === 0) continue;
        const row = el('div', { className: 'help-row' });
        for (const service of services) {
          row.appendChild(el('button', {
            className: 'token-btn',
            type: 'button',
            dataset: { snippet: `- service: ${service.key}` },
            disabled: state.busy,
            title: `追加 - service: ${service.key}`
          }, [
            `${service.name || service.key} `,
            el('code', { text: String(service.key) })
          ]));
        }
        blocks.push(el('p', { className: 'muted', text: String(group.label || group.key) }));
        blocks.push(row);
      }
      dom.routingHelpContent.appendChild(buildRoutingHelpSection('可用服务（service）', blocks));
    }

    const targetBlocks = [];
    const builtinTargets = Array.isArray(help.builtinTargets) ? help.builtinTargets : [];
    if (builtinTargets.length > 0) {
      targetBlocks.push(el('p', { className: 'muted', text: '内置目标：' }));
      targetBlocks.push(buildTokenTags(builtinTargets));
    }
    const currentGroups = Array.isArray(help.currentGroups) ? help.currentGroups : [];
    if (currentGroups.length > 0) {
      targetBlocks.push(el('p', { className: 'muted', text: '当前 profile 声明的策略组：' }));
      targetBlocks.push(buildTokenTags(currentGroups));
    }
    const directoryGroups = Array.isArray(help.directoryGroups) ? help.directoryGroups : [];
    if (directoryGroups.length > 0) {
      targetBlocks.push(el('p', { className: 'muted', text: '目录组 ref 键（可直接写 ref 或组名）：' }));
      targetBlocks.push(buildTokenTags(directoryGroups.map((item) => (
        item && item.ref && item.name && item.name !== item.ref
          ? `${item.ref}（${item.name}）`
          : String((item && item.ref) || (item && item.name) || '')
      ))));
    }
    const pools = Array.isArray(help.pools) ? help.pools : [];
    if (pools.length > 0) {
      targetBlocks.push(el('p', { className: 'muted', text: '节点池目标：' }));
      targetBlocks.push(buildTokenTags(pools));
    }
    if (targetBlocks.length > 0) {
      dom.routingHelpContent.appendChild(buildRoutingHelpSection('可用目标（to）', targetBlocks));
    }
  }

  // ─── 渲染：高级清洗字段 ───────────────────────────────────────────────────

  function renderAdvanced() {
    clearNode(dom.advancedFields);
    const scalarFields = state.fields.filter((field) => (
      field.kind !== 'subscription-list' && field.kind !== 'routing-yaml'
    ));
    if (scalarFields.length === 0) {
      dom.advancedFields.appendChild(el('p', { className: 'muted', text: '没有可编辑的高级选项。' }));
      return;
    }
    for (const field of scalarFields) {
      const key = field.key;
      const raw = state.model[key];
      const row = el('div', { className: 'field' }, [
        el('div', {}, [
          el('label', { className: 'field-label', for: `field-${key}`, text: field.doc || key }),
          el('span', { className: 'dirty-badge hidden', dataset: { dirtyKey: key }, text: '已修改' })
        ]),
        el('span', {
          className: 'hint',
          dataset: { currentKey: key },
          text: `默认：${describeValue(field.default)} · 当前：${describeValue(raw)}`
        })
      ]);

      if (field.kind === 'boolean') {
        const checkbox = el('input', {
          type: 'checkbox',
          id: `field-${key}`,
          checked: raw === null ? field.default === true : raw === true,
          disabled: state.busy,
          dataset: { fieldKey: key, fieldKind: 'boolean' }
        });
        row.appendChild(el('div', { className: 'inline-actions' }, [
          el('label', { className: 'checkbox-row', for: `field-${key}` }, [checkbox, el('span', { text: '启用' })]),
          el('button', {
            className: 'btn btn-small',
            type: 'button',
            dataset: { resetField: key },
            disabled: state.busy || raw === null,
            text: '恢复默认'
          })
        ]));
      } else {
        const input = el('input', {
          type: 'text',
          id: `field-${key}`,
          value: raw === null ? '' : String(raw),
          placeholder: field.default === undefined || field.default === null ? '' : String(field.default),
          disabled: state.busy,
          dataset: { fieldKey: key, fieldKind: 'string' }
        });
        row.appendChild(input);
        row.appendChild(el('div', { className: 'inline-actions' }, [
          el('button', {
            className: 'btn btn-small',
            type: 'button',
            dataset: { resetField: key },
            disabled: state.busy || raw === null,
            text: '恢复默认'
          })
        ]));
      }
      dom.advancedFields.appendChild(row);
    }
  }

  // ─── 渲染：整体与预览 / 健康 ──────────────────────────────────────────────

  function renderProfileHeader() {
    const profile = state.profile;
    if (!profile) {
      dom.profileSummary.textContent = '';
      return;
    }
    const parts = [`账号：${profile.name || profile.id}`];
    if (profile.role) parts.push(`角色：${profile.role === 'admin' ? '管理员' : '普通用户'}`);
    if (profile.limits && Number.isFinite(profile.limits.maxSubscriptions)) {
      parts.push(`订阅上限：${profile.limits.maxSubscriptions}`);
    }
    dom.profileSummary.textContent = parts.join(' · ');
  }

  function renderAll() {
    renderProfileHeader();
    renderSubscriptions();
    renderRoutingEditor();
    renderRoutingHelp();
    renderAdvanced();
    updateDirtyIndicator();
    setBusy(state.busy);
  }

  function renderPreview(data) {
    clearNode(dom.previewContent);
    dom.previewCard.classList.remove('hidden');

    const valid = data.valid !== false;
    dom.previewContent.appendChild(el('div', {
      className: `alert ${valid ? 'alert-success' : 'alert-error'}`,
      text: valid ? '静态校验通过，可以保存。' : '静态校验未通过，请修正后再保存。'
    }));

    const summary = data.summary || {};
    const table = el('table', { className: 'kv-table' });
    const rows = [
      ['订阅总数', summary.subscriptions ? String(summary.subscriptions.total) : '—'],
      ['启用订阅数', summary.subscriptions ? String(summary.subscriptions.enabled) : '—'],
      ['策略组数量', summary.groups !== undefined ? String(summary.groups) : '—'],
      ['分流规则数量', summary.routing !== undefined ? String(summary.routing) : '—'],
      ['内联节点数量（静态摘要）', summary.proxies !== undefined ? String(summary.proxies) : '—'],
      ['输出模式', summary.outputMode || 'config']
    ];
    for (const [label, value] of rows) {
      table.appendChild(el('tr', {}, [
        el('th', { text: label }),
        el('td', { text: value })
      ]));
    }
    dom.previewContent.appendChild(table);

    const savedCache = data.savedCache;
    if (savedCache && typeof savedCache === 'object') {
      const cacheTitle = el('p', { className: 'muted', text: savedCache.label || '已保存配置的最近缓存摘要' });
      dom.previewContent.appendChild(cacheTitle);
      if (savedCache.available) {
        const artifact = savedCache.artifact || {};
        const cacheTable = el('table', { className: 'kv-table' });
        const cacheRows = [
          ['状态', savedCache.status === 'fresh' ? '新鲜' : '可兜底（旧缓存）'],
          ['生成时间', savedCache.cachedAt || '—'],
          ['剩余可用（秒）', String(savedCache.remainingSec || 0)],
          ['是否降级', savedCache.degraded ? '是' : '否'],
          ['可用订阅数', String(savedCache.usableSubCount || 0)],
          ['产物节点数', String(artifact.proxies !== undefined ? artifact.proxies : 0)],
          ['产物大小（字节）', String(artifact.yamlBytes !== undefined ? artifact.yamlBytes : 0)]
        ];
        if (Array.isArray(savedCache.failedTags) && savedCache.failedTags.length > 0) {
          cacheRows.push(['失败订阅标签', savedCache.failedTags.join('、')]);
        }
        if (Array.isArray(savedCache.staleTags) && savedCache.staleTags.length > 0) {
          cacheRows.push(['旧缓存订阅标签', savedCache.staleTags.join('、')]);
        }
        for (const [label, value] of cacheRows) {
          cacheTable.appendChild(el('tr', {}, [
            el('th', { text: label }),
            el('td', { text: value })
          ]));
        }
        dom.previewContent.appendChild(cacheTable);
      } else {
        dom.previewContent.appendChild(el('p', { className: 'muted', text: savedCache.message || '暂无可用的已保存配置缓存摘要。' }));
      }
    }

    const errors = Array.isArray(data.errors) ? data.errors : [];
    if (errors.length > 0) {
      const list = el('ul', { className: 'error-list' });
      for (const item of errors) {
        const path = item && item.path ? `[${item.path}] ` : '';
        list.appendChild(el('li', { text: `${path}${item && item.message ? item.message : '校验失败'}` }));
      }
      dom.previewContent.appendChild(list);
    }
    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    if (warnings.length > 0) {
      const list = el('ul', { className: 'error-list' });
      for (const warning of warnings) {
        const text = typeof warning === 'string' ? warning : (warning && warning.message) || '提示';
        list.appendChild(el('li', { text }));
      }
      dom.previewContent.appendChild(list);
    }
  }

  function renderHealth(data) {
    clearNode(dom.healthContent);
    const health = data && data.health ? data.health : {};
    const subs = health.subscriptions || {};
    const cache = health.cache || {};
    const limits = health.limits || {};
    const rows = [
      ['账号', health.name || health.id || '—'],
      ['状态', health.disabled ? '已停用' : '正常'],
      ['配置已加载', health.config && health.config.loaded ? '是' : '否'],
      ['当前并发构建数', String(health.activeBuilds || 0)],
      ['并发上限', String(limits.maxConcurrentBuilds !== undefined ? limits.maxConcurrentBuilds : '—')],
      ['订阅上限', String(limits.maxSubscriptions !== undefined ? limits.maxSubscriptions : '—')],
      ['启用的订阅数', String(subs.enabled || 0)],
      ['最近构建时间', subs.lastBuildAt || '尚未构建'],
      ['最近构建成功', subs.lastBuildOk ? '是' : '否'],
      ['降级交付', subs.degraded ? '是' : '否'],
      ['可用订阅数', String(subs.usableSubCount || 0)],
      ['失败订阅数', String(subs.failedSubCount || 0)],
      ['旧缓存订阅数', String(subs.staleSubCount || 0)],
      ['存在失败订阅', subs.hasFailedSub ? '是' : '否'],
      ['存在终态失败', subs.hasTerminalFailure ? '是' : '否'],
      ['缓存命中 / 查询', `${cache.hits || 0} / ${cache.lookups || 0}`],
      ['缓存命中率', `${Math.round((cache.hitRate || 0) * 100)}%`],
      ['缓存条目 / 上限', `${cache.size || 0} / ${cache.maxEntries || 0}`]
    ];
    const table = el('table', { className: 'kv-table' });
    for (const [label, value] of rows) {
      table.appendChild(el('tr', {}, [
        el('th', { text: label }),
        el('td', { text: value })
      ]));
    }
    dom.healthContent.appendChild(table);
  }

  // ─── 数据加载与保存 ───────────────────────────────────────────────────────

  async function loadProfile(reveal, options) {
    const opts = options || {};
    if (!opts.keepBanner) clearBanner();
    setBusy(true);
    const path = reveal ? '/manage/api/profile?reveal=1' : '/manage/api/profile';
    const res = await apiRequest('GET', path);
    if (res.status === 401) {
      setBusy(false);
      showLogin('会话已过期或无效，请重新登录。');
      return false;
    }
    if (!res.ok || !res.data || res.data.ok !== true) {
      setBusy(false);
      showBanner(`加载配置失败：\n${formatErrorText(res.data)}`, 'error');
      return false;
    }
    initModel(res.data);
    dom.revealToggle.checked = state.revealed;
    setBusy(false);
    renderAll();
    return true;
  }

  async function loadHealth() {
    clearNode(dom.healthContent);
    dom.healthContent.appendChild(el('p', { className: 'muted', text: '正在加载运行状态…' }));
    const res = await apiRequest('GET', '/manage/api/profile/health');
    if (res.status === 401) {
      showLogin('会话已过期或无效，请重新登录。');
      return;
    }
    if (!res.ok || !res.data || res.data.ok !== true) {
      clearNode(dom.healthContent);
      dom.healthContent.appendChild(el('p', { className: 'alert alert-error', text: `加载运行状态失败：${formatErrorText(res.data)}` }));
      return;
    }
    renderHealth(res.data);
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    const token = dom.loginToken.value.trim();
    if (!token) {
      setLoginError('请输入访问令牌。');
      dom.loginToken.focus();
      return;
    }
    setLoginError('');
    dom.loginSubmit.disabled = true;
    const res = await apiRequest('POST', '/manage/api/login', { body: { token }, csrf: false });
    dom.loginSubmit.disabled = false;
    if (!res.ok || !res.data || res.data.ok !== true) {
      const message = res.status === 429 ? '登录尝试过于频繁，请稍后再试。' : formatErrorText(res.data);
      setLoginError(message);
      dom.loginToken.select();
      return;
    }
    state.csrfToken = res.data.csrfToken || (res.data.session && res.data.session.csrfToken) || '';
    dom.loginToken.value = '';
    enterApp();
    await loadProfile(false);
  }

  async function handleLogout() {
    if (state.busy) return;
    setBusy(true);
    await apiRequest('POST', '/manage/api/logout', { body: {} });
    setBusy(false);
    showLogin('');
  }

  async function handleRevealToggle() {
    const wantReveal = dom.revealToggle.checked;
    const ok = await loadProfile(wantReveal);
    if (!ok) {
      dom.revealToggle.checked = state.revealed;
    }
  }

  async function handleReload() {
    if (state.busy) return;
    await loadProfile(state.revealed);
    if (state.csrfToken) showBanner('已重新加载当前配置。', 'info');
  }

  function handleAddSubscription() {
    if (!subscriptionListEditable() || state.busy) return;
    if (!Array.isArray(state.model.subscriptions)) state.model.subscriptions = [];
    state.model.subscriptions.push({ tag: '', url: '', enabled: true });
    renderSubscriptions();
    updateDirtyIndicator();
    const inputs = dom.subscriptionsList.querySelectorAll('input[data-prop="tag"]');
    if (inputs.length > 0) inputs[inputs.length - 1].focus();
  }

  function handleSubscriptionEvent(event) {
    const target = event.target;
    if (!target || !target.dataset) return;
    if (target.dataset.removeSub !== undefined) {
      const index = Number(target.dataset.removeSub);
      if (!Number.isInteger(index) || index < 0 || !Array.isArray(state.model.subscriptions)) return;
      if (state.busy || !subscriptionListEditable()) return;
      state.model.subscriptions.splice(index, 1);
      renderSubscriptions();
      updateDirtyIndicator();
      return;
    }
    if (!subscriptionListEditable() || state.busy) return;
    const index = Number(target.dataset.subIndex);
    const prop = target.dataset.prop;
    if (!Number.isInteger(index) || !prop) return;
    const entry = state.model.subscriptions && state.model.subscriptions[index];
    if (!entry || typeof entry !== 'object') return;
    if (prop === 'enabled') {
      entry.enabled = target.checked === true;
    } else if (target.dataset.numeric === '1') {
      const raw = String(target.value || '').trim();
      if (raw === '') {
        delete entry[prop];
      } else {
        const num = Number(raw);
        if (Number.isFinite(num)) entry[prop] = num;
      }
    } else {
      entry[prop] = String(target.value);
    }
    updateDirtyIndicator();
  }

  function handleAdvancedInput(event) {
    const target = event.target;
    if (!target || !target.dataset || !target.dataset.fieldKey) return;
    if (state.busy) return;
    const key = target.dataset.fieldKey;
    const field = state.fieldByKey.get(key);
    if (!field) return;
    if (field.kind === 'boolean') {
      if (event.type !== 'change') return;
      state.model[key] = target.checked === true;
      updateDirtyIndicator();
    } else {
      if (event.type !== 'input') return;
      const value = String(target.value);
      state.model[key] = value === '' ? null : value;
      updateDirtyIndicator();
    }
  }

  function handleAdvancedClick(event) {
    const target = event.target;
    if (!target || !target.dataset || !target.dataset.resetField) return;
    if (state.busy) return;
    const key = target.dataset.resetField;
    if (!state.fieldByKey.has(key)) return;
    state.model[key] = null;
    renderAdvanced();
    updateDirtyIndicator();
  }

  function handleRoutingInput(event) {
    if (state.busy) return;
    const target = event.target;
    if (!target) return;
    const value = String(target.value);
    state.model.routing = value.trim() === '' ? null : value;
    updateRoutingHint(state.model.routing);
    updateDirtyIndicator();
  }

  function handleRoutingReset() {
    if (state.busy) return;
    state.model.routing = null;
    renderRoutingEditor();
    updateDirtyIndicator();
  }

  function handleRoutingDefaultFill() {
    if (state.busy) return;
    const help = state.routingHelp;
    if (!help || typeof help.defaultYaml !== 'string') return;
    state.model.routing = help.defaultYaml;
    renderRoutingEditor();
    updateDirtyIndicator();
  }

  function appendRoutingSnippet(snippet) {
    if (state.busy || typeof snippet !== 'string' || !snippet.trim()) return;
    const current = typeof state.model.routing === 'string' ? state.model.routing : '';
    const trimmed = current.replace(/\s+$/, '');
    state.model.routing = `${trimmed ? `${trimmed}\n` : ''}${snippet}\n`;
    renderRoutingEditor();
    updateDirtyIndicator();
    dom.routingYaml.focus();
  }

  function handleRoutingHelpClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const button = target.closest('button[data-snippet]');
    if (!button) return;
    appendRoutingSnippet(button.getAttribute('data-snippet') || '');
  }

  async function handlePreview() {
    if (state.busy) return;
    const patch = buildPatch();
    setBusy(true);
    const res = await apiRequest('POST', '/manage/api/profile/preview', { body: patch });
    setBusy(false);
    if (res.status === 401) {
      showLogin('会话已过期或无效，请重新登录。');
      return;
    }
    if (!res.ok || !res.data || res.data.ok !== true) {
      if (res.status === 409 && res.data && res.data.etag) {
        state.etag = res.data.etag;
      }
      showBanner(`校验预览失败：\n${formatErrorText(res.data)}`, 'error');
      return;
    }
    showBanner('校验预览完成（未写入磁盘）。', 'info');
    renderPreview(res.data);
  }

  async function handleSave() {
    if (state.busy) return;
    const patch = buildPatch();
    if (Object.keys(patch).length === 0) {
      showBanner('没有需要保存的修改。', 'info');
      return;
    }
    setBusy(true);
    const res = await apiRequest('PUT', '/manage/api/profile', {
      body: patch,
      headers: { 'If-Match': state.etag }
    });
    setBusy(false);
    if (res.status === 401) {
      showLogin('会话已过期或无效，请重新登录。');
      return;
    }
    if (res.status === 409) {
      if (res.data && typeof res.data.etag === 'string') state.etag = res.data.etag;
      showBanner('保存失败：配置已被其他会话更新。请先点击「重新加载」合并最新内容后再保存。', 'error');
      return;
    }
    if (!res.ok || !res.data || res.data.ok !== true) {
      showBanner(`保存失败：\n${formatErrorText(res.data)}`, 'error');
      return;
    }
    const changed = res.data.changed === true;
    if (typeof res.data.etag === 'string') state.etag = res.data.etag;
    const ok = await loadProfile(state.revealed, { keepBanner: true });
    if (ok) {
      showBanner(changed ? '保存成功，配置已写入并立即生效。' : '内容没有变化，未写入磁盘。', changed ? 'success' : 'info');
    }
  }

  // ─── 事件绑定与启动 ───────────────────────────────────────────────────────

  dom.loginForm.addEventListener('submit', handleLoginSubmit);
  dom.logoutBtn.addEventListener('click', handleLogout);
  dom.revealToggle.addEventListener('change', handleRevealToggle);
  dom.subscriptionsList.addEventListener('input', handleSubscriptionEvent);
  dom.subscriptionsList.addEventListener('change', handleSubscriptionEvent);
  dom.subscriptionsList.addEventListener('click', handleSubscriptionEvent);
  dom.addSubscription.addEventListener('click', handleAddSubscription);
  dom.advancedFields.addEventListener('change', handleAdvancedInput);
  dom.advancedFields.addEventListener('input', handleAdvancedInput);
  dom.advancedFields.addEventListener('click', handleAdvancedClick);
  dom.routingYaml.addEventListener('input', handleRoutingInput);
  dom.routingReset.addEventListener('click', handleRoutingReset);
  dom.routingDefault.addEventListener('click', handleRoutingDefaultFill);
  dom.routingHelpContent.addEventListener('click', handleRoutingHelpClick);
  dom.reloadBtn.addEventListener('click', handleReload);
  dom.previewBtn.addEventListener('click', handlePreview);
  dom.saveBtn.addEventListener('click', handleSave);
  dom.refreshHealth.addEventListener('click', loadHealth);
  dom.closePreview.addEventListener('click', () => dom.previewCard.classList.add('hidden'));
  dom.tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => switchTab(['basic', 'advanced', 'health'][index]));
  });

  async function boot() {
    const res = await apiRequest('GET', '/manage/api/session');
    if (res.ok && res.data && res.data.ok === true) {
      state.csrfToken = res.data.csrfToken || (res.data.session && res.data.session.csrfToken) || '';
      enterApp();
      const loaded = await loadProfile(false);
      if (!loaded && !state.profile) {
        // 进入应用后加载失败（非 401）时仍停留在应用页并提供重新加载
      }
      return;
    }
    showLogin('');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
