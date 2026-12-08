/* 本地 AI 助手 —— 前端逻辑 */

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

let history = [];          // 当前会话的消息
let busy = false;
let currentSessionId = null;
let sessions = [];
let allDocs = [];          // [{name, chunks}]

/* ---------------- 工具 ---------------- */

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
  ));
}

/** 轻量 Markdown 渲染（先转义再替换，避免 XSS） */
function md(src) {
  const BT = String.fromCharCode(96);
  const FENCE = BT + BT + BT;
  let s = esc(src);

  const fenceRe = new RegExp(FENCE + '([\\s\\S]*?)' + FENCE, 'g');
  s = s.replace(fenceRe, (_, c) => '<pre><code>' + c.trim() + '</code></pre>');

  const inlineRe = new RegExp(BT + '([^' + BT + '\\n]+)' + BT, 'g');
  s = s.replace(inlineRe, '<code>$1</code>');

  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  // 标题：# ~ ###### 全部支持，长的放前面，避免 #### 被 ### 吃掉
  s = s.replace(/^######\s+(.+)$/gm, '<h6>$1</h6>');
  s = s.replace(/^#####\s+(.+)$/gm, '<h5>$1</h5>');
  s = s.replace(/^####\s+(.+)$/gm, '<h4>$1</h4>');
  s = s.replace(/^###\s+(.+)$/gm, '<h3>$1</h3>');
  s = s.replace(/^##\s+(.+)$/gm, '<h2>$1</h2>');
  s = s.replace(/^#\s+(.+)$/gm, '<h1>$1</h1>');

  // 分隔线 --- / ***
  s = s.replace(/^\s*([-*_])\1{2,}\s*$/gm, '<hr>');

  // 引用 >
  s = s.replace(/^&gt;\s?(.*)$/gm, '<blockquote>$1</blockquote>');

  // 表格：把连续以 | 开头的行整体处理
  s = s.replace(/^(?:\|.*\|\s*\n?)+/gm, (block) => {
    const rows = block.trim().split('\n').map((l) => l.trim()).filter(Boolean);
    if (!rows.length) return block;

    const parsed = rows.map((l) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    // 第二行是分隔行（---|---）则视为表头
    let head = null, body = parsed;
    if (parsed.length >= 2 && parsed[1].every((c) => /^:?-{2,}:?$/.test(c))) {
      head = parsed[0];
      body = parsed.slice(2);
    }
    let html = '<table>';
    if (head) html += '<thead><tr>' + head.map((c) => '<th>' + c + '</th>').join('') + '</tr></thead>';
    html += '<tbody>' + body.map((r) =>
      '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody>';
    html += '</table>';
    return html;
  });

  const lines = s.split('\n');
  const out = [];
  let inList = null;
  let olStart = 1;
  const closeList = () => {
    if (inList) { out.push('</' + inList + '>'); inList = null; }
  };

  for (const ln of lines) {
    const ul = ln.match(/^\s*[-*+]\s+(.*)$/);
    const ol = ln.match(/^\s*(\d+)[.)]\s+(.*)$/);
    const isIndented = /^\s{1,}/.test(ln);

    if (ul) {
      if (inList !== 'ul') { closeList(); out.push('<ul>'); inList = 'ul'; }
      out.push('<li>' + ul[1] + '</li>');
    } else if (ol) {
      const num = parseInt(ol[1], 10);
      if (inList !== 'ol') {
        closeList();
        olStart = num;
        out.push(num === 1 ? '<ol>' : '<ol start="' + num + '">');
        inList = 'ol';
      }
      out.push('<li>' + ol[2] + '</li>');
    } else if (/^\s*<(pre|h\d|hr|table|blockquote|ul|ol|\/ul|\/ol)/.test(ln)) {
      closeList(); out.push(ln);
    } else if (!ln.trim()) {
      closeList();
    } else if (inList && isIndented) {
      // 缩进的普通行：当作上一列表项的续行，不打断列表
      const last = out.length - 1;
      if (last >= 0 && out[last].endsWith('</li>')) {
        out[last] = out[last].slice(0, -5) + '<br>' + ln.trim() + '</li>';
      } else {
        out.push(ln);
      }
    } else {
      closeList(); out.push('<p>' + ln + '</p>');
    }
  }
  closeList();
  return out.join('');
}

function setStatus(t, ok = true) {
  $('#status').innerHTML =
    (ok ? '<span class="dot"></span>' : '<span class="dot" style="background:#ef4444"></span>') + esc(t);
}

function fmtTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return hh + ':' + mm;
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hh + ':' + mm;
}

/* ---------------- 检索来源切换 ---------------- */

/** 当前检索来源：'laws'（法律库）或 'docs'（我的文档） */
function getSearchMode() {
  const el = document.querySelector('input[name="srchmode"]:checked');
  return el ? el.value : 'laws';
}

/** 切换模式时更新副选项的显隐 */
function applySearchMode() {
  const mode = getSearchMode();
  const docsOpts = $('#docs-mode-opts');
  const lawsHint = $('#mode-hint-laws');
  if (docsOpts) docsOpts.style.display = mode === 'docs' ? '' : 'none';
  if (lawsHint) lawsHint.style.display = mode === 'laws' ? '' : 'none';
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('input[name="srchmode"]').forEach((el) => {
    el.addEventListener('change', applySearchMode);
  });
  applySearchMode();

  const closeBtn = $('#law-panel-close');
  if (closeBtn) closeBtn.addEventListener('click', () => showLawPanel(false));

  // 阅读器宽度拖拽
  const panel = $('#law-panel');
  const resizer = $('#law-resizer');
  if (panel && resizer) {
    let dragging = false;
    resizer.addEventListener('mousedown', (e) => {
      dragging = true;
      resizer.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const w = Math.max(460, Math.min(window.innerWidth - 200, window.innerWidth - e.clientX));
      panel.style.width = w + 'px';
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    });
  }

  if (window.LawUI) window.LawUI.init();
});

/* ---------------- 标签切换 ---------------- */

$$('.tabbar div').forEach((el) => {
  el.addEventListener('click', () => {
    $$('.tabbar div').forEach((x) => x.classList.remove('on'));
    el.classList.add('on');
    const tab = el.dataset.tab;
    $$('.pane').forEach((x) => x.classList.remove('on'));
    $('#pane-' + tab).classList.add('on');

    // 切到法律库时懒加载数据。
    // 注意：这里**不自动打开阅读器面板** —— 面板只在用户真正选了某部法规时才出现，
    // 否则一进「法律库」标签就会被一个空白欢迎页挡住整个右侧。
    if (tab === 'laws' && window.LawUI) {
      window.LawUI.loadOverview().catch(() => {});
    } else if (tab !== 'laws') {
      showLawPanel(false);
    }
  });
});

/** 显示/隐藏法律阅读器面板 */
function showLawPanel(show) {
  const panel = $('#law-panel');
  if (!panel) return;
  panel.style.display = show ? 'flex' : 'none';
  // 阅读器是覆盖层，不挤压主区域；只在它打开时给主区域加个右边距，
  // 让用户仍能看到聊天内容的一部分而不是被完全遮住。
  const main = $('#main');
  if (main) {
    if (show) {
      const w = panel.getBoundingClientRect().width || Math.min(window.innerWidth * 0.58, 980);
      // 只有窗口足够宽（> 1500px）才让出空间；
      // 否则直接覆盖在聊天区上，避免聊天区被压成一条缝。
      main.style.marginRight = window.innerWidth > 1500 ? w + 'px' : '';
    } else {
      main.style.marginRight = '';
    }
  }
}

/* ---------------- 模型 ---------------- */

async function loadModels() {
  try {
    const resp = await fetch('/api/models');
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const j = await resp.json();
    const sel = $('#model');
    const prev = sel.value;
    // 后端在 Ollama 不可达时会返回 { models: [], error }，这里统一做防御
    const models = Array.isArray(j.models) ? j.models : [];
    sel.innerHTML = '';
    if (!models.length) {
      sel.innerHTML = '<option>没有可用模型</option>';
      // 给出可操作的提示，而不是抛异常
      if (j.error) {
        setStatus('未检测到模型：请先启动 Ollama 并下载模型（' + j.error + '）', false);
      }
      return;
    }
    for (const m of models) {
      const o = document.createElement('option');
      o.value = m.name;
      o.textContent = m.name + '  (' + ((Number(m.size) || 0) / 1e9).toFixed(1) + ' GB)';
      sel.appendChild(o);
    }
    if (prev) sel.value = prev;
    else {
      const pref = models.find((m) => (m.name || '').includes('qwen3.5'));
      if (pref) sel.value = pref.name;
    }
  } catch (e) {
    setStatus('读取模型失败：' + (e && e.message ? e.message : e), false);
  }
}

/* ---------------- 文档 ---------------- */

async function loadDocs() {
  try {
    const j = await (await fetch('/api/docs')).json();
    allDocs = j.docs || [];
    renderDocs();
    if (allDocs.length) $('#scope-docs').checked = true;
  } catch {}
}

/** 渲染文档勾选列表：支持搜索过滤 + 分组折叠 */
function renderDocs() {
  const checked = new Set(getDocFilter());
  const d = $('#docs');
  const kw = ($('#docSearch').value || '').trim().toLowerCase();

  const filtered = kw
    ? allDocs.filter((x) => x.name.toLowerCase().includes(kw))
    : allDocs;

  if (!allDocs.length) {
    d.innerHTML = '<div class="empty">暂无文档</div>';
    return;
  }

  let html = '<div class="bar">' +
    '<a onclick="selectVisible(true)">全选当前</a>' +
    '<a onclick="selectVisible(false)">全不选</a>' +
    (kw ? '<span style="color:#a5adba">筛选 ' + filtered.length + '/' + allDocs.length + '</span>' : '') +
    '</div>';

  if (!filtered.length) {
    d.innerHTML = html + '<div class="empty">没有匹配的文档</div>';
    return;
  }

  // 按分组归类
  const groups = new Map();
  for (const doc of filtered) {
    const g = doc.group || '未分组';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(doc);
  }

  for (const [gname, docs] of groups) {
    const selCount = docs.filter((x) => checked.has(x.name)).length;
    const collapsed = collapsedGroups.has(gname);

    html += '<div class="grp" data-grp="' + esc(gname) + '">' +
            '<span class="arrow">' + (collapsed ? '▸' : '▾') + '</span>' +
            '<span class="gn">' + esc(gname) + '</span>' +
            '<span class="gc">' + selCount + '/' + docs.length + '</span>' +
            '<span class="gall" onclick="event.stopPropagation();selectGroup(\'' +
              esc(gname).replace(/'/g, "\\'") + '\', true)">全选</span>' +
            '</div>';

    if (!collapsed) {
      for (const doc of docs) {
        const on = checked.has(doc.name);
        const badge = doc.stale
          ? '<span class="badge stale" title="原文件已修改，建议重新导入">已变更</span>'
          : (doc.missing
              ? '<span class="badge miss" title="原文件已移动或删除，索引仍可用">无源文件</span>'
              : '');
        html += '<div class="f" data-name="' + esc(doc.name) + '">' +
          '<input type="checkbox" data-doc="' + esc(doc.name) + '"' + (on ? ' checked' : '') + '>' +
          '<span class="nm" onclick="toggleDoc(this)" title="' + esc(doc.srcPath || '') + '">' +
            esc(doc.name) + badge + '</span>' +
          '<span class="cnt">' + doc.chunks + '</span>' +
          '<span class="ops">' +
            '<a data-op="rename" title="重命名">✎</a>' +
            '<a data-op="group" title="改分组">▤</a>' +
            '<a data-op="delete" title="删除" class="del">✕</a>' +
          '</span>' +
          '</div>';
      }
    }
  }
  d.innerHTML = html;

  d.querySelectorAll('input[data-doc]').forEach((cb) => {
    cb.addEventListener('change', () => { persistDocFilter(); renderDocs(); });
  });
  d.querySelectorAll('.grp').forEach((el) => {
    el.addEventListener('click', () => {
      const g = el.dataset.grp;
      if (collapsedGroups.has(g)) collapsedGroups.delete(g);
      else collapsedGroups.add(g);
      renderDocs();
    });
  });
  d.querySelectorAll('.ops a').forEach((el) => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const row = el.closest('.f');
      const name = row.dataset.name;
      const op = el.dataset.op;
      const doc = allDocs.find((x) => x.name === name);

      if (op === 'delete') {
        if (!confirm('删除《' + name + '》的索引？\n\n不会删除磁盘上的原文件。')) return;
        try {
          const r = await fetch('/api/docs/manage', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'delete', name }),
          });
          const j = await r.json();
          if (j.error) throw new Error(j.error);
          setStatus('已删除：' + name);
          pendingSelection = null;
          await loadDocs();
        } catch (err) { setStatus('删除失败：' + err.message, false); }
        return;
      }

      if (op === 'rename') {
        const nn = prompt('新的文件名：', name);
        if (nn === null) return;
        if (!nn.trim()) { setStatus('文件名不能为空', false); return; }
        try {
          const r = await fetch('/api/docs/manage', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'rename', name, newName: nn.trim() }),
          });
          const j = await r.json();
          if (j.error) throw new Error(j.error);
          setStatus('已重命名为：' + j.name);
          // 同步选中状态
          const cur = new Set(getDocFilter());
          if (cur.has(name)) { cur.delete(name); cur.add(j.name); pendingSelection = [...cur]; }
          await loadDocs();
        } catch (err) { setStatus('重命名失败：' + err.message, false); }
        return;
      }

      if (op === 'group') {
        const g = prompt('新的分组名（留空 = 未分组）：', doc.group || '');
        if (g === null) return;
        try {
          const r = await fetch('/api/docs/manage', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'group', name, group: g.trim() }),
          });
          const j = await r.json();
          if (j.error) throw new Error(j.error);
          setStatus('已移到分组：' + (j.group || '未分组'));
          await loadDocs();
        } catch (err) { setStatus('修改失败：' + err.message, false); }
        return;
      }
    });
  });
}

