/* HTML Workbench — 初版核心逻辑
 *
 * 设计要点：
 * 1. 用户 HTML 装在 iframe（srcdoc 或 contentDocument 写入）里隔离 CSS/JS 干扰
 * 2. 主页面通过 postMessage？不需要——iframe 同源（about:blank），直接拿 contentDocument
 * 3. 选中元素后浮层放在 iframe 里的覆盖层 div 上
 * 4. 历史栈保存整段 innerHTML 快照，简单但够用
 */

(() => {
  // ------------ State ------------
  const state = {
    iframe: null,
    doc: null,           // iframe 内 document
    body: null,          // iframe 内 body
    selected: null,      // 当前选中的元素
    overlay: null,       // 选中高亮浮层
    history: [],
    histIndex: -1,
    fileName: null,
    mode: 'edit',        // 'edit' | 'preview'
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // ------------ Sample HTML ------------
  const SAMPLE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>示例 PRD</title>
<style>
  body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 760px; margin: 32px auto; padding: 0 24px; color: #1f2329; position: relative; min-height: 600px; }
  h1 { font-size: 24px; border-bottom: 2px solid #2563eb; padding-bottom: 8px; }
  h2 { font-size: 18px; margin-top: 28px; color: #2563eb; }
  table { width: 100%; border-collapse: collapse; margin: 12px 0; }
  th, td { border: 1px solid #e6e8eb; padding: 8px 12px; text-align: left; font-size: 13px; }
  th { background: #f7f8fa; font-weight: 600; }
  ul { padding-left: 20px; }
  li { margin: 4px 0; }
  .tag { display: inline-block; padding: 2px 8px; background: #e8efff; color: #2563eb; border-radius: 4px; font-size: 12px; }
  .floating-note { position: absolute; top: 80px; right: -20px; width: 160px; padding: 12px; background: #fffbeb; border: 1px solid #f59e0b; border-radius: 8px; font-size: 12px; color: #92400e; box-shadow: 0 2px 8px rgba(0,0,0,.1); cursor: grab; }
  .floating-note::before { content: "📌"; margin-right: 4px; }
</style>
</head>
<body>
  <h1>需求文档：开发者选项面板</h1>
  <p>试着点击任何元素，然后在右侧面板修改样式。双击文字直接编辑。</p>

  <div class="floating-note">试试拖拽我！<br>我是绝对定位元素，可以自由移动。</div>

  <h2>1. 背景</h2>
  <p>性能分析平台需要一个开发者选项面板，让高级用户能开启实验性功能、查看调试信息、配置数据采集参数。</p>

  <h2>2. 功能模块</h2>
  <table>
    <tr><th>模块</th><th>说明</th><th>优先级</th></tr>
    <tr><td>实验功能开关</td><td>开关列表，每项一行</td><td><span class="tag">P0</span></td></tr>
    <tr><td>调试日志</td><td>实时日志流，可过滤</td><td><span class="tag">P0</span></td></tr>
    <tr><td>采集参数配置</td><td>采样率、上报频率等</td><td><span class="tag">P1</span></td></tr>
  </table>

  <h2>3. 边界情况</h2>
  <ul>
    <li>无权限用户访问该页面：跳转 403</li>
    <li>实验功能开关切换失败：toast 提示原因</li>
    <li>调试日志超过 10000 条：自动清理最早记录</li>
  </ul>
</body>
</html>`;

  // ------------ Iframe & Document Setup ------------
  function loadHtml(html, fileName = null) {
    const iframe = $('#stage');
    iframe.hidden = false;
    $('#empty-state').hidden = true;
    $('#inspector').hidden = state.mode !== 'edit';

    // 用 srcdoc 加载，等 load 后拿到 contentDocument
    iframe.srcdoc = html;
    iframe.onload = () => {
      state.iframe = iframe;
      state.doc = iframe.contentDocument;
      state.body = state.doc.body;
      state.fileName = fileName;
      state.selected = null;
      state.history = [];
      state.histIndex = -1;

      injectIframeStyles();
      injectIframeBehaviors();
      applyMode();      // 按当前模式应用行为
      pushHistory();   // 初始快照
      updateStatus();
      clearInspector();
    };
  }

  function injectIframeStyles() {
    const style = state.doc.createElement('style');
    style.id = '__wb_internal_style';
    style.textContent = `
      [data-wb-hover] { outline: 1px dashed #2563eb !important; outline-offset: 2px; }
      [data-wb-selected] { outline: 2px solid #2563eb !important; outline-offset: 2px; }
      [data-wb-editing] { outline: 2px solid #f59e0b !important; outline-offset: 2px; }
      [data-wb-dragging] { outline: 2px dashed #10b981 !important; outline-offset: 2px; opacity: 0.85; }
    `;
    state.doc.head.appendChild(style);
  }

  // 编辑模式专用样式：让所有元素稳定可点选、关闭 scroll-snap 误触发
  // 注意：不要暂停 animation —— 否则会把使用 opacity:0 + animation 的元素冻结在起始态，
  // 而且切回预览模式后动画时钟已乱，会出现"只有背景"的现象（perfagent.html 这种 PPT 类）
  function ensureEditModeStyle() {
    if (!state.doc) return;
    let s = state.doc.getElementById('__wb_edit_mode_style');
    if (!s) {
      s = state.doc.createElement('style');
      s.id = '__wb_edit_mode_style';
      state.doc.head.appendChild(s);
    }
    s.textContent = `
      html { scroll-snap-type: none !important; scroll-behavior: auto !important; }
      *, *::before, *::after { pointer-events: auto !important; }
      a { cursor: pointer; }
      /* 强制让常见的 fade/scroll-reveal 类立即可见，
         避免 IntersectionObserver 在 iframe 内未触发导致内容停留在 opacity:0 */
      .fade-in, .fade-up, .reveal, .animate-on-scroll,
      [class*="fade-in"], [class*="fade-up"] {
        opacity: 1 !important;
        transform: none !important;
        visibility: visible !important;
      }
    `;
    // JS 兜底：直接给常见的 reveal 类加 .visible / .in-view 这类业界惯用 hook
    revealAllAnimatedElements();
  }

  // 主动给业界常见的 scroll-reveal 类加上 visible/in-view 等 hook，
  // 让依赖 IntersectionObserver 的脚本可以\"以为已经触发过了\"
  function revealAllAnimatedElements() {
    if (!state.doc) return;
    const HOOK_CLASSES = ['visible', 'in-view', 'is-visible', 'animated', 'show'];
    const SELECTOR = '.fade-in, .fade-up, .reveal, .animate-on-scroll, [class*="fade-in"], [class*="fade-up"]';
    state.doc.querySelectorAll(SELECTOR).forEach(el => {
      HOOK_CLASSES.forEach(c => el.classList.add(c));
    });
  }

  function removeEditModeStyle() {
    if (!state.doc) return;
    const s = state.doc.getElementById('__wb_edit_mode_style');
    if (s) s.remove();
  }

  // 编辑事件由捕获阶段统一接管，单独存引用方便切模式时摘掉
  const handlers = {
    click: null,
    dblclick: null,
    mouseover: null,
    mouseout: null,
    keydown: null,
    mousedown: null,
    mousemove: null,
    mouseup: null,
  };

  // ------------ Drag-to-Move (absolute/fixed only) ------------
  const drag = {
    active: false,
    el: null,
    startX: 0, startY: 0,
    origLeft: 0, origTop: 0,
    moved: false,        // 超过阈值才算真正拖拽
    threshold: 4,        // px
    suppressClick: false, // 拖拽结束后抑制紧随的 click
  };

  function isDraggable(el) {
    if (!el || el === state.body || el === state.doc.documentElement) return false;
    const cs = state.doc.defaultView.getComputedStyle(el);
    const pos = cs.position;
    return pos === 'absolute' || pos === 'fixed';
  }

  function startDrag(e) {
    const t = e.target;
    if (!t || t.hasAttribute('data-wb-editing')) return;
    if (!isDraggable(t)) return;

    drag.active = true;
    drag.el = t;
    drag.moved = false;
    drag.startX = e.clientX;
    drag.startY = e.clientY;

    const cs = state.doc.defaultView.getComputedStyle(t);
    drag.origLeft = parseFloat(cs.left) || 0;
    drag.origTop = parseFloat(cs.top) || 0;

    // 阻止选中文本等默认行为
    e.preventDefault();
  }

  function onDragMove(e) {
    if (!drag.active) return;

    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (!drag.moved) {
      if (Math.abs(dx) < drag.threshold && Math.abs(dy) < drag.threshold) return;
      drag.moved = true;
      // 进入拖拽态：视觉反馈
      drag.el.setAttribute('data-wb-dragging', '');
      drag.el.style.cursor = 'grabbing';
    }

    drag.el.style.left = (drag.origLeft + dx) + 'px';
    drag.el.style.top = (drag.origTop + dy) + 'px';
  }

  function endDrag(e) {
    if (!drag.active) return;

    const el = drag.el;
    drag.active = false;
    drag.el = null;

    if (drag.moved) {
      // 恢复视觉
      el.removeAttribute('data-wb-dragging');
      el.style.cursor = '';
      // 选中并记录历史
      selectElement(el);
      syncInspector();
      pushHistory();
      // 抑制紧随的 click
      drag.suppressClick = true;
      drag.moved = false;
    }
  }

  function injectIframeBehaviors() {
    const doc = state.doc;

    handlers.mousedown = (e) => {
      const t = e.target;
      if (!t || t === state.body || t === doc.documentElement) return;
      if (t.hasAttribute && t.hasAttribute('data-wb-editing')) return;
      // 尝试启动拖拽（仅绝对/固定定位元素）
      if (isDraggable(t)) {
        startDrag(e);
      }
    };

    handlers.mousemove = (e) => {
      if (drag.active) {
        e.preventDefault();
        onDragMove(e);
      }
    };

    handlers.mouseup = (e) => {
      if (drag.active) {
        endDrag(e);
        return; // 拖拽完毕，不再触发 click 选中
      }
    };

    handlers.click = (e) => {
      // 拖拽刚结束，抑制本次 click
      if (drag.suppressClick) {
        drag.suppressClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const t = e.target;
      if (!t || t === state.body || t === doc.documentElement) return;
      if (t.hasAttribute && t.hasAttribute('data-wb-editing')) return;
      e.preventDefault();
      e.stopPropagation();
      selectElement(t);
    };
    handlers.dblclick = (e) => {
      const t = e.target;
      if (!t || t === state.body) return;
      e.preventDefault();
      e.stopPropagation();
      enterTextEdit(t);
    };
    handlers.mouseover = (e) => {
      const t = e.target;
      if (!t || t === state.body || t === state.selected) return;
      clearHover();
      if (t.setAttribute) {
        t.setAttribute('data-wb-hover', '');
        // 对可拖拽元素，加 grab 光标提示
        if (isDraggable(t) && !drag.active) {
          t.style.cursor = 'grab';
        }
      }
    };
    handlers.mouseout = (e) => {
      const t = e.target;
      if (t && t.style && isDraggable(t) && !drag.active) {
        t.style.cursor = '';
      }
      clearHover();
    };
    handlers.keydown = handleHotkey;
  }

  function attachEditHandlers() {
    if (!state.doc) return;
    const doc = state.doc;
    doc.addEventListener('mousedown', handlers.mousedown, true);
    doc.addEventListener('mousemove', handlers.mousemove, true);
    doc.addEventListener('mouseup', handlers.mouseup, true);
    doc.addEventListener('click', handlers.click, true);
    doc.addEventListener('dblclick', handlers.dblclick, true);
    doc.addEventListener('mouseover', handlers.mouseover);
    doc.addEventListener('mouseout', handlers.mouseout);
    doc.addEventListener('keydown', handlers.keydown);
  }

  function detachEditHandlers() {
    if (!state.doc) return;
    const doc = state.doc;
    doc.removeEventListener('mousedown', handlers.mousedown, true);
    doc.removeEventListener('mousemove', handlers.mousemove, true);
    doc.removeEventListener('mouseup', handlers.mouseup, true);
    doc.removeEventListener('click', handlers.click, true);
    doc.removeEventListener('dblclick', handlers.dblclick, true);
    doc.removeEventListener('mouseover', handlers.mouseover);
    doc.removeEventListener('mouseout', handlers.mouseout);
    doc.removeEventListener('keydown', handlers.keydown);
    // 确保拖拽状态清理
    if (drag.active) {
      drag.active = false;
      drag.el = null;
      drag.moved = false;
    }
  }

  // ------------ Mode Switch ------------
  function setMode(mode) {
    if (mode !== 'edit' && mode !== 'preview') return;
    if (state.mode === mode) return;
    state.mode = mode;

    // 顶栏按钮态
    $$('.mode-btn').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
    // 状态栏
    $('#status-mode').textContent = mode === 'edit' ? '编辑模式' : '预览模式';
    document.body.classList.toggle('preview-mode', mode === 'preview');

    applyMode();
  }

  // 把 state.mode 应用到 iframe（不重载、保留滚动位置）
  function applyMode() {
    if (!state.doc) return;

    if (state.mode === 'edit') {
      $('#inspector').hidden = false;
      ensureEditModeStyle();
      attachEditHandlers();
      $('#status-hint').textContent = '单击选中 · 双击编辑文字 · 拖拽移动定位元素 · Delete 删除 · Ctrl+Z 撤销';
    } else {
      $('#inspector').hidden = true;
      // 离开选中态，避免预览模式残留蓝框
      if (state.selected) {
        state.selected.removeAttribute('data-wb-selected');
        state.selected = null;
      }
      clearHover();
      removeEditModeStyle();
      detachEditHandlers();
      $('#status-hint').textContent = '预览模式：HTML 原生交互，可滚动查看效果';
    }
  }

  function clearHover() {
    if (!state.doc) return;
    state.doc.querySelectorAll('[data-wb-hover]').forEach(n => n.removeAttribute('data-wb-hover'));
  }

  // ------------ Selection ------------
  function selectElement(el) {
    if (state.selected) state.selected.removeAttribute('data-wb-selected');
    state.selected = el;
    el.setAttribute('data-wb-selected', '');
    syncInspector();
    updateStatus();
  }

  function clearSelection() {
    if (state.selected) state.selected.removeAttribute('data-wb-selected');
    state.selected = null;
    clearInspector();
    updateStatus();
  }

  // ------------ Text Edit ------------
  function enterTextEdit(el) {
    if (!el || el.hasAttribute('data-wb-editing')) return;
    selectElement(el);
    el.setAttribute('data-wb-editing', '');
    el.setAttribute('contenteditable', 'true');
    el.focus();

    // 选中全部文本，方便整段替换
    const range = state.doc.createRange();
    range.selectNodeContents(el);
    const sel = state.doc.defaultView.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    const finish = () => {
      el.removeAttribute('contenteditable');
      el.removeAttribute('data-wb-editing');
      el.removeEventListener('blur', finish);
      pushHistory();
    };
    el.addEventListener('blur', finish);
  }

  // ------------ Inspector ------------
  function clearInspector() {
    $('#ins-tag').textContent = '—';
    $('#ins-path').textContent = '未选中';
    $$('.inspector input, .inspector select').forEach(i => {
      if (i.type === 'color') i.value = '#000000';
      else i.value = '';
    });
    $$('.seg button.on').forEach(b => b.classList.remove('on'));
  }

  function syncInspector() {
    const el = state.selected;
    if (!el) return clearInspector();

    $('#ins-tag').textContent = '<' + el.tagName.toLowerCase() + '>';
    $('#ins-path').textContent = elPath(el);

    const cs = state.doc.defaultView.getComputedStyle(el);

    // CSS 输入：data-css 字段
    $$('.inspector [data-css]').forEach(input => {
      const prop = input.dataset.css;
      let val = el.style[camelize(prop)] || cs[camelize(prop)] || '';

      if (input.type === 'color') {
        input.value = rgbToHex(val) || '#000000';
      } else if (input.type === 'number') {
        const num = parseFloat(val);
        input.value = isNaN(num) ? '' : num;
      } else if (input.tagName === 'SELECT') {
        input.value = val || '';
      } else if (input.classList.contains('hex')) {
        input.value = rgbToHex(val) || '';
      } else {
        input.value = val || '';
      }
    });

    // segmented control
    $$('.seg').forEach(seg => {
      const prop = seg.dataset.css;
      const val = el.style[camelize(prop)] || cs[camelize(prop)];
      seg.querySelectorAll('button').forEach(b => {
        b.classList.toggle('on', b.dataset.val === val);
      });
    });
  }

  function elPath(el) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== state.body) {
      let p = cur.tagName.toLowerCase();
      if (cur.id) p += '#' + cur.id;
      else if (cur.className && typeof cur.className === 'string') {
        const cls = cur.className.split(/\s+/).filter(c => c && !c.startsWith('data-wb'));
        if (cls[0]) p += '.' + cls[0];
      }
      parts.unshift(p);
      cur = cur.parentElement;
    }
    return parts.join(' › ');
  }

  // ------------ Style writing ------------
  function setCss(prop, val) {
    if (!state.selected) return;
    if (val === '' || val == null) {
      state.selected.style.removeProperty(prop);
    } else {
      state.selected.style.setProperty(prop, val);
    }
    pushHistory();
  }

  // 为 inspector 字段绑定事件
  function bindInspector() {
    $$('.inspector [data-css]').forEach(input => {
      const prop = input.dataset.css;
      const unit = input.dataset.unit || '';
      const onInput = () => {
        if (!state.selected) return;
        let v = input.value;
        if (input.type === 'number') {
          if (v === '') return setCss(prop, '');
          v = v + unit;
        } else if (input.type === 'color') {
          // 同步对应 hex
          const sib = input.parentElement.querySelector('.hex[data-css="' + prop + '"]');
          if (sib) sib.value = v;
        } else if (input.classList.contains('hex')) {
          // 同步 color picker
          const pick = input.parentElement.querySelector('input[type="color"][data-css="' + prop + '"]');
          if (pick && /^#[0-9a-f]{3,8}$/i.test(v)) pick.value = v;
        }
        setCss(prop, v);
      };
      input.addEventListener('input', onInput);
      input.addEventListener('change', onInput);
    });

    $$('.seg').forEach(seg => {
      const prop = seg.dataset.css;
      seg.querySelectorAll('button').forEach(b => {
        b.addEventListener('click', () => {
          seg.querySelectorAll('button').forEach(x => x.classList.remove('on'));
          b.classList.add('on');
          setCss(prop, b.dataset.val);
        });
      });
    });

    // 操作按钮
    $('#op-duplicate').addEventListener('click', () => {
      if (!state.selected) return;
      const clone = state.selected.cloneNode(true);
      clone.removeAttribute('data-wb-selected');
      state.selected.after(clone);
      selectElement(clone);
      pushHistory();
    });
    $('#op-up').addEventListener('click', () => moveSelected(-1));
    $('#op-down').addEventListener('click', () => moveSelected(1));
    $('#op-delete').addEventListener('click', deleteSelected);
    $('#op-clear-style').addEventListener('click', () => {
      if (!state.selected) return;
      state.selected.removeAttribute('style');
      syncInspector();
      pushHistory();
    });
  }

  function moveSelected(dir) {
    const el = state.selected;
    if (!el || !el.parentElement) return;
    if (dir < 0 && el.previousElementSibling) {
      el.parentElement.insertBefore(el, el.previousElementSibling);
    } else if (dir > 0 && el.nextElementSibling) {
      el.parentElement.insertBefore(el.nextElementSibling, el);
    }
    pushHistory();
  }

  function deleteSelected() {
    if (!state.selected) return;
    const el = state.selected;
    state.selected = null;
    el.remove();
    clearInspector();
    pushHistory();
    updateStatus();
  }

  // ------------ History ------------
  function pushHistory() {
    if (!state.body) return;
    const snap = state.body.innerHTML;
    // 去掉历史中尾部的 redo 部分
    state.history = state.history.slice(0, state.histIndex + 1);
    // 避免重复快照
    if (state.history[state.histIndex] === snap) return;
    state.history.push(snap);
    state.histIndex++;
    // 限制历史长度
    if (state.history.length > 100) {
      state.history.shift();
      state.histIndex--;
    }
    updateUndoRedoBtn();
  }

  function undo() {
    if (state.histIndex <= 0) return;
    state.histIndex--;
    restoreSnapshot(state.history[state.histIndex]);
  }

  function redo() {
    if (state.histIndex >= state.history.length - 1) return;
    state.histIndex++;
    restoreSnapshot(state.history[state.histIndex]);
  }

  function restoreSnapshot(html) {
    state.body.innerHTML = html;
    state.selected = null;
    clearInspector();
    updateStatus();
    updateUndoRedoBtn();
  }

  function updateUndoRedoBtn() {
    $('#btn-undo').disabled = state.histIndex <= 0;
    $('#btn-redo').disabled = state.histIndex >= state.history.length - 1;
  }

  // ------------ Hotkeys ------------
  function handleHotkey(e) {
    const target = e.target;
    const inEditing = target && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
    const ctrl = e.ctrlKey || e.metaKey;

    if (ctrl && (e.key === 'z' || e.key === 'Z')) {
      if (inEditing) return;
      e.preventDefault();
      undo();
    } else if (ctrl && (e.key === 'y' || e.key === 'Y')) {
      if (inEditing) return;
      e.preventDefault();
      redo();
    } else if (ctrl && (e.key === 'e' || e.key === 'E')) {
      e.preventDefault();
      setMode(state.mode === 'edit' ? 'preview' : 'edit');
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (inEditing) return;
      if (state.selected) {
        e.preventDefault();
        deleteSelected();
      }
    } else if (e.key === 'Escape') {
      clearSelection();
    }
  }

  // ------------ Export PDF ------------
  function exportPdf() {
    if (!state.doc) return;

    // 1. 生成干净的 HTML（复用 exportHtml 的清理逻辑）
    const cloneDoc = state.doc.cloneNode(true);
    const internalStyle = cloneDoc.querySelector('#__wb_internal_style');
    if (internalStyle) internalStyle.remove();
    const editModeStyle = cloneDoc.querySelector('#__wb_edit_mode_style');
    if (editModeStyle) editModeStyle.remove();
    cloneDoc.querySelectorAll('[data-wb-selected],[data-wb-hover],[data-wb-editing]').forEach(n => {
      n.removeAttribute('data-wb-selected');
      n.removeAttribute('data-wb-hover');
      n.removeAttribute('data-wb-editing');
      n.removeAttribute('contenteditable');
    });

    // 2. 注入打印优化样式
    const printStyle = cloneDoc.createElement('style');
    printStyle.id = '__wb_print_style';
    printStyle.textContent = `
      @media print {
        body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        section { page-break-inside: avoid; page-break-after: auto; }
        html { scroll-snap-type: none !important; overflow: visible !important; height: auto !important; }
        body { overflow: visible !important; height: auto !important; }
        section { height: auto !important; min-height: auto !important; overflow: visible !important; }
      }
      @media screen {
        /* 确保所有动画类可见 */
        .fade-in, .fade-up, .reveal, .animate-on-scroll,
        [class*="fade-in"], [class*="fade-up"] {
          opacity: 1 !important;
          transform: none !important;
          visibility: visible !important;
        }
      }
    `;
    cloneDoc.head.appendChild(printStyle);

    const cleanHtml = '<!doctype html>\n' + cloneDoc.documentElement.outerHTML;

    // 3. 创建临时无沙箱 iframe 来打印（避免 sandbox 限制 print）
    const printFrame = document.createElement('iframe');
    printFrame.style.cssText = 'position:fixed;left:-9999px;top:0;width:1024px;height:768px;border:0;';
    document.body.appendChild(printFrame);

    printFrame.onload = () => {
      setTimeout(() => {
        try {
          printFrame.contentWindow.focus();
          printFrame.contentWindow.print();
        } catch (e) {
          // 兜底：用新窗口打印
          const win = window.open('', '_blank');
          if (win) {
            win.document.write(cleanHtml);
            win.document.close();
            win.focus();
            win.print();
            setTimeout(() => win.close(), 1000);
          } else {
            alert('浏览器阻止了弹窗，请允许弹窗后重试');
          }
        }
        // 清理临时 iframe
        setTimeout(() => printFrame.remove(), 1000);
      }, 300);
    };

    printFrame.srcdoc = cleanHtml;
  }

  // ------------ Export HTML ------------
  function exportHtml() {
    if (!state.doc) return;
    // 拷贝整个 document 并清理内部痕迹
    const cloneDoc = state.doc.cloneNode(true);
    // 删除内部样式
    const internalStyle = cloneDoc.querySelector('#__wb_internal_style');
    if (internalStyle) internalStyle.remove();
    const editModeStyle = cloneDoc.querySelector('#__wb_edit_mode_style');
    if (editModeStyle) editModeStyle.remove();
    // 清理 wb-* 属性
    cloneDoc.querySelectorAll('[data-wb-selected],[data-wb-hover],[data-wb-editing]').forEach(n => {
      n.removeAttribute('data-wb-selected');
      n.removeAttribute('data-wb-hover');
      n.removeAttribute('data-wb-editing');
      n.removeAttribute('contenteditable');
    });
    // 序列化
    let out = '<!doctype html>\n' + cloneDoc.documentElement.outerHTML;

    const blob = new Blob([out], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = (state.fileName || 'edited') + '.html';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function updateStatus() {
    let txt = state.fileName ? state.fileName : '未保存';
    if (state.selected) {
      txt += ' · ' + elPath(state.selected);
    }
    $('#status-path').textContent = txt;
  }

  // ------------ Helpers ------------
  function camelize(prop) {
    return prop.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  }

  function rgbToHex(rgb) {
    if (!rgb) return null;
    if (rgb.startsWith('#')) return rgb;
    const m = rgb.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (!m) return null;
    const toHex = (n) => Number(n).toString(16).padStart(2, '0');
    return '#' + toHex(m[1]) + toHex(m[2]) + toHex(m[3]);
  }

  // ------------ File I/O ------------
  function loadFromFile(f) {
    if (!f) return;
    if (!/\.html?$/i.test(f.name) && f.type && !/html/i.test(f.type)) {
      alert('请选择 .html 或 .htm 文件');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      loadHtml(reader.result, f.name.replace(/\.html?$/i, ''));
      closeImportModal();
    };
    reader.onerror = () => alert('文件读取失败');
    reader.readAsText(f, 'utf-8');
  }

  function openImportModal(tab) {
    $('#paste-modal').hidden = false;
    switchTab(tab || 'file');
  }
  function closeImportModal() {
    $('#paste-modal').hidden = true;
    $('#paste-area').value = '';
    const dz = $('#dropzone');
    if (dz) dz.classList.remove('dragover');
  }
  function switchTab(name) {
    $$('.import-tabs .tab').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
    $$('.tab-pane').forEach(p => p.hidden = p.dataset.pane !== name);
    // 粘贴 tab 才显示「载入」按钮，文件 tab 选了文件就直接载入
    $('#paste-ok').hidden = name !== 'paste';
    if (name === 'paste') setTimeout(() => $('#paste-area').focus(), 0);
  }

  function bindTopbar() {
    // 隐藏的 file input —— 真实选文件入口
    $('#file-input').addEventListener('change', (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      loadFromFile(f);
    });

    // 顶栏与空态的「导入 HTML」都打开同一个弹窗
    $('#btn-import').addEventListener('click', () => openImportModal('file'));
    $('#btn-import-2').addEventListener('click', () => openImportModal('file'));

    // 弹窗内 tab 切换
    $$('.import-tabs .tab').forEach(b => {
      b.addEventListener('click', () => switchTab(b.dataset.tab));
    });

    // 弹窗内「选择本地文件」按钮 → 触发隐藏 input
    $('#dz-pick').addEventListener('click', () => $('#file-input').click());

    // 拖拽
    const dz = $('#dropzone');
    ['dragenter', 'dragover'].forEach(ev => {
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dz.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach(ev => {
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (ev === 'dragleave' && dz.contains(e.relatedTarget)) return;
        dz.classList.remove('dragover');
      });
    });
    dz.addEventListener('drop', (e) => {
      const f = e.dataTransfer.files[0];
      loadFromFile(f);
    });

    // 整个弹窗内也接住粘贴 —— 粘贴文本时自动切到粘贴 tab
    $('#paste-modal').addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      // 先看有没有文件
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f && /\.html?$/i.test(f.name || '')) {
            e.preventDefault();
            loadFromFile(f);
            return;
          }
        }
      }
      // 没有文件、当前在 file tab 且粘的是 HTML 文本 → 切到 paste tab 并填入
      const text = e.clipboardData.getData('text');
      if (text && /<\/?[a-z][\s\S]*>/i.test(text) && document.activeElement !== $('#paste-area')) {
        e.preventDefault();
        switchTab('paste');
        $('#paste-area').value = text;
      }
    });

    $('#paste-cancel').addEventListener('click', closeImportModal);
    $('#paste-ok').addEventListener('click', () => {
      const v = $('#paste-area').value.trim();
      if (!v) return;
      const html = /<html[\s>]/i.test(v) ? v : `<!doctype html><html><head><meta charset="utf-8"></head><body>${v}</body></html>`;
      loadHtml(html, 'pasted');
      closeImportModal();
    });

    // ESC 关闭弹窗
    $('#paste-modal').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeImportModal();
    });

    const loadSample = () => loadHtml(SAMPLE_HTML, 'sample');
    $('#btn-sample').addEventListener('click', loadSample);
    $('#btn-sample-2').addEventListener('click', loadSample);

    $('#btn-undo').addEventListener('click', undo);
    $('#btn-redo').addEventListener('click', redo);
    $('#btn-export').addEventListener('click', exportHtml);
    $('#btn-export-pdf').addEventListener('click', exportPdf);

    // 模式切换
    $$('.mode-btn').forEach(b => {
      b.addEventListener('click', () => setMode(b.dataset.mode));
    });
  }

  // 主页面也接管热键（焦点不在 iframe 内时）
  document.addEventListener('keydown', handleHotkey);

  // 全局拖拽：把 .html 拖入页面任意位置都能导入
  ['dragenter', 'dragover'].forEach(ev => {
    window.addEventListener(ev, (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
      }
    });
  });
  window.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    // 如果 drop 落在导入弹窗的 dropzone 内，让它自己处理
    if (e.target && e.target.closest && e.target.closest('#dropzone')) return;
    e.preventDefault();
    loadFromFile(f);
  });

  // ------------ Boot ------------
  bindTopbar();
  bindInspector();
  updateUndoRedoBtn();

})();
