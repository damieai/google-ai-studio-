// ==UserScript==
// @name         AI Studio 侧边栏自动隐藏 / Sidebar Auto-Hide
// @namespace    https://github.com/yourname/aistudio-sidebar-autohide
// @version      8.1.1
// @description  隐藏 Google AI Studio 左右侧边栏；左栏隐藏后顶部原生菜单按钮（打开导航菜单 / Open navigation menu）仍可展开/收起抽屉，原生按钮不在时自动在原位补一个备用按钮。自动锁定 Thinking level、Grounding、URL context、Code execution，并自动在 System instructions 里选中指定模板（默认 search）后关闭面板。
// @author       you
// @match        https://aistudio.google.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 选择器（2026-12 版页面） ================= */
  const CANDIDATES = {
    left:  ['ms-navbar-v2', 'ms-navbar-v', 'ms-navbar', 'ms-side-navigation'],
    right: ['ms-right-side-panel', 'ms-run-settings', 'ms-sliding-right-panel'],
  };
  const NAV_HOSTS = 'ms-navbar-v2, ms-navbar-v, ms-navbar, ms-side-navigation';
  // 顶部汉堡按钮的 aria-label 会随界面语言变化：Open navigation menu / 打开导航菜单 / 開啟導覽選單 ...
  const NAV_LABEL_RE = /navigation menu|navigation|导航菜单|導覽|导航/i;
  const SI_CARD  = 'button.system-instructions-card, button[aria-label="System instructions"]';
  const SI_PANEL = 'ms-system-instructions';
  const RIGHT_SCOPE = 'ms-right-side-panel, ms-run-settings';
  // 工具开关：右栏 + 输入框「工具」弹窗里各有一份，标签略有不同
  const TOOLS = {
    lockGrounding:     { labels: ['Grounding with Google Search'], title: 'Grounding with Google Search', name: 'Grounding' },
    lockUrlContext:    { labels: ['Browse the url context', 'URL context'], title: 'URL context', name: 'URL context' },
    lockCodeExecution: { labels: ['Code execution'], title: 'Code execution', name: 'Code execution' },
  };

  /* ================= 设置 ================= */
  const STORE_KEY = 'aish_settings';
  const DEFAULTS = {
    left: 'hide', right: 'hide',
    leftSel: '', rightSel: '',
    lockThinking: true, thinkingLevel: 'High',
    lockGrounding: true, lockUrlContext: true, lockCodeExecution: true,
    lockSystemInstruction: true, siTemplate: 'search',
    launcher: null, panelOpen: false,
  };
  const store = {
    get(d) {
      try {
        let v = null;
        if (typeof GM_getValue === 'function') v = GM_getValue(STORE_KEY);
        else { const r = localStorage.getItem(STORE_KEY); v = r ? JSON.parse(r) : null; }
        return Object.assign({}, d, v || {});
      } catch (e) { return Object.assign({}, d); }
    },
    set(o) { try { if (typeof GM_setValue === 'function') GM_setValue(STORE_KEY, o); else localStorage.setItem(STORE_KEY, JSON.stringify(o)); } catch (e) {} },
  };
  const settings = store.get(DEFAULTS);
  // 兼容旧版本字段
  if (settings.left === 'auto') settings.left = 'hide';
  if (settings.right === 'auto') settings.right = 'hide';
  if ('lockThinkingHigh' in settings) { settings.lockThinking = settings.lockThinkingHigh; delete settings.lockThinkingHigh; }
  const save = () => store.set(settings);

  /* ================= 工具函数 ================= */
  const resolved = { left: null, right: null };
  let leftUserShow = false;
  let navBypass = false;   // 脚本自己点原生按钮时放行

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => String(s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const setStyle = (el, o) => { for (const k in o) el.style.setProperty(k, o[k], 'important'); };
  const CTRL_PROPS = ['display', 'position', 'top', 'bottom', 'left', 'right', 'width', 'height', 'z-index', 'transition', 'transform', 'box-shadow'];
  const clearStyle = (el) => CTRL_PROPS.forEach((p) => el.style.removeProperty(p));
  const NAV_INNER_PROPS = ['display', 'position', 'top', 'bottom', 'left', 'width', 'min-width', 'padding-left', 'padding-right', 'transform', 'z-index', 'box-shadow', 'overflow-y', 'visibility', 'opacity', 'background-color', 'border-radius', 'height', 'pointer-events'];
  const clearInner = (el) => el && NAV_INNER_PROPS.forEach((p) => el.style.removeProperty(p));
  const navInner = (host) => host.querySelector('.nav-content') || host.firstElementChild;
  const iconText = (b) => { const i = b.querySelector('.material-symbols-outlined, .ms-button-icon-symbol, mat-icon'); return i ? norm(i.textContent) : ''; };
  const isProxy = (b) => b.getAttribute('data-aish') === 'proxy';

  // 顶部（侧栏外）的汉堡按钮：aria-label 匹配，或图标文字是 "menu"
  function isNativeNavToggle(b) {
    if (!b || b.tagName !== 'BUTTON' || isProxy(b) || b.closest(NAV_HOSTS)) return false;
    if (!b.closest('ms-header, ms-playground-toolbar, header, ms-toolbar, [class*="toolbar"], [class*="header"]')) return false;
    return NAV_LABEL_RE.test(b.getAttribute('aria-label') || '') || iconText(b) === 'menu';
  }
  // 侧栏内部的「收起导航菜单」按钮（图标 menu_open）
  function isInnerNavToggle(b) {
    if (!b || b.tagName !== 'BUTTON' || !b.closest(NAV_HOSTS)) return false;
    const ic = iconText(b);
    return ic === 'menu_open' || ic === 'menu' || NAV_LABEL_RE.test(b.getAttribute('aria-label') || '');
  }
  const nativeToggle = () => [...document.querySelectorAll('button')].find(isNativeNavToggle) || null;
  const innerToggle = (host) => host && [...host.querySelectorAll('button')].find(isInnerNavToggle) || null;
  const visible = (el) => !!el && el.getClientRects().length > 0;

  /* ================= 识别侧栏 ================= */
  function detectByGeometry(side) {
    const cs = [...document.querySelectorAll('body *')].filter((e) => {
      if (!e.tagName.startsWith('MS-')) return false;
      const r = e.getBoundingClientRect();
      return r.height > innerHeight * 0.5 && r.width > 40 && r.width < 560;
    });
    if (!cs.length) return null;
    cs.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    const el = side === 'left' ? cs[0] : cs[cs.length - 1];
    const r = el.getBoundingClientRect();
    if (side === 'left' && r.left > 220) return null;
    if (side === 'right' && r.right < innerWidth - 220) return null;
    return el.tagName.toLowerCase();
  }
  function resolveSide(side) {
    const ov = side === 'left' ? settings.leftSel : settings.rightSel;
    if (ov && document.querySelector(ov)) return ov;
    for (const sel of CANDIDATES[side]) if (document.querySelector(sel)) return sel;
    return detectByGeometry(side);
  }

  /* ================= 右栏设置锁定 =================
   * 新版页面里，右栏 display:none 时开关 .click() 和 mat-select 下拉照样能用，
   * 所以锁定过程中不再把右栏临时露出来（不再闪一下）。
   */
  let rightLocked = false, lockStart = 0, lockPath = '';
  const lockingActive = () => settings.lockThinking || settings.lockGrounding || settings.lockUrlContext || settings.lockCodeExecution;

  function findToggle(t) {
    // 优先右栏里的那份，避免点到输入框「工具」弹窗里的副本
    const scopes = [...document.querySelectorAll(RIGHT_SCOPE), document];
    for (const scope of scopes) {
      for (const l of t.labels) {
        const b = scope.querySelector(`mat-slide-toggle button[aria-label="${l}"], button[role="switch"][aria-label="${l}"]`);
        if (b) return b;
      }
    }
    const titles = [...document.querySelectorAll('.item-description-title, .tool-title, h3')];
    for (const h of titles) {
      if (norm(h.textContent) === norm(t.title)) {
        const item = h.closest('.settings-item, ms-run-settings-slide-toggle') || (h.parentElement && h.parentElement.parentElement);
        const b = item && item.querySelector('mat-slide-toggle button, button[role="switch"]');
        if (b) return b;
      }
    }
    return null;
  }
  const isOn = (b) => b.getAttribute('aria-checked') === 'true';
  const isDisabled = (b) => b.disabled || b.getAttribute('aria-disabled') === 'true' || b.classList.contains('mdc-switch--disabled');
  function toggleStatus(t) {
    const b = findToggle(t);
    if (!b) return 'absent';
    if (isOn(b)) return 'done';
    if (isDisabled(b)) return 'absent';   // 当前模型不支持
    b.click();
    return 'pending';
  }

  const thinkingSelect = () => document.querySelector('mat-select[aria-label="Thinking Level" i], mat-select[aria-label="Thinking level" i]');
  function thinkingCurrent() {
    const sel = thinkingSelect();
    if (!sel) return null;
    const cur = sel.querySelector('.mat-mdc-select-min-line, .mat-mdc-select-value-text, .mat-mdc-select-value');
    return cur ? norm(cur.textContent) : '';
  }
  // 注意：现在有 Low / Medium / High / Extra High，必须精确匹配，不能用 /high/
  const thinkingOk = () => { const c = thinkingCurrent(); return c === null ? null : c === norm(settings.thinkingLevel); };
  let thinkBusy = false;
  function thinkStatus() {
    const ok = thinkingOk();
    if (ok === null) return 'absent';
    if (ok) return 'done';
    if (!thinkBusy) {
      thinkBusy = true;
      (async () => {
        try {
          const sel = thinkingSelect();
          if (!sel || sel.getAttribute('aria-disabled') === 'true') return;
          sel.click();
          await sleep(300);
          const target = norm(settings.thinkingLevel);
          const opts = [...document.querySelectorAll('.cdk-overlay-pane mat-option, .cdk-overlay-pane .mat-mdc-option')];
          const o = opts.find((x) => norm(x.textContent) === target);
          if (o) o.click();
          else { const bd = document.querySelector('.cdk-overlay-backdrop-showing'); if (bd) bd.click(); }
          await sleep(400);
        } finally { thinkBusy = false; }
      })();
    }
    return 'pending';
  }

  function ensureLock() {
    if (rightLocked || !lockingActive()) return;
    if (!lockStart) lockStart = Date.now();
    const st = Object.keys(TOOLS).map((k) => settings[k] ? toggleStatus(TOOLS[k]) : 'done');
    st.push(settings.lockThinking ? thinkStatus() : 'done');
    const allDone = st.every((s) => s === 'done' || s === 'absent');
    // 'absent' 也算结束，但要等页面至少加载 3 秒，避免右栏还没渲染就判定完成
    if ((allDone && Date.now() - lockStart > 3000) || st.every((s) => s === 'done') || Date.now() - lockStart > 12000) rightLocked = true;
  }

  /* ================= System instructions：选中模板后关闭 ================= */
  let siDone = false, siBusy = false, siNote = '未开始', siStart = 0;
  const siCard = () => [...document.querySelectorAll(SI_CARD)].find((b) => !b.closest('mat-dialog-container')) || null;
  const siPanel = () => document.querySelector(SI_PANEL);
  function siCurrentTemplate() {
    const p = siPanel(); if (!p) return null;
    const sel = p.querySelector('mat-select');
    const v = sel && sel.querySelector('.mat-mdc-select-min-line, .mat-mdc-select-value-text');
    return v ? norm(v.textContent) : '';
  }
  function siCloseButton() {
    const dlg = siPanel() && siPanel().closest('mat-dialog-container') || document.querySelector('mat-dialog-container');
    if (!dlg) return null;
    const byLabel = dlg.querySelector('button[aria-label="关闭面板"], button[aria-label="Close panel"], button[aria-label*="关闭"], button[aria-label*="Close" i]');
    if (byLabel) return byLabel;
    return [...dlg.querySelectorAll('button')].find((b) => iconText(b) === 'close' || norm(b.textContent) === 'close') || null;
  }
  async function siClosePanel() {
    for (let i = 0; i < 4 && siPanel(); i++) {
      const btn = siCloseButton();
      if (btn) btn.click();
      else {
        const opt = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
        (document.querySelector('mat-dialog-container') || document).dispatchEvent(new KeyboardEvent('keydown', opt));
        await sleep(200);
        if (siPanel()) { const bd = document.querySelector('.cdk-overlay-backdrop-showing'); if (bd) bd.click(); }
      }
      await sleep(320);
    }
    return !siPanel();
  }
  async function applySystemInstruction() {
    if (siBusy || siDone || !settings.lockSystemInstruction) return;
    const target = norm(settings.siTemplate);
    if (!target) { siDone = true; siNote = '未设置模板名'; return; }
    if (!siStart) siStart = Date.now();
    const card = siCard();
    if (!card) {
      siNote = '等待 System instructions 按钮出现';
      if (Date.now() - siStart > 15000) { siDone = true; siNote = '❌ 未找到 System instructions 按钮'; }
      return;
    }
    // 部分模型（视频/图片等）显示 "Not supported for this model"
    if (/not supported|不支持/i.test(card.textContent) || card.disabled) { siDone = true; siNote = '⏭ 当前模型不支持系统指令'; return; }
    // 已有对话：卡片副标题已是模板内容时无法直接判断模板名，仍需打开确认
    siBusy = true;
    try {
      if (!siPanel()) { card.click(); await sleep(450); }
      if (!siPanel()) { siNote = '❌ 打不开面板'; siDone = true; return; }

      if (siCurrentTemplate() === target) {
        const ok = await siClosePanel();
        siNote = '✅ 已是「' + settings.siTemplate + '」' + (ok ? '，面板已关闭' : '，⚠️面板未关闭');
        siDone = true; return;
      }
      const sel = siPanel().querySelector('mat-select');
      if (!sel) { await siClosePanel(); siNote = '❌ 找不到模板下拉'; siDone = true; return; }
      sel.click();
      await sleep(400);
      const opts = [...document.querySelectorAll('.cdk-overlay-pane mat-option, .cdk-overlay-pane .mat-mdc-option')];
      let opt = opts.find((o) => norm(o.textContent) === target);
      if (!opt) opt = opts.find((o) => norm(o.textContent).includes(target) && !/create new|新建/.test(norm(o.textContent)));
      if (opt) {
        opt.click();
        await sleep(500);
        siNote = '✅ 已选中「' + settings.siTemplate + '」';
      } else {
        const bd = document.querySelector('.cdk-overlay-backdrop-showing');
        if (bd) bd.click(); else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(250);
        siNote = '❌ 下拉里没有「' + settings.siTemplate + '」：' + opts.map((o) => o.textContent.trim()).join(' / ').slice(0, 80);
      }
      const closed = await siClosePanel();
      if (!closed) siNote += '（⚠️ 面板未能关闭）';
      else if (siNote.startsWith('✅')) siNote += '，面板已关闭';
      siDone = true;
    } catch (e) {
      console.error('[AI Studio 精简] 系统指令设置出错', e);
      siNote = '❌ 出错，见 Console';
      siDone = true;
    } finally {
      siBusy = false;
    }
  }

  /* ================= 左栏 ================= */
  // 隐藏模式下，若页面原生状态是「展开」，顶部汉堡按钮不会渲染。
  // 这里替用户把原生状态切回「折叠」一次（点侧栏里的收起按钮），这样顶部原生按钮就会出现。
  let nativeCollapseTried = 0;
  function ensureNativeCollapsed(host) {
    if (settings.left !== 'hide' || leftUserShow) return;
    const inner = navInner(host);
    if (!inner || !inner.classList.contains('expanded')) return;
    if (Date.now() - nativeCollapseTried < 3000) return;
    const b = innerToggle(host);
    if (!b) return;
    nativeCollapseTried = Date.now();
    navBypass = true;
    try { b.click(); } finally { navBypass = false; }
  }

  // 切到「显示」时调用一次：原生折叠态在新版布局里只有 1px 宽（等于看不见），
  // 所以要替用户点一次原生「打开导航菜单」把它真正展开。之后交还给页面，不再干预。
  async function ensureNativeExpanded() {
    for (let i = 0; i < 10; i++) {
      const host = resolved.left && document.querySelector(resolved.left);
      const inner = host && navInner(host);
      if (!inner) return;
      if (!inner.classList.contains('collapsed')) return;
      const b = nativeToggle() || innerToggle(host);
      if (b) {
        navBypass = true;
        try { b.click(); } finally { navBypass = false; }
        await sleep(400);
        if (!inner.classList.contains('collapsed')) return;
      } else {
        await sleep(200);
      }
    }
  }

  // 抽屉收起后，如果原生仍是折叠态，把我们去掉的 inert 还回去（保持页面原有的无障碍语义）
  function restoreInert(inner) {
    if (!inner || !inner.dataset.aishInert) return;
    delete inner.dataset.aishInert;
    if (inner.classList.contains('collapsed')) inner.setAttribute('inert', '');
  }

  function applyLeft() {
    const sel = resolved.left || (resolved.left = resolveSide('left'));
    if (!sel) return;
    const el = document.querySelector(sel);
    if (!el) return;
    const inner = navInner(el);
    if (settings.left !== 'hide') { clearStyle(el); clearInner(inner); restoreInert(inner); return; }
    ensureNativeCollapsed(el);
    if (!leftUserShow) {
      clearInner(inner);
      restoreInert(inner);
      setStyle(el, { display: 'none' });
    } else {
      // 关键：原生折叠态会给 .nav-content 加 inert 属性，元素照样画出来但完全收不到鼠标/键盘事件
      // （悬停会穿透到后面的聊天区 → 抽屉被判定为「移开」而收起；点击也无效）。抽屉打开期间去掉它。
      if (inner && inner.hasAttribute('inert')) { inner.removeAttribute('inert'); inner.dataset.aishInert = '1'; }
      // 抽屉浮层：外壳恢复，内层 .nav-content 强制摆成固定定位
      clearStyle(el);
      if (inner) setStyle(inner, {
        display: 'flex', position: 'fixed', top: '64px', bottom: '8px', left: '8px',
        width: '240px', 'min-width': '240px', height: 'auto', 'padding-left': '8px', 'padding-right': '8px', 'pointer-events': 'auto',
        transform: 'none', visibility: 'visible', opacity: '1', 'z-index': '1000',
        'overflow-y': 'auto', 'box-shadow': '0 8px 32px rgba(0,0,0,.28)', 'border-radius': '16px',
        'background-color': 'var(--color-v3-surface-container, var(--color-v3-surface, #fff))',
      });
    }
  }
  function applyRight() {
    const sel = resolved.right || (resolved.right = resolveSide('right'));
    if (!sel) return;
    const el = document.querySelector(sel);
    if (!el) return;
    if (settings.right === 'hide') setStyle(el, { display: 'none' });
    else clearStyle(el);
  }

  /* ================= 主循环 ================= */
  function resetPerChat() {
    rightLocked = false; lockStart = 0;
    siDone = false; siStart = 0; siNote = '未开始';
  }
  function tick() {
    const nL = resolveSide('left'), nR = resolveSide('right');
    if (nL) resolved.left = nL;
    if (nR) resolved.right = nR;
    if (location.pathname !== lockPath) {   // 切换对话 → 重新执行
      lockPath = location.pathname;
      resetPerChat();
      if (leftUserShow) leftUserShow = false;
    }
    if (lockingActive()) ensureLock();
    if (settings.lockSystemInstruction && !siDone) applySystemInstruction();
    applyLeft();
    applyRight();
    updateProxy();
    updatePanelUI();
  }

  /* ================= 接管汉堡按钮 =================
   * 隐藏模式下拦截原生按钮点击，不让它到达 Angular：原生「折叠」状态保持不变，
   * 顶部按钮一直在；展开/收起由脚本自己的浮层负责。
   */
  // hoverOpened：抽屉是「悬停」弹出的（鼠标移开会自动收起）；点击按钮则「钉住」，需再点一次/点外部/Esc 才收起
  let hoverOpened = false, hoverOpenT = 0, hoverCloseT = 0;
  const HOVER_OPEN_DELAY = 180, HOVER_CLOSE_DELAY = 400;
  const toggleLeft = (v) => {
    clearTimeout(hoverOpenT); clearTimeout(hoverCloseT); hoverOpened = false;
    leftUserShow = typeof v === 'boolean' ? v : !leftUserShow;
    applyLeft(); updateProxy();
  };
  // 点击汉堡：悬停弹出状态下点击 = 钉住；否则切换
  const clickToggle = () => {
    if (leftUserShow && hoverOpened) { hoverOpened = false; clearTimeout(hoverCloseT); return; }
    toggleLeft();
  };

  /* ===== 悬停弹出抽屉 ===== */
  function hoverZone(t) {
    if (!t || t.nodeType !== 1) return null;
    const b = t.closest('button');
    if (b && (isProxy(b) || isNativeNavToggle(b))) return 'btn';
    const host = resolved.left && document.querySelector(resolved.left);
    if (host && host.contains(t)) return 'drawer';
    if (t.closest('.cdk-overlay-container')) return 'drawer';   // 抽屉里的 tooltip / 菜单
    return null;
  }
  function scheduleHoverClose() {
    if (!leftUserShow || !hoverOpened) return;
    clearTimeout(hoverCloseT);
    hoverCloseT = setTimeout(() => { if (hoverOpened) toggleLeft(false); }, HOVER_CLOSE_DELAY);
  }
  document.addEventListener('pointerover', (e) => {
    if (settings.left !== 'hide' || e.pointerType === 'touch') return;
    const z = hoverZone(e.target);
    if (z) {
      clearTimeout(hoverCloseT);
      if (z === 'btn' && !leftUserShow) {
        clearTimeout(hoverOpenT);
        hoverOpenT = setTimeout(() => {
          if (leftUserShow || settings.left !== 'hide') return;
          leftUserShow = true; hoverOpened = true;
          applyLeft(); updateProxy();
        }, HOVER_OPEN_DELAY);
      }
    } else {
      clearTimeout(hoverOpenT);
      scheduleHoverClose();
    }
  }, true);
  // 鼠标移出浏览器窗口
  document.documentElement.addEventListener('mouseleave', () => { clearTimeout(hoverOpenT); scheduleHoverClose(); });
  document.addEventListener('click', (e) => {
    if (navBypass || settings.left !== 'hide') return;
    const t = e.target;
    if (!t || !t.closest) return;
    const btn = t.closest('button');
    if (btn && !isProxy(btn) && (isNativeNavToggle(btn) || (leftUserShow && isInnerNavToggle(btn)))) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (isInnerNavToggle(btn)) toggleLeft(false); else clickToggle();
      return;
    }
    // 在抽屉里点了链接（新建对话/历史记录等）后自动收起
    if (leftUserShow && t.closest('a[href]') && resolved.left && t.closest(resolved.left)) {
      setTimeout(() => toggleLeft(false), 150);
    }
  }, true);
  // 点抽屉外部 → 收起
  document.addEventListener('pointerdown', (e) => {
    if (!leftUserShow || settings.left !== 'hide') return;
    const p = e.composedPath();
    const host = resolved.left && document.querySelector(resolved.left);
    if (host && p.includes(host)) return;
    if (p.includes(proxyBtn) || p.includes(ui)) return;
    if (p.some((n) => n.nodeType === 1 && ((n.tagName === 'BUTTON' && isNativeNavToggle(n)) || (n.matches && n.matches('.cdk-overlay-container'))))) return;
    toggleLeft(false);
  }, true);
  // Esc 收起抽屉
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && leftUserShow && settings.left === 'hide') toggleLeft(false); }, true);

  /* ================= 备用汉堡按钮 ================= */
  const SVGNS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs) => { const e = document.createElementNS(SVGNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

  const proxyBtn = document.createElement('button');
  proxyBtn.type = 'button';
  proxyBtn.title = '展开/收起侧栏';
  proxyBtn.setAttribute('aria-label', '展开/收起侧栏（脚本）');
  proxyBtn.setAttribute('data-aish', 'proxy');
  {
    const s = svgEl('svg', { viewBox: '0 0 24 24', width: '20', height: '20', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' });
    [7, 12, 17].forEach((y) => s.appendChild(svgEl('line', { x1: '4', y1: String(y), x2: '20', y2: String(y) })));
    proxyBtn.appendChild(s);
  }
  setStyle(proxyBtn, {
    position: 'fixed', top: '12px', left: '16px', width: '40px', height: '40px', 'z-index': '1001',
    display: 'none', 'align-items': 'center', 'justify-content': 'center', 'border-radius': '50%', cursor: 'pointer',
    border: '0', background: 'var(--color-v3-surface, #fff)', color: 'var(--color-v3-on-surface, #1f1f1f)', padding: '0',
    'box-shadow': '0 1px 4px rgba(0,0,0,.18)',
  });
  proxyBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); clickToggle(); });
  document.body.appendChild(proxyBtn);
  let proxyMissSince = 0;
  function updateProxy() {
    const nt = nativeToggle();
    const miss = settings.left === 'hide' && !visible(nt);
    if (!miss) proxyMissSince = 0;
    else if (!proxyMissSince) proxyMissSince = Date.now();
    // 缺失超过 1.5 秒才显示，避免加载/路由切换时闪一下；抽屉展开时也显示（作为关闭按钮）
    const show = miss && Date.now() - proxyMissSince > 1500;
    proxyBtn.style.setProperty('display', show ? 'flex' : 'none', 'important');
  }

  /* ================= 悬浮 UI ================= */
  const ui = document.createElement('div');
  ui.setAttribute('data-aish', 'ui');
  setStyle(ui, { position: 'fixed', 'z-index': '2147483647', width: '0', height: '0' });
  document.body.appendChild(ui);

  const FONT = "'Google Sans',Roboto,system-ui,-apple-system,sans-serif";
  const launcher = document.createElement('div');
  launcher.title = '侧边栏控制';
  {
    const svg = svgEl('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: '#c9d1ff', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', width: '22', height: '22' });
    svg.appendChild(svgEl('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }));
    svg.appendChild(svgEl('line', { x1: '8', y1: '4', x2: '8', y2: '20' }));
    svg.appendChild(svgEl('line', { x1: '16', y1: '4', x2: '16', y2: '20' }));
    launcher.appendChild(svg);
  }
  setStyle(launcher, { position: 'fixed', width: '44px', height: '44px', 'border-radius': '50%', background: '#1f1f2e', border: '1px solid rgba(255,255,255,.12)', display: 'flex', 'align-items': 'center', 'justify-content': 'center', cursor: 'grab', 'box-shadow': '0 6px 20px rgba(0,0,0,.4)', 'user-select': 'none', 'touch-action': 'none', transition: 'background .2s,transform .15s' });
  launcher.addEventListener('mouseenter', () => { launcher.style.setProperty('background', '#2a2a40', 'important'); launcher.style.setProperty('transform', 'scale(1.06)', 'important'); });
  launcher.addEventListener('mouseleave', () => { launcher.style.setProperty('background', '#1f1f2e', 'important'); launcher.style.setProperty('transform', 'scale(1)', 'important'); });
  ui.appendChild(launcher);

  const panel = document.createElement('div');
  setStyle(panel, { position: 'fixed', width: '260px', padding: '14px', background: '#1b1b29', color: '#e6e6f0', border: '1px solid rgba(255,255,255,.12)', 'border-radius': '14px', 'box-shadow': '0 12px 40px rgba(0,0,0,.5)', display: 'none', 'font-family': FONT, 'box-sizing': 'border-box' });
  ui.appendChild(panel);

  const title = document.createElement('div');
  title.textContent = '侧边栏控制';
  setStyle(title, { 'font-size': '13px', 'font-weight': '600', 'letter-spacing': '.3px', margin: '0 0 12px', color: '#c9d1ff' });
  panel.appendChild(title);

  const tagSpans = {};
  function makeRow(side, labelText) {
    const row = document.createElement('div');
    setStyle(row, { 'margin-bottom': '12px' });
    const lab = document.createElement('div');
    setStyle(lab, { 'font-size': '12px', color: '#a9a9c0', 'margin-bottom': '6px', display: 'flex', 'justify-content': 'space-between', gap: '8px' });
    const t1 = document.createElement('span'); t1.textContent = labelText;
    const t2 = document.createElement('span'); t2.textContent = '?'; setStyle(t2, { color: '#5a5a72', 'font-size': '10px', 'font-family': 'monospace', 'white-space': 'nowrap' });
    tagSpans[side] = t2;
    lab.appendChild(t1); lab.appendChild(t2); row.appendChild(lab);
    const seg = document.createElement('div');
    setStyle(seg, { display: 'flex', background: '#11111b', 'border-radius': '9px', padding: '3px', gap: '2px' });
    [['show', '显示'], ['hide', '隐藏']].forEach(([mode, txt]) => {
      const b = document.createElement('button');
      b.textContent = txt; b.dataset.mode = mode; b.dataset.side = side;
      setStyle(b, { flex: '1', border: '0', background: 'transparent', color: '#b8b8cc', 'font-size': '12px', padding: '7px 0', 'border-radius': '7px', cursor: 'pointer', 'font-family': FONT, transition: 'background .15s,color .15s' });
      b.addEventListener('click', () => {
        settings[side] = mode;
        if (side === 'left') leftUserShow = false;
        save(); tick();
        if (side === 'left' && mode === 'show') ensureNativeExpanded();
      });
      seg.appendChild(b);
    });
    row.appendChild(seg);
    panel.appendChild(row);
  }
  makeRow('left', '左侧栏（导航/历史）');
  makeRow('right', '右侧栏（Run settings）');

  const lockBox = document.createElement('div');
  setStyle(lockBox, { 'margin-top': '4px', padding: '10px', background: '#11111b', 'border-radius': '9px' });
  const lockTitle = document.createElement('div');
  lockTitle.textContent = '每次对话自动锁定：';
  setStyle(lockTitle, { 'font-size': '11px', color: '#a9a9c0', 'margin-bottom': '8px' });
  lockBox.appendChild(lockTitle);
  function makeCheck(key, label) {
    const wrap = document.createElement('label');
    setStyle(wrap, { display: 'flex', 'align-items': 'center', gap: '8px', 'font-size': '12px', color: '#d6d6e6', cursor: 'pointer', 'margin-bottom': '6px' });
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!settings[key]; cb.dataset.key = key;
    setStyle(cb, { width: '15px', height: '15px', 'accent-color': '#4452d6', cursor: 'pointer', margin: '0' });
    cb.addEventListener('change', () => {
      settings[key] = cb.checked;
      rightLocked = false; lockStart = 0;
      if (key === 'lockSystemInstruction') { siDone = false; siStart = 0; siNote = '未开始'; }
      save(); tick();
    });
    const sp = document.createElement('span'); sp.textContent = label;
    wrap.appendChild(cb); wrap.appendChild(sp); lockBox.appendChild(wrap);
    return sp;
  }
  const thinkLabel = makeCheck('lockThinking', '');
  makeCheck('lockGrounding', 'Grounding with Google Search');
  makeCheck('lockUrlContext', 'URL context');
  makeCheck('lockCodeExecution', 'Code execution');
  const siLabel = makeCheck('lockSystemInstruction', '');

  const siStatus = document.createElement('div');
  setStyle(siStatus, { 'font-size': '10.5px', color: '#6f6f88', 'margin-top': '2px', 'line-height': '1.5', 'word-break': 'break-all' });
  lockBox.appendChild(siStatus);
  panel.appendChild(lockBox);

  const hint = document.createElement('div');
  hint.textContent = '左栏隐藏后，鼠标悬停左上角菜单按钮即弹出抽屉（移开自动收起），点击可钉住（再点/Esc/点外部收起）。Thinking 档位和模板名可在油猴菜单里修改。悬浮球可拖动。';
  setStyle(hint, { 'font-size': '10.5px', color: '#6f6f88', 'margin-top': '12px', 'line-height': '1.5' });
  panel.appendChild(hint);

  function updatePanelUI() {
    if (panel.style.display === 'none') return;
    panel.querySelectorAll('button[data-side]').forEach((b) => {
      const active = b.dataset.mode === settings[b.dataset.side];
      b.style.setProperty('background', active ? '#4452d6' : 'transparent', 'important');
      b.style.setProperty('color', active ? '#fff' : '#b8b8cc', 'important');
      b.style.setProperty('font-weight', active ? '600' : '400', 'important');
    });
    panel.querySelectorAll('input[data-key]').forEach((cb) => { cb.checked = !!settings[cb.dataset.key]; });
    tagSpans.left.textContent  = resolved.left  || '未找到';
    tagSpans.right.textContent = resolved.right || '未找到';
    thinkLabel.textContent = 'Thinking level = ' + settings.thinkingLevel;
    siLabel.textContent = '系统指令 = ' + settings.siTemplate;
    siStatus.textContent = settings.lockSystemInstruction ? ('　' + siNote) : '';
  }

  /* ================= 定位 + 拖动 ================= */
  function placeLauncher() {
    const p = settings.launcher || { left: innerWidth - 64, top: innerHeight - 96 };
    p.left = Math.max(8, Math.min(p.left, innerWidth - 52));
    p.top  = Math.max(8, Math.min(p.top,  innerHeight - 52));
    settings.launcher = p;
    launcher.style.left = p.left + 'px'; launcher.style.top = p.top + 'px';
    placePanel();
  }
  function placePanel() {
    const pw = 260, gap = 10;
    const ph = panel.offsetHeight || 420;
    let l = settings.launcher.left - pw + 44, t = settings.launcher.top - ph - gap;
    if (l < 8) l = settings.launcher.left;
    if (t < 8) t = settings.launcher.top + 44 + gap;
    panel.style.left = Math.min(l, innerWidth - pw - 8) + 'px';
    panel.style.top = Math.max(8, Math.min(t, innerHeight - ph - 8)) + 'px';
  }
  let dragging = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0;
  launcher.addEventListener('pointerdown', (e) => { dragging = true; moved = false; sx = e.clientX; sy = e.clientY; ox = settings.launcher.left; oy = settings.launcher.top; launcher.setPointerCapture(e.pointerId); });
  launcher.addEventListener('pointermove', (e) => { if (!dragging) return; const dx = e.clientX - sx, dy = e.clientY - sy; if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true; if (!moved) return; settings.launcher = { left: ox + dx, top: oy + dy }; placeLauncher(); });
  launcher.addEventListener('pointerup', (e) => { if (!dragging) return; dragging = false; try { launcher.releasePointerCapture(e.pointerId); } catch (_) {} if (moved) { save(); return; } togglePanel(); });
  function setPanel(open) {
    panel.style.setProperty('display', open ? 'block' : 'none', 'important');
    settings.panelOpen = open;
    if (open) { updatePanelUI(); placePanel(); }
    save();
  }
  const togglePanel = () => setPanel(panel.style.display === 'none');
  document.addEventListener('pointerdown', (e) => {
    if (panel.style.display === 'none') return;
    const p = e.composedPath();
    if (!p.includes(panel) && !p.includes(launcher)) setPanel(false);
  });
  window.addEventListener('resize', placeLauncher);

  /* ================= 油猴菜单 ================= */
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('设置 Thinking level 档位', () => {
      const v = prompt('要锁定的 Thinking level（与下拉选项一致，如 Low / Medium / High / Extra High）:', settings.thinkingLevel);
      if (v !== null && v.trim()) { settings.thinkingLevel = v.trim(); rightLocked = false; lockStart = 0; save(); tick(); }
    });
    GM_registerMenuCommand('设置系统指令模板名称', () => {
      const v = prompt('要自动选中的系统指令模板名称（需与下拉里的名字一致）:', settings.siTemplate);
      if (v !== null) { settings.siTemplate = v.trim(); siDone = false; siStart = 0; siNote = '未开始'; save(); tick(); }
    });
    GM_registerMenuCommand('立即重新应用右栏设置', () => { resetPerChat(); tick(); });
    GM_registerMenuCommand('诊断', () => {
      const st = (t) => { const b = findToggle(t); return b ? (isOn(b) ? '已开' : (isDisabled(b) ? '不可用' : '关')) : '未找到'; };
      const host = resolved.left && document.querySelector(resolved.left);
      const inner = host && navInner(host);
      const nt = nativeToggle();
      alert([
        `左 = ${resolved.left || '未找到'}`,
        `右 = ${resolved.right || '未找到'}`,
        `顶部原生菜单按钮: ${nt ? '找到（' + (nt.getAttribute('aria-label') || iconText(nt)) + '）' : '未找到（使用备用按钮）'}`,
        `左栏原生状态: ${inner ? (inner.classList.contains('collapsed') ? '折叠' : inner.classList.contains('expanded') ? '展开' : '未知') : '未知'}`,
        `脚本抽屉: ${leftUserShow ? '已展开' : '已收起'}`,
        `Thinking: ${thinkingCurrent() === null ? '未找到' : thinkingCurrent()}（目标 ${settings.thinkingLevel}）`,
        `Grounding: ${st(TOOLS.lockGrounding)}`,
        `URL context: ${st(TOOLS.lockUrlContext)}`,
        `Code execution: ${st(TOOLS.lockCodeExecution)}`,
        `System instructions 按钮: ${siCard() ? '找到' : '未找到'}`,
        `SI 面板: ${siPanel() ? '打开' : '关闭'}`,
        `SI 目标模板: ${settings.siTemplate}`,
        `SI 状态: ${siNote}`,
        `右栏锁定: ${rightLocked ? '已完成' : '处理中/未启用'}`,
      ].join('\n'));
    });
    GM_registerMenuCommand('设置左侧栏选择器（覆盖）', () => { const v = prompt('左侧栏 CSS 选择器（留空=自动）:', settings.leftSel || resolved.left || ''); if (v !== null) { settings.leftSel = v.trim(); resolved.left = null; save(); tick(); } });
    GM_registerMenuCommand('设置右侧栏选择器（覆盖）', () => { const v = prompt('右侧栏 CSS 选择器（留空=自动）:', settings.rightSel || resolved.right || ''); if (v !== null) { settings.rightSel = v.trim(); resolved.right = null; save(); tick(); } });
    GM_registerMenuCommand('重置悬浮球位置', () => { settings.launcher = null; placeLauncher(); save(); });
    GM_registerMenuCommand('恢复默认设置', () => { Object.assign(settings, DEFAULTS, { launcher: null }); resolved.left = resolved.right = null; leftUserShow = false; resetPerChat(); placeLauncher(); tick(); save(); });
  }

  /* ================= 启动 ================= */
  placeLauncher();
  lockPath = location.pathname;
  tick();
  if (settings.panelOpen) setPanel(true);
  let reTimer = null;
  new MutationObserver((muts) => {
    // 忽略脚本自身 UI 的变动，避免自激
    if (muts.every((m) => ui.contains(m.target) || m.target === proxyBtn)) return;
    clearTimeout(reTimer); reTimer = setTimeout(tick, 120);
  }).observe(document.body, { childList: true, subtree: true });
  setInterval(tick, 700);
})();