const collapsedGroups = new Set();

function selectVisible(on) {
  $$('#docs input[data-doc]').forEach((cb) => { cb.checked = on; });
  persistDocFilter();
  renderDocs();
}

function selectGroup(gname, on) {
  allDocs.filter((x) => (x.group || '未分组') === gname).forEach((x) => {
    const cb = document.querySelector('#docs input[data-doc="' + CSS.escape(x.name) + '"]');
    if (cb) cb.checked = on;
  });
  // 折叠状态下没有 checkbox，直接改选中集合
  if (on) {
    const cur = new Set(getDocFilter());
    allDocs.filter((x) => (x.group || '未分组') === gname).forEach((x) => cur.add(x.name));
    pendingSelection = [...cur];
  } else {
    const cur = new Set(getDocFilter());
    allDocs.filter((x) => (x.group || '未分组') === gname).forEach((x) => cur.delete(x.name));
    pendingSelection = [...cur];
  }
  persistDocFilter();
  renderDocs();
}

let pendingSelection = null;

function toggleDoc(el) {
  const cb = el.parentElement.querySelector('input');
  cb.checked = !cb.checked;
  persistDocFilter();
}

/** 当前勾选的文档名数组；空数组表示全部 */
function getDocFilter() {
  const boxes = $$('#docs input[data-doc]');
  if (!boxes.length && pendingSelection) return pendingSelection.slice();
  const arr = [];
  boxes.forEach((cb) => { if (cb.checked) arr.push(cb.dataset.doc); });
  // 合并折叠分组里已选但未渲染的项
  if (pendingSelection) {
    const set = new Set(arr);
    for (const n of pendingSelection) {
      const inDom = allDocs.find((x) => x.name === n);
      const rendered = document.querySelector('#docs input[data-doc="' + CSS.escape(n) + '"]');
      if (!rendered && inDom && collapsedGroups.has(inDom.group || '未分组')) set.add(n);
    }
    return [...set];
  }
  return arr;
}

async function persistDocFilter() {
  if (!currentSessionId) return;
  const f = getDocFilter();
  await fetch('/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: currentSessionId, docFilter: f }),
  });
}

/* ---------------- 会话 ---------------- */

async function loadSessions() {
  try {
    const j = await (await fetch('/api/sessions')).json();
    sessions = j.sessions || [];
    renderSessions();
  } catch {}
}

function renderSessions() {
  const box = $('#sess');
  if (!sessions.length) {
    box.innerHTML = '<div style="color:#9ca3af;padding:12px 10px;font-size:12px">还没有会话</div>';
    return;
  }
  box.innerHTML = sessions.map((s) =>
    '<div class="item' + (s.id === currentSessionId ? ' active' : '') + '" data-id="' + s.id + '">' +
      '<span class="t">' + esc(s.title || '新会话') + '</span>' +
      '<span style="color:#9ca3af;font-size:11px;flex-shrink:0">' + fmtTime(s.updatedAt) + '</span>' +
      '<span class="x" data-del="' + s.id + '">×</span>' +
    '</div>'
  ).join('');

  box.querySelectorAll('.item').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.dataset.del) return;
      openSession(el.dataset.id);
    });
  });

  box.querySelectorAll('.x').forEach((el) => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = el.dataset.del;
      if (!confirm('删除这个会话？')) return;
      await fetch('/api/sessions/' + id, { method: 'DELETE' });
      if (id === currentSessionId) { currentSessionId = null; history = []; renderMessages(); }
      await loadSessions();
    });
  });
}

async function openSession(id) {
  if (busy) return;
  try {
    const s = await (await fetch('/api/sessions/' + id)).json();
    if (s.error) throw new Error(s.error);
    currentSessionId = s.id;
    history = s.messages || [];
    renderMessages();
    await loadDocs();
    // 恢复该会话的文档选择
    const f = s.docFilter;
    if (Array.isArray(f) && f.length) {
      $$('#docs input[data-doc]').forEach((cb) => { cb.checked = f.includes(cb.dataset.doc); });
    }
    $('#chatTitle').textContent = s.title || '';
    renderSessions();
    setStatus('已载入：' + (s.title || '会话'));
  } catch (e) {
    setStatus('载入失败：' + e.message, false);
  }
}

function newChat() {
  if (busy) return;
  currentSessionId = null;
  history = [];
  renderMessages();
  $('#chatTitle').textContent = '';
  renderSessions();
  setStatus('新会话');
  $('#q').focus();
}

function renderMessages() {
  const box = $('#msgs');
  box.innerHTML = '';
  if (!history.length) {
    box.innerHTML =
      '<div class="welcome">' +
        '<div class="big">有什么可以帮你？</div>' +
        '<div class="sub">左侧可切换历史会话<br>' +
        '在「文档」标签勾选要检索的文档</div>' +
      '</div>';
    return;
  }
  for (const m of history) {
    const d = document.createElement('div');
    d.className = 'msg ' + (m.role === 'user' ? 'user' : 'bot');
    if (m.role === 'user') {
      d.textContent = m.content;
    } else {
      d.innerHTML = md(sanitize(m.content));
      // 历史消息也要还原来源按钮和统计信息
      renderSources(d, m.sources, m.routeInfo);
      renderStats(d, m.stats);
    }
    box.appendChild(d);
  }
  box.scrollTop = box.scrollHeight;
}

/**
 * 渲染来源区（参考文档 + 跳转按钮）。
 * 抽成独立函数，实时回答和历史回放共用。
 */
function renderSources(bubble, sources, routeInfo) {
  if (!sources || !sources.length) return;

  const s = document.createElement('div');
  s.className = 'src';
  const names = [...new Set(sources.map((x) => x.source))];

  let line = '参考：' + names.join('、');
  const scores = sources.map((x) => x.score).filter((v) => typeof v === 'number');
  if (scores.length) line += '　（相似度 ' + scores.join(' / ') + '）';
  if (routeInfo && routeInfo.docs && routeInfo.docs.length) {
    line = '🎯 已自动定位到《' + routeInfo.docs.join('》《') + '》\n' + line;
  }

  s.style.whiteSpace = 'pre-wrap';
  s.appendChild(document.createTextNode(line));

  // 按来源名聚合，保留每部的第一个锚点（用于跳转）
  const byName = new Map();
  for (const x of sources) {
    if (!byName.has(x.source)) byName.set(x.source, x);
  }

  const btns = document.createElement('div');
  btns.className = 'openbtns';

  for (const n of names) {
    const info = byName.get(n) || {};
    const isLaw = !!info.lawBbbs;

    const b = document.createElement('button');
    b.className = 'openbtn';
    b.textContent = isLaw
      ? '📖 阅读 ' + n + (info.lawNo ? ' ' + info.lawNo : '')
      : '📂 打开 ' + n;
    b.title = isLaw ? '在法律库阅读器中打开' : '用系统默认程序打开原文件';

    b.addEventListener('click', async () => {
      if (isLaw) {
        if (!window.LawUI) return;
        const tab = document.querySelector('[data-tab="laws"]');
        if (tab) tab.click();
        showLawPanel(true);
        await window.LawUI.openLaw(info.lawBbbs, info.lawAnchor || null);
        return;
      }

      b.disabled = true;
      const old = b.textContent;
      b.textContent = '打开中…';
      try {
        const r = await fetch('/api/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: n }),
        });
        const j = await r.json();
        if (j.error) throw new Error(j.error);
        b.textContent = '✓ 已打开';
        setTimeout(() => { b.textContent = old; b.disabled = false; }, 2500);
      } catch (e) {
        b.textContent = '✗ ' + e.message.slice(0, 24);
        b.title = e.message;
        setTimeout(() => { b.textContent = old; b.disabled = false; }, 3500);
      }
    });
    btns.appendChild(b);
  }
  s.appendChild(btns);
  bubble.appendChild(s);
}

/** 渲染统计信息（token 数、速度、耗时） */
function renderStats(bubble, stats) {
  if (!stats || !stats.total) return;
  const m = document.createElement('div');
  m.className = 'meta';
  let txt = stats.total + ' tokens';
  if (stats.tps) txt += ' · ' + stats.tps + ' tok/s';
  if (stats.elapsed) txt += ' · ' + stats.elapsed.toFixed(1) + 's';
  m.textContent = txt;
  bubble.appendChild(m);
}

/** 是否停在底部（距底部 60px 内算跟随） */
function nearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 60;
}

/** 仅当用户本来就在底部时才自动滚动，避免打断向上翻阅 */
function autoScroll(el, wasBottom) {
  if (wasBottom) el.scrollTop = el.scrollHeight;
}

/** 清理模型输出里的占位符和内部标记 */
function sanitize(text) {
  return String(text)
    // 去掉占位说明
    .replace(/[|｜]\s*(无具体条号|（无此条号）|\(无此条号\)|（若有）|\(若有\)|无条号|无章节)\s*/g, '')
    .replace(/(无具体条号|（无此条号）|\(无此条号\)|（若有）|\(若有\))/g, '')
    // 去掉内部片段标记（含残留的 ]）
    .replace(/\[片段\s*\d+[｜|]/g, '')
    .replace(/\[片段\s*\d+\]/g, '')
    .replace(/^\s*[-*]\s*([^\n\]]*\.(pdf|epub|docx?|pptx|txt|md))\]\s*$/gim, '- $1')
    // 清理多余的分隔符
    .replace(/[|｜]\s*[|｜]/g, '｜')
    .replace(/[|｜]\s*$/gm, '')
    .replace(/^\s*[-*]\s*[|｜]/gm, '-');
}

/** 生成「思考中」动画元素 */
function thinkingHTML() {
  return '<span class="thinking"><i></i><i></i><i></i></span>';
}

/* ---------------- 自动跟随开关 ---------------- */
// 用户一旦手动向上滚动，就停止跟随；滚回底部或点「回到底部」按钮恢复
let followTail = true;

function initScrollWatcher() {
  const box = $('#msgs');
  let userScrolling = false;

  // 用户主动滚动（滚轮/拖动/键盘）时立即接管
  const markUser = () => { userScrolling = true; };

  ['wheel', 'mousedown', 'touchstart', 'keydown'].forEach((ev) => {
    box.addEventListener(ev, markUser, { passive: true });
  });

  box.addEventListener('scroll', () => {
    const atBottom = nearBottom(box);
    if (atBottom) {
      followTail = true;
    } else if (userScrolling) {
      // 用户自己往上翻了，立刻停止跟随
      followTail = false;
    }
    const btn = $('#scrollBtn');
    if (btn) btn.style.display = atBottom ? 'none' : 'flex';
  });

  // 松手后重置标记
  ['wheel', 'mouseup', 'touchend', 'keyup'].forEach((ev) => {
    box.addEventListener(ev, () => { setTimeout(() => { userScrolling = false; }, 150); }, { passive: true });
  });
}

function scrollToBottom() {
  const box = $('#msgs');
  box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
  followTail = true;
  const btn = $('#scrollBtn');
  if (btn) btn.style.display = 'none';
}

/** 保存当前会话到服务端 */
async function persistSession() {
  const f = getDocFilter();
  const r = await fetch('/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: currentSessionId,
      messages: history,
      docFilter: f,
    }),
  });
  const j = await r.json();
  if (j.id) currentSessionId = j.id;
  if (j.title) $('#chatTitle').textContent = j.title;
  await loadSessions();
}

/* ---------------- 上传 ---------------- */

async function uploadFiles(files) {
  if (!files.length) return;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const tag = files.length > 1 ? ' (' + (i + 1) + '/' + files.length + ')' : '';

    if (f.size > 60 * 1024 * 1024) {
      addBubble('⚠️ 《' + f.name + '》超过 60MB，请先拆分。');
      continue;
    }

    setStatus('解析 ' + f.name + tag + ' ...');
    try {
      const r = await fetch('/api/upload?name=' + encodeURIComponent(f.name), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: f,
      });
      const j = await r.json();
      if (j.error) throw new Error(j.error);

      let info = f.name + ' → ' + j.chunks + ' 块';
      if (j.meta && j.meta.pages) info += '，' + j.meta.pages + ' 页';
      setStatus(info);
      $('#scope-docs').checked = true;
    } catch (err) {
      setStatus('失败：' + err.message, false);
      addBubble('⚠️ 《' + f.name + '》处理失败：' + err.message);
    }
  }
  await loadDocs();
}

function addBubble(text) {
  const d = document.createElement('div');
  d.className = 'msg bot';
  d.innerHTML = md(text);
  $('#msgs').appendChild(d);
  $('#msgs').scrollTop = $('#msgs').scrollHeight;
}

/* ---------------- 文件夹批量导入 ---------------- */

let scanned = null;

function toggleImport() {
  const box = $('#importBox');
  box.style.display = box.style.display === 'none' ? 'block' : 'none';
  if (box.style.display === 'block') $('#importPath').focus();
}

async function scanFolder() {
  const dir = $('#importPath').value.trim();
  if (!dir) { setStatus('请填写文件夹路径', false); return; }

  $('#scanBtn').disabled = true;
  $('#scanResult').textContent = '扫描中…';
  try {
    const r = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir }),
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error);

    scanned = j.files;
    if (!scanned.length) {
      $('#scanResult').textContent = '该文件夹下没有支持的文件';
      $('#importBtn').style.display = 'none';
      return;
    }

    const existing = new Set(allDocs.map((d) => d.name));
    const dup = scanned.filter((f) => existing.has(f.name)).length;

    $('#scanResult').innerHTML =
      '找到 <b>' + scanned.length + '</b> 个文件' +
      (dup ? '（其中 ' + dup + ' 个已存在，将覆盖）' : '');
    $('#importBtn').style.display = 'block';
    $('#importBtn').textContent = '导入全部 (' + scanned.length + ')';
  } catch (e) {
    $('#scanResult').textContent = '扫描失败：' + e.message;
    $('#importBtn').style.display = 'none';
  } finally {
    $('#scanBtn').disabled = false;
  }
}

async function doImport() {
  if (!scanned || !scanned.length) return;
  $('#importBtn').disabled = true;

  const total = scanned.length;
  let ok = 0, fail = 0;
  const bar = $('#scanResult');

  try {
    const res = await fetch('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: scanned }),
    });

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let ev = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop();

      for (const part of parts) {
        const em = part.match(/^event: (\w+)$/m);
        const dm = part.match(/^data: (.*)$/m);
        if (!em || !dm) continue;
        ev = em[1];
        let d;
        try { d = JSON.parse(dm[1]); } catch { continue; }

        if (ev === 'start') {
          bar.innerHTML = '导入中 ' + (d.i + 1) + '/' + d.total + '：' + esc(d.name);
        } else if (ev === 'done1') {
          const mark = d.ok ? '✓' : '✗';
          bar.innerHTML = '[' + mark + '] ' + (d.i + 1) + '/' + d.total + ' ' + esc(d.name) +
            (d.ok ? '（' + d.chunks + ' 块）' : '：' + esc(d.error));
        } else if (ev === 'finish') {
          ok = d.ok; fail = d.fail;
        }
      }
    }

    bar.innerHTML = '完成：成功 <b>' + ok + '</b> 个' +
      (fail ? '，失败 <b style="color:#dc2626">' + fail + '</b> 个' : '');
    setStatus('导入完成 ' + ok + '/' + total);
    $('#importBtn').style.display = 'none';
    scanned = null;
    await loadDocs();
  } catch (e) {
    bar.textContent = '导入失败：' + e.message;
  } finally {
    $('#importBtn').disabled = false;
  }
}

/* 文档搜索 */
$('#docSearch').addEventListener('input', () => renderDocs());
$('#importPath').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') scanFolder();
});

$('#fileInput').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  uploadFiles(files);
});

async function clearDocs() {
  if (!confirm('确定清空所有文档索引？')) return;
  await fetch('/api/docs', { method: 'DELETE' });
  loadDocs();
  setStatus('文档已清空');
}

/* 拖拽上传 */
let dragDepth = 0;
document.addEventListener('dragenter', (e) => {
  e.preventDefault(); dragDepth++;
  $('#dropzone').classList.add('show');
});
document.addEventListener('dragleave', (e) => {
  e.preventDefault();
  if (--dragDepth <= 0) { dragDepth = 0; $('#dropzone').classList.remove('show'); }
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dropzone').classList.remove('show');
  uploadFiles(Array.from(e.dataTransfer.files || []));
});

/* ---------------- 聊天 ---------------- */

function addMsg(cls, text) {
  const box = $('#msgs');
  // 去掉欢迎页占位
  const w = box.querySelector('.welcome');
  if (w) w.remove();

  const d = document.createElement('div');
  d.className = 'msg ' + cls;
  if (cls === 'user') d.textContent = text; else d.innerHTML = md(text);
  box.appendChild(d);
  box.scrollTop = box.scrollHeight;
  return d;
}

async function send() {
  const box = $('#q');
  const q = box.value.trim();
  if (!q || busy) return;
  box.value = '';
  box.style.height = '46px';
  busy = true;
  $('#send').disabled = true;

  addMsg('user', q);
  history.push({ role: 'user', content: q });

  const w = $('#msgs').querySelector('.welcome');
  if (w) w.remove();

  const bubble = document.createElement('div');
  bubble.className = 'msg bot';
  bubble.innerHTML = thinkingHTML();
  $('#msgs').appendChild(bubble);
  $('#msgs').scrollTop = $('#msgs').scrollHeight;
  let acc = '';

  try {
    const docFilter = getDocFilter();
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: $('#model').value,
        messages: history,
        useRag: true,
        searchMode: getSearchMode(),          // 'laws' | 'docs'
        autoRoute: getSearchMode() === 'docs' && $('#autoroute').checked,
        bilingual: getSearchMode() === 'docs' && $('#bilingual').checked,
        think: false,
        docFilter: docFilter.length ? docFilter : null,
      }),
    });

    if (!res.ok) {
      const j = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(j.error || res.statusText);
    }

    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const j = await res.json();
      bubble.innerHTML = md(j.answer || '');
      history.push({
        role: 'assistant',
        content: j.answer || '',
        sources: j.sources && j.sources.length ? j.sources : undefined,
      });
      setStatus('就绪');
      await persistSession();
      return;
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let sources = [];
    let routeInfo = null;
    let stats = null;
    let first = true;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const part of parts) {
        const ev = (part.match(/^event: (.+)$/m) || [])[1];
        const data = (part.match(/^data: (.+)$/m) || [])[1];
        if (!ev || data === undefined) continue;

        if (ev === 'token') {
          if (first) { bubble.innerHTML = ''; first = false; }
          acc += JSON.parse(data);
          bubble.innerHTML = md(sanitize(acc));
          autoScroll($('#msgs'), followTail);
        } else if (ev === 'route') {
          routeInfo = JSON.parse(data);
        } else if (ev === 'sources') {
          sources = JSON.parse(data);
        } else if (ev === 'done') {
          stats = JSON.parse(data);
        } else if (ev === 'error') {
          throw new Error(data);
        }
      }
    }

    if (first) bubble.innerHTML = md('（无输出）');

    // 用统一的渲染函数，保证实时回答与历史回放一致
    renderSources(bubble, sources, routeInfo);
    renderStats(bubble, stats);
    if (stats && stats.tps) $('#stat').textContent = stats.tps + ' tok/s';
    // 保存完整信息，切会话/刷新后仍能还原来源、耗时和跳转链接
    history.push({
      role: 'assistant',
      content: acc,
      sources: sources && sources.length ? sources : undefined,
      stats: stats && stats.total ? stats : undefined,
      routeInfo: routeInfo || undefined,
    });
    setStatus('就绪');
    await persistSession();
  } catch (e) {
    bubble.innerHTML = md('出错了：' + e.message);
    bubble.style.color = '#dc2626';
    setStatus('出错', false);
    // 出错也保存，避免对话丢失
    try { await persistSession(); } catch {}
  } finally {
    busy = false;
    $('#send').disabled = false;
    box.focus();
  }
}

$('#send').addEventListener('click', send);
$('#q').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
$('#q').addEventListener('input', function () {
  this.style.height = '46px';
  this.style.height = Math.min(160, this.scrollHeight) + 'px';
});
$('#newchat').addEventListener('click', newChat);

/* ---------------- 外观：壁纸 / 背景 / 字号 ---------------- */

/**
 * 外观设置，全部持久化到 localStorage。
 *
 * bgmode:   'plain' 纯白 | 'gradient' 渐变 | 'image' 壁纸
 * wallpaper: { kind:'preset'|'custom', name:'xxx.jpg' }
 * dim:      遮罩不透明度 0-100（越大越白、文字越清楚）
 * blur:     壁纸模糊 px 0-40（花哨壁纸用）
 * fontScale: 正文字号 px 12-22
 *
 * 可读性设计（用户重点要求）：
 *   二次元壁纸色彩很杂，直接把内容铺上去会看不清文字。
 *   所以壁纸模式下 body::before 会盖一层白色半透明遮罩（--wp-dim），
 *   用户可用滑块调节强度；再加可选的模糊，进一步压低背景对比度。
 */
const APPEARANCE_KEY = 'lawsearch.appearance';

const APPEARANCE_DEFAULT = {
  bgmode: 'plain',          // 默认纯白，最保险（用户强调可读性）
  wallpaper: null,
  // 遮罩和模糊二选一，不要都取高值 —— 两个都上等于把壁纸废掉。
  // 实测：模糊 0 + 遮罩 30% 时壁纸画面清晰可辨，侧栏(0.93)和正文区(0.45)文字对比度也够。
  dim: 30,
  blur: 0,
  lgOn: true,               // 液态玻璃折射：默认开启（壁纸全局化的核心观感）
  lgStrength: 70,           // 液态玻璃折射强度 0-100
  fontScale: 17,            // 默认 17px（24寸 1080p 法条长文阅读）
};

let appearance = { ...APPEARANCE_DEFAULT };

function loadAppearance() {
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      /*
       * 迁移 v2：上一版为了性能曾把 lgOn 强制关掉，这里恢复默认开启。
       * 只对「被自动关掉过」的存档生效（_lgMigrated === 1），
       * 用户自己手动关闭的（没有该标记）不会被强行打开。
       */
      if (saved._lgMigrated === 1 && saved.lgOn === false) {
        saved.lgOn = true;
        saved._lgMigrated = 2;
        try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(saved)); } catch {}
      }
      appearance = { ...APPEARANCE_DEFAULT, ...saved };
    }
  } catch {}
  return appearance;
}

function saveAppearance() {
  try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance)); } catch {}
}

/** 壁纸 URL（走后端，支持预置与自定义） */
function wallpaperUrl(wp) {
  if (!wp || !wp.name) return null;
  return '/api/wallpaper/file?n=' + encodeURIComponent(wp.kind + '/' + wp.name);
}

/** 应用当前外观设置到 DOM */
function applyAppearance() {
  const root = document.documentElement;

  root.dataset.bgmode = appearance.bgmode;

  // 壁纸背景
  const url = wallpaperUrl(appearance.wallpaper);
  if (appearance.bgmode === 'image' && url) {
    root.style.setProperty('--wallpaper', `url("${url}")`);
    document.body.classList.add('has-wallpaper');
  } else {
    root.style.setProperty('--wallpaper', 'none');
    document.body.classList.remove('has-wallpaper');
  }

  // 遮罩强度 + 模糊
  root.style.setProperty('--wp-dim', String(appearance.dim / 100));
  root.style.setProperty('--wp-blurpx', appearance.blur + 'px');

  // 液态玻璃：开关写入 data-lg，强度写入 CSS 变量，交给 liquid-glass.js 重绘
  root.dataset.lg = appearance.lgOn ? 'on' : 'off';
  root.style.setProperty('--lg-strength', String(appearance.lgStrength));

  // 正文字号
  root.style.setProperty('--law-font-size', appearance.fontScale + 'px');

  // 控件回填
  const dimEl = document.getElementById('wp-dim');
  const blurEl = document.getElementById('wp-blur');
  const fontEl = document.getElementById('font-scale');
  const lgOnEl = document.getElementById('lg-on');
  const lgStrengthEl = document.getElementById('lg-strength');
  if (dimEl) { dimEl.value = appearance.dim; document.getElementById('wp-dim-val').textContent = appearance.dim + '%'; }
  if (blurEl) { blurEl.value = appearance.blur; document.getElementById('wp-blur-val').textContent = String(appearance.blur); }
  if (fontEl) { fontEl.value = appearance.fontScale; document.getElementById('font-scale-val').textContent = appearance.fontScale + 'px'; }
  if (lgOnEl) lgOnEl.checked = !!appearance.lgOn;
  if (lgStrengthEl) {
    lgStrengthEl.value = appearance.lgStrength;
    const v = document.getElementById('lg-strength-val');
    if (v) v.textContent = appearance.lgStrength + '%';
  }

  // 通知玻璃模块按新尺寸/强度重绘
  if (window.LiquidGlass && window.LiquidGlass.refresh) {
    try { window.LiquidGlass.refresh(); } catch (_) {}
  }

  // 单选按钮回填
  const radio = document.querySelector(`input[name="bgmode"][value="${appearance.bgmode}"]`);
  if (radio) radio.checked = true;

  // 壁纸区域显隐
  const area = document.getElementById('wp-area');
  if (area) area.style.display = appearance.bgmode === 'image' ? '' : 'none';
}

/* ---------------- 壁纸列表 ---------------- */

let wallpaperList = { preset: [], custom: [] };
let wpCurrentKind = 'preset';

async function loadWallpaperList() {
  try {
    const r = await fetch('/api/wallpapers');
    wallpaperList = await r.json();
  } catch {
    wallpaperList = { preset: [], custom: [] };
  }
  renderWallpaperGrid();
}

/** 渲染缩略图网格（懒加载：只加载缩略图，不进原图） */
function renderWallpaperGrid() {
  const grid = document.getElementById('wp-grid');
  if (!grid) return;

  const items = wallpaperList[wpCurrentKind] || [];

  if (!items.length) {
    grid.innerHTML = '<div class="law-empty" style="grid-column:1/-1;padding:14px 0">'
      + (wpCurrentKind === 'custom' ? '还没有上传图片' : '预置壁纸为空') + '</div>';
    return;
  }

  grid.innerHTML = items.map((it) => {
    const full = it.kind + '/' + it.name;
    const isOn = appearance.wallpaper
      && appearance.wallpaper.kind === it.kind
      && appearance.wallpaper.name === it.name;
    return `<div class="wp-thumb${isOn ? ' on' : ''}" data-full="${esc(full)}" title="${esc(it.name)}">
      <img loading="lazy" src="/api/wallpaper/thumb?n=${encodeURIComponent(full)}" alt="">
      ${it.kind === 'custom' ? '<button class="wp-del" title="删除">×</button>' : ''}
    </div>`;
  }).join('');

  // 选中
  grid.querySelectorAll('.wp-thumb').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('wp-del')) return;
      const [kind, ...rest] = el.dataset.full.split('/');
      appearance.wallpaper = { kind, name: rest.join('/') };
      appearance.bgmode = 'image';
      saveAppearance();
      applyAppearance();
      renderWallpaperGrid();
    });
  });

  // 删除自定义
  grid.querySelectorAll('.wp-del').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const full = btn.parentElement.dataset.full;
      const name = full.split('/').slice(1).join('/');
      if (!confirm('删除这张壁纸？')) return;
      try {
        await fetch('/api/wallpaper/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        if (appearance.wallpaper && appearance.wallpaper.name === name) {
          appearance.wallpaper = null;
          if (appearance.bgmode === 'image') appearance.bgmode = 'plain';
          saveAppearance();
          applyAppearance();
        }
        await loadWallpaperList();
      } catch (err) {
        alert('删除失败：' + err.message);
      }
    });
  });
}

/** 上传自定义壁纸（读成 base64 交给后端落盘，避免 localStorage 5MB 限制） */
async function uploadWallpaper(file) {
  if (!file) return;
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
    alert('只支持 JPG / PNG / WebP');
    return;
  }
  if (file.size > 30 * 1024 * 1024) {
    alert('图片太大（上限 30MB）');
    return;
  }
  setStatus('正在上传壁纸…');
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('读取文件失败'));
      fr.readAsDataURL(file);
    });
    const base64 = String(dataUrl).split(',')[1];
    const r = await fetch('/api/wallpaper/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: file.name, data: base64 }),
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error);

    appearance.wallpaper = { kind: 'custom', name: j.name };
    appearance.bgmode = 'image';
    saveAppearance();
    applyAppearance();
    wpCurrentKind = 'custom';
    document.querySelectorAll('.wp-tab').forEach((t) => {
      t.classList.toggle('on', t.dataset.wpkind === 'custom');
    });
    await loadWallpaperList();
    setStatus('就绪');
  } catch (e) {
    setStatus('壁纸上传失败：' + e.message, false);
  }
}

/** 绑定外观设置的所有交互 */
function initAppearance() {
  loadAppearance();

  // 折叠
  const sec = document.getElementById('appearance-sec');
  const toggle = document.getElementById('appearance-toggle');
  if (toggle) {
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      sec.classList.toggle('collapsed');
    });
  }

  // 背景模式单选
  document.querySelectorAll('input[name="bgmode"]').forEach((el) => {
    el.addEventListener('change', () => {
      appearance.bgmode = el.value;
      // 选「壁纸」但还没选图 → 自动切到预置第一张
      if (el.value === 'image' && !appearance.wallpaper) {
        const first = (wallpaperList.preset || [])[0];
        if (first) appearance.wallpaper = { kind: 'preset', name: first.name };
      }
      saveAppearance();
      applyAppearance();
      renderWallpaperGrid();
    });
  });

  // 预置 / 我的 切换
  document.querySelectorAll('.wp-tab').forEach((t) => {
    t.addEventListener('click', () => {
      wpCurrentKind = t.dataset.wpkind;
      document.querySelectorAll('.wp-tab').forEach((x) => x.classList.toggle('on', x === t));
      renderWallpaperGrid();
    });
  });

  // 遮罩强度
  const dimEl = document.getElementById('wp-dim');
  if (dimEl) {
    dimEl.addEventListener('input', () => {
      appearance.dim = Number(dimEl.value);
      document.getElementById('wp-dim-val').textContent = appearance.dim + '%';
      applyAppearance();
    });
    dimEl.addEventListener('change', saveAppearance);
  }

  // 模糊
  const blurEl = document.getElementById('wp-blur');
  if (blurEl) {
    blurEl.addEventListener('input', () => {
      appearance.blur = Number(blurEl.value);
      document.getElementById('wp-blur-val').textContent = String(appearance.blur);
      applyAppearance();
    });
    blurEl.addEventListener('change', saveAppearance);
  }

  // 液态玻璃开关
  const lgOnEl = document.getElementById('lg-on');
  if (lgOnEl) {
    lgOnEl.addEventListener('change', () => {
      appearance.lgOn = !!lgOnEl.checked;
      saveAppearance();
      applyAppearance();
    });
  }

  // 液态玻璃折射强度
  const lgStrengthEl = document.getElementById('lg-strength');
  if (lgStrengthEl) {
    lgStrengthEl.addEventListener('input', () => {
      appearance.lgStrength = Number(lgStrengthEl.value);
      const v = document.getElementById('lg-strength-val');
      if (v) v.textContent = appearance.lgStrength + '%';
      applyAppearance();
    });
    lgStrengthEl.addEventListener('change', saveAppearance);
  }

  // 字号
  const fontEl = document.getElementById('font-scale');
  if (fontEl) {
    fontEl.addEventListener('input', () => {
      appearance.fontScale = Number(fontEl.value);
      document.getElementById('font-scale-val').textContent = appearance.fontScale + 'px';
      applyAppearance();
    });
    fontEl.addEventListener('change', saveAppearance);
  }

  // 上传
  const fileEl = document.getElementById('wp-file');
  if (fileEl) {
    fileEl.addEventListener('change', () => {
      uploadWallpaper(fileEl.files && fileEl.files[0]);
      fileEl.value = '';
    });
  }

  applyAppearance();
  loadWallpaperList();
}

/* ---------------- 启动 ---------------- */

(async function init() {
  // Electron 独立窗口模式标记（由 preload.js 注入 window.__LAWSEARCH_DESKTOP__）
  if (window.__LAWSEARCH_DESKTOP__) {
    document.body.classList.add('electron');

    // Windows 规范窗口控制：最小化 / 最大化 / 关闭
    // 注意：这些按钮所在的 #winctl 设了 -webkit-app-region: no-drag，
    // 否则点击会被标题栏的 drag 区域吃掉，按钮点不动。
    const bindWinBtn = (id, fn) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        try { fn(); } catch (err) { console.error('窗口操作失败:', err); }
      });
    };

    if (window.__LAWSEARCH_WIN__) {
      bindWinBtn('win-min', () => window.__LAWSEARCH_WIN__.minimize());
      bindWinBtn('win-max', () => window.__LAWSEARCH_WIN__.toggleMaximize());
      bindWinBtn('win-close', () => window.__LAWSEARCH_WIN__.close());
    } else {
      console.error('[window] __LAWSEARCH_WIN__ 未注入，窗口按钮不可用');
    }
  }

  initAppearance();

  initScrollWatcher();
  await loadModels();
  await loadDocs();
  await loadSessions();
  renderMessages();
  $('#q').focus();
})();
