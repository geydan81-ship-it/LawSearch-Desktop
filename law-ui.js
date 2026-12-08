/**
 * 法律库界面：折叠式阅读器 + 搜索跳转
 *
 * 设计要点：
 *   - 目录和正文合一：章节标题就是折叠条，展开就是正文
 *   - 默认只展开到「章」级别，避免一次渲染上千条
 *   - 搜索结果带锚点，点击直接跳转并高亮
 */

const LawUI = (() => {
  let overview = null;        // /api/laws 返回
  let currentLaw = null;      // 当前打开的法规完整数据
  let currentBbbs = '';
  let collapsed = new Set();  // 折叠的节点 id
  let fontScale = 1;
  let pendingCloses = [];
  // 文内查找状态
  let findHits = [];       // { node, hitIndex } 命中的文本片段
  let findIndex = -1;      // 当前命中的下标
  let findTimer = null;    // 输入防抖

  /* ---------------- 工具 ---------------- */

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  async function api(path) {
    const r = await fetch(path);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  /* ---------------- 阅读器面板显隐 ----------------
   * 修复 BUG-1：openLaw() 以前只把正文渲染进 #law-viewer，
   * 从不把 #law-panel 显示出来；而它在 HTML 里是 style="display:none"，
   * 所以点法规列表「正文加载了但面板不出现」。
   *
   * 为什么不直接调 app.js 的 showLawPanel()：
   *   showLawPanel 是 app.js 里的模块级函数（非 window 全局），
   *   law-ui.js 在它之前加载，拿不到；app.js 也可能被别处改。
   *   这里只依赖 DOM：直接写同一套内联 display，与 app.js 的
   *   showLawPanel 行为保持一致（flex 显示、宽屏让位），二者幂等不打架。
   */
  function setLawPanelVisible(show) {
    const panel = document.getElementById('law-panel');
    if (!panel) return;
    panel.style.display = show ? 'flex' : 'none';
    const main = document.getElementById('main');
    if (main) {
      if (show) {
        // 与 app.js showLawPanel 相同的 >1500px 让位策略，避免聊天区被压成缝
        const w = panel.getBoundingClientRect().width || 0;
        main.style.marginRight = window.innerWidth > 1500 && w ? w + 'px' : '';
      } else {
        main.style.marginRight = '';
      }
    }
  }

  /* ---------------- 左侧：分组 + 法规列表 ---------------- */

  async function loadOverview(force = false) {
    if (overview && !force) return overview;
    overview = await api('/api/laws');
    renderGroups();
    renderLawList();
    return overview;
  }

  function renderGroups() {
    const box = document.getElementById('law-groups');
    if (!box || !overview) return;

    if (!overview.total) {
      box.innerHTML = '<div class="law-empty">还没有法规<br><span>点上方「更新法律库」开始下载</span></div>';
      return;
    }

    let html = `<div class="law-group-item law-group-all" data-group="">
        <span>全部法规</span><b>${overview.total}</b></div>`;

    for (const g of overview.groups) {
      html += `<div class="law-group-item" data-group="${esc(g.name)}">
        <span>${esc(g.name)}</span><b>${g.count}</b></div>`;
      if (g.subgroups.length > 1 || g.subgroups[0]?.name !== g.name) {
        for (const sg of g.subgroups) {
          html += `<div class="law-subgroup-item" data-group="${esc(g.name)}" data-sub="${esc(sg.name)}">
            <span>${esc(sg.name)}</span><b>${sg.count}</b></div>`;
        }
      }
    }
    box.innerHTML = html;

    box.querySelectorAll('[data-group]').forEach((el) => {
      el.addEventListener('click', () => {
        box.querySelectorAll('.on').forEach((x) => x.classList.remove('on'));
        el.classList.add('on');
        filterGroup = el.dataset.group;
        filterSub = el.dataset.sub || '';
        renderLawList();
      });
    });
  }

  let filterGroup = '';
  let filterSub = '';
  let searchTerm = '';

  function renderLawList() {
    const box = document.getElementById('law-list');
    if (!box || !overview) return;

    let list = overview.laws;
    if (filterGroup) list = list.filter((l) => l.group === filterGroup);
    if (filterSub) list = list.filter((l) => l.subgroup === filterSub);
    // 注意：搜索框的内容只用于「全文搜索」，不过滤左侧列表，
    // 否则列表会被清空、找不到要读的法规。

    if (!list.length) {
      box.innerHTML = '<div class="law-empty">没有匹配的法规</div>';
      return;
    }

    // 按细分组归并显示，组间加小标题
    const bySub = new Map();
    for (const l of list) {
      const key = filterSub ? '' : (l.subgroup || l.group);
      if (!bySub.has(key)) bySub.set(key, []);
      bySub.get(key).push(l);
    }

    /* ============================================================
     * 虚拟滚动
     * ------------------------------------------------------------
     * 背景：法规库有 4656 部，一次性 innerHTML 会生成约 1.8 万个 DOM 节点，
     * 即使当前在「会话」页，这些节点仍参与布局，导致对话区滚动周期性掉帧
     * （实测 P99 帧耗时 41.5ms、掉帧率 6.2%）。
     *
     * 方案：把条目摊平成「行模型」（标题行 + 卡片行），
     * 只渲染可视区上下各多缓冲若干行，其余用上下的占位 div 撑开高度。
     * 滚动时重算可视区间，只替换中间那部分 DOM。
     * ============================================================ */

    // 1) 摊平成行模型
    const rows = [];   // { type:'label', text, count } | { type:'item', law }
    for (const [sub, arr] of bySub) {
      if (sub) rows.push({ type: 'label', text: sub, count: arr.length });
      for (const l of arr) rows.push({ type: 'item', law: l });
    }

    const LABEL_H = 30;   // .law-sub-label 高度 + 外边距
    const ITEM_H = 62;    // .law-item 高度 + 外边距
    const BUFFER = 10;    // 可视区上下各多渲染的行数

    const rowH = (r) => (r.type === 'label' ? LABEL_H : ITEM_H);

    // 前缀和：offsets[i] = 第 i 行顶部的累计高度
    const offsets = new Array(rows.length + 1);
    offsets[0] = 0;
    for (let i = 0; i < rows.length; i++) offsets[i + 1] = offsets[i] + rowH(rows[i]);
    const totalH = offsets[rows.length];

    // 用二分查找定位某个滚动位置属于第几行
    function rowAt(y) {
      let lo = 0, hi = rows.length - 1, ans = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (offsets[mid] <= y) { ans = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      return ans;
    }

    function itemHtml(l) {
      const v = l.validity || '';
      const vCls = v === '有效' ? 'v-valid'
        : v === '尚未生效' ? 'v-pending'
        : (v === '已修改' || v === '已被修订') ? 'v-revised' : 'v-valid';
      return `
        <div class="law-item${l.bbbs === currentBbbs ? ' on' : ''}" data-bbbs="${l.bbbs}" title="${esc(l.title)}">
          <div class="law-item-title">${esc(l.title)}</div>
          <div class="law-item-meta">
            ${v ? `<span class="law-badge ${vCls}">${esc(v)}</span>` : ''}
            ${l.articleCount ? `<span>${l.articleCount} 条</span>` : ''}
            <span>${esc(l.gbrq)}</span>
          </div>
        </div>`;
    }

    // 2) 首次挂载骨架：上占位 + 内容区 + 下占位
    box.innerHTML = '<div class="law-vpad-top"></div><div class="law-vbody"></div><div class="law-vpad-bot"></div>';
    const padTop = box.querySelector('.law-vpad-top');
    const vbody = box.querySelector('.law-vbody');
    const padBot = box.querySelector('.law-vpad-bot');

    let renderedFrom = -1, renderedTo = -1;

    function paint() {
      const viewTop = box.scrollTop;
      const viewH = box.clientHeight || 400;

      let from = Math.max(0, rowAt(viewTop) - BUFFER);
      let to = Math.min(rows.length, rowAt(viewTop + viewH) + BUFFER + 1);

      // 区间没变就不重绘（滚动时绝大多数帧都能命中）
      if (from === renderedFrom && to === renderedTo) return;

      renderedFrom = from;
      renderedTo = to;

      let html = '';
      for (let i = from; i < to; i++) {
        const r = rows[i];
        if (r.type === 'label') {
          html += `<div class="law-sub-label"><span>${esc(r.text)}</span><b>${r.count}</b></div>`;
        } else {
          html += itemHtml(r.law);
        }
      }
      vbody.innerHTML = html;
      vbody.querySelectorAll('.law-item').forEach((el) => {
        el.addEventListener('click', () => openLaw(el.dataset.bbbs));
      });

      padTop.style.height = offsets[from] + 'px';
      padBot.style.height = Math.max(0, totalH - offsets[to]) + 'px';
    }

    // 滚动时用 rAF 节流，避免高频重绘
    let ticking = false;
    box.onscroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => { ticking = false; paint(); });
    };

    paint();
  }

  /* ---------------- 右侧：折叠式阅读器 ---------------- */

  async function openLaw(bbbs, anchor) {
    if (!bbbs) return;
    currentBbbs = bbbs;

    // 先打开面板再拉数据：用户点完立刻有反馈（面板出现 + 加载中），
    // 不用等 fetch 回来才看到动静。
    setLawPanelVisible(true);

    const viewer = document.getElementById('law-viewer');
    if (viewer) viewer.innerHTML = '<div class="law-loading">加载中…</div>';

    try {
      currentLaw = await api('/api/law?bbbs=' + encodeURIComponent(bbbs));
    } catch (e) {
      if (viewer) viewer.innerHTML = `<div class="law-loading">加载失败：${esc(e.message)}</div>`;
      return;
    }

    document.querySelectorAll('#law-list .law-item').forEach((el) => {
      el.classList.toggle('on', el.dataset.bbbs === bbbs);
    });

    // 默认折叠所有「章」以下的层级，只保留编/章可见
    collapsed = new Set();
    if (currentLaw.blocks) {
      for (const b of currentLaw.blocks) {
        if (b.type === 'article' || b.type === 'section') collapsed.add(b.id);
      }
    }

    renderLaw();
    if (anchor) {
      setTimeout(() => jumpTo(anchor), 50);
    }
  }

  /** 渲染折叠大纲 */
  function renderLaw() {
    const viewer = document.getElementById('law-viewer');
    if (!viewer || !currentLaw) return;

    // 切到另一部法规：旧的查找高亮随 DOM 一起销毁，重置查找状态
    findHits = [];
    findIndex = -1;
    clearTimeout(findTimer);

    const law = currentLaw;
    const blocks = law.blocks || [];
    const artCount = law.articleCount || blocks.filter((b) => b.type === 'article').length;

    // 建立层级：编 > 分编 > 章 > 节 > 条
    const RANK = { part: 0, subpart: 1, chapter: 2, section: 3, article: 4 };

    let html = `
      <div class="law-head">
        <h2>${esc(law.title || law.meta?.title)}</h2>
        ${law.meta?.subtitle ? `<div class="law-sub">${esc(law.meta.subtitle)}</div>` : ''}
        <div class="law-info">
          ${law.gbrq ? `<span>公布 ${esc(law.gbrq)}</span>` : ''}
          ${law.sxrq ? `<span>施行 ${esc(law.sxrq)}</span>` : ''}
          ${law.zdjgName ? `<span>${esc(law.zdjgName)}</span>` : ''}
          ${law.validity ? `<span class="law-valid val-${law.sxx}">${esc(law.validity)}</span>` : ''}
          <span>${artCount} 条</span>
        </div>
        <div class="law-tools">
          <button class="law-btn" id="law-expand-all">全部展开</button>
          <button class="law-btn" id="law-collapse-all">全部折叠</button>
          <button class="law-btn" id="law-font-down">A−</button>
          <button class="law-btn" id="law-font-up">A+</button>
          <div class="law-find">
            <input type="text" id="law-find-input" placeholder="在本法中查找…" aria-label="在本法中查找" autocomplete="off">
            <span class="find-count" id="law-find-count"></span>
            <button class="law-btn" id="law-find-prev" title="上一个">↑</button>
            <button class="law-btn" id="law-find-next" title="下一个">↓</button>
          </div>
        </div>
      </div>
      <div class="law-body" id="law-body"></div>
    `;
    viewer.innerHTML = html;

    const body = document.getElementById('law-body');
    let out = '';
    // 栈记录当前嵌套在哪些容器里：{ rank, collapsed }
    const stack = [];

    for (const b of blocks) {
      const isHeading = ['part', 'subpart', 'chapter', 'section'].includes(b.type);

      if (isHeading) {
        const rank = RANK[b.type];

        while (stack.length && stack[stack.length - 1].rank >= rank) {
          out += '</div>';
          stack.pop();
        }

        const ancestorCollapsed = stack.some((s) => s.collapsed);
        const isCollapsed = collapsed.has(b.id);
        const hidden = ancestorCollapsed || isCollapsed;

        out += `<div class="law-heading lh-${b.type}${isCollapsed ? '' : ' open'}"`
             + ` data-id="${b.id}" data-rank="${rank}"`
             + ` style="${ancestorCollapsed ? 'display:none' : ''}">`
             + `<span class="lh-caret">${isCollapsed ? '\u25B8' : '\u25BE'}</span>`
             + `<span class="lh-label">${esc(b.label)}</span></div>`;
        out += `<div class="law-children" style="${hidden ? 'display:none' : ''}">`;
        stack.push({ rank, collapsed: hidden });
      } else {
        const ancestorCollapsed = stack.some((s) => s.collapsed);
        const hid = ancestorCollapsed ? ' style="display:none"' : '';
        if (b.type === 'article') {
          // 按原文分段渲染：每个「（一）」「（二）」独立成行
          const ps = Array.isArray(b.paragraphs) && b.paragraphs.length
            ? b.paragraphs
            : String(b.text || '').split('\n');
          const body = ps.map((t, idx) => {
            if (!t) return '';
            // 段首的「（一）」单独加缩进样式
            const isItem = /^[（(][一二三四五六七八九十百]+[）)]/.test(t);
            return `<p class="law-para${isItem ? ' law-para-item' : ''}${idx === 0 ? ' first' : ''}">${esc(t)}</p>`;
          }).join('');

          out += `<div class="law-article" id="${b.id}"${hid}>`
               + `<div class="law-art-heading"><span class="law-art-no">${esc(b.no)}</span></div>`
               + `<div class="law-art-body">${body}</div>`
               + `</div>`;
        } else {
          out += `<div class="law-text" id="${b.id}"${hid}>${esc(b.text)}</div>`;
        }
      }
    }

    while (stack.length) {
      out += '</div>';
      stack.pop();
    }

    body.innerHTML = out;
    bindLawEvents(viewer, body);
  }

  /** 重新按折叠状态刷新可见性（不用重绘整个 DOM） */
  function refreshVisibility() {
    const body = document.getElementById('law-body');
    if (!body || !currentLaw) return;

    // 逐个标题：沿 DOM 向上找所有 .law-children 容器，
    // 只要有一个容器的父标题是折叠的，这个标题就不可见。
    body.querySelectorAll('.law-heading').forEach((h) => {
      let visible = true;
      let box = h.parentElement?.closest('.law-children');
      while (box) {
        const parentHeading = box.previousElementSibling;
        if (parentHeading && parentHeading.classList.contains('law-heading')) {
          if (collapsed.has(parentHeading.dataset.id)) { visible = false; break; }
        }
        box = box.parentElement?.closest('.law-children');
      }

      const id = h.dataset.id;
      const isCollapsed = collapsed.has(id);

      h.style.display = visible ? '' : 'none';
      h.classList.toggle('open', !isCollapsed);
      const caret = h.querySelector('.lh-caret');
      if (caret) caret.textContent = isCollapsed ? '▸' : '▾';

      // 自己的子容器
      const cb = h.nextElementSibling;
      if (cb && cb.classList.contains('law-children')) {
        cb.style.display = (!visible || isCollapsed) ? 'none' : '';
      }
    });

    // 条文和文字块：同样看祖先
    body.querySelectorAll('.law-article, .law-text').forEach((el) => {
      let visible = true;
      let box = el.parentElement?.closest('.law-children');
      while (box) {
        const ph = box.previousElementSibling;
        if (ph && ph.classList.contains('law-heading')) {
          if (collapsed.has(ph.dataset.id)) { visible = false; break; }
        }
        box = box.parentElement?.closest('.law-children');
      }
      el.style.display = visible ? '' : 'none';
    });
  }

  /* ---------------- 文内查找 ---------------- */

  /** 清除正文里所有 <mark> 高亮，还原为纯文本 */
  function clearFindMarks() {
    const body = document.getElementById('law-body');
    if (!body) return;
    body.querySelectorAll('mark.find-hit').forEach((m) => {
      const t = document.createTextNode(m.textContent);
      m.parentNode.replaceChild(t, m);
    });
    // 合并相邻文本节点，避免多次查找后 DOM 碎片化
    body.normalize();
    findHits = [];
    findIndex = -1;
  }

  /** 在当前法规正文里查找 keyword，高亮全部命中并跳到第一个 */
  function runFind(keyword) {
    const body = document.getElementById('law-body');
    const countEl = document.getElementById('law-find-count');
    if (!body) return;
    clearFindMarks();

    const term = String(keyword || '').trim();
    if (!term) { if (countEl) countEl.textContent = ''; return; }

    const lower = term.toLowerCase();
    // 只遍历正文文本节点，跳过已高亮的 mark
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (node.parentElement && node.parentElement.tagName === 'MARK') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);

    let total = 0;
    const fragmentFor = (node) => {
      const text = node.nodeValue;
      const lt = text.toLowerCase();
      const frag = document.createDocumentFragment();
      let from = 0, idx;
      while ((idx = lt.indexOf(lower, from)) !== -1) {
        if (idx > from) frag.appendChild(document.createTextNode(text.slice(from, idx)));
        const mark = document.createElement('mark');
        mark.className = 'find-hit';
        mark.textContent = text.slice(idx, idx + term.length);
        frag.appendChild(mark);
        findHits.push(mark);
        total++;
        from = idx + term.length;
      }
      if (from < text.length) frag.appendChild(document.createTextNode(text.slice(from)));
      return frag;
    };

    // 先收集再替换（替换会改变 nodeList）
    for (const node of nodes) {
      if (node.nodeValue.toLowerCase().indexOf(lower) === -1) continue;
      node.parentNode.replaceChild(fragmentFor(node), node);
    }

    if (countEl) countEl.textContent = total ? `1/${total}` : '0';
    findIndex = total ? 0 : -1;
    if (total) {
      findHits[0].classList.add('cur');
      revealFindHit(findHits[0]);
    }
  }

  /** 让命中所在章节展开并滚动到可见位置 */
  function revealFindHit(node) {
    if (!node) return;
    let p = node.parentElement;
    while (p && p.id !== 'law-body') {
      // 展开折叠容器
      if (p.classList && p.classList.contains('law-children') && p.style.display === 'none') {
        p.style.display = '';
      }
      // 取消对应标题的折叠状态
      if (p.classList && p.classList.contains('law-heading') && collapsed.has(p.dataset.id)) {
        collapsed.delete(p.dataset.id);
        p.classList.add('open');
        const caret = p.querySelector('.lh-caret');
        if (caret) caret.textContent = '\u25BE';
      }
      if (p.classList && p.classList.contains('law-article') && p.style.display === 'none') {
        p.style.display = '';
      }
      p = p.parentElement;
    }
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /** 跳到上一个 / 下一个命中 */
  function moveFind(step) {
    if (!findHits.length) return;
    const countEl = document.getElementById('law-find-count');
    if (findIndex >= 0 && findHits[findIndex]) findHits[findIndex].classList.remove('cur');
    findIndex = (findIndex + step + findHits.length) % findHits.length;
    const node = findHits[findIndex];
    node.classList.add('cur');
    if (countEl) countEl.textContent = `${findIndex + 1}/${findHits.length}`;
    revealFindHit(node);
  }

  function bindLawEvents(viewer, body) {
    // 折叠条点击
    body.querySelectorAll('.law-heading').forEach((h) => {
      h.addEventListener('click', () => {
        const id = h.dataset.id;
        if (collapsed.has(id)) collapsed.delete(id);
        else collapsed.add(id);
        refreshVisibility();
      });
    });

    // 条文点击：高亮 + 可选中问 AI
    body.querySelectorAll('.law-article').forEach((a) => {
      a.addEventListener('click', (e) => {
        body.querySelectorAll('.law-article.sel').forEach((x) => x.classList.remove('sel'));
        a.classList.add('sel');
        // 双击选中全文方便复制
        if (e.detail === 2) {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(a);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      });
    });

    // 工具栏
    const btnAll = document.getElementById('law-expand-all');
    if (btnAll) btnAll.addEventListener('click', () => {
      collapsed.clear();
      refreshVisibility();
    });
    const btnNone = document.getElementById('law-collapse-all');
    if (btnNone) btnNone.addEventListener('click', () => {
      // 全部折叠：所有编/分编/章/节一律收起，只剩顶层标题可见。
      // 没有「编」的法规（如海商法、行政诉讼法），顶层就是「章」。
      collapsed = new Set();
      for (const b of currentLaw.blocks) {
        if (['part', 'subpart', 'chapter', 'section'].includes(b.type)) {
          collapsed.add(b.id);
        }
      }
      refreshVisibility();
    });
    const btnIn = document.getElementById('law-font-up');
    if (btnIn) btnIn.addEventListener('click', () => {
      fontScale = Math.min(1.8, fontScale + 0.1);
      body.style.fontSize = fontScale + 'rem';
    });
    const btnOut = document.getElementById('law-font-down');
    if (btnOut) btnOut.addEventListener('click', () => {
      fontScale = Math.max(0.75, fontScale - 0.1);
      body.style.fontSize = fontScale + 'rem';
    });

    // 文内查找：输入防抖 + 上一个/下一个 + 键盘快捷键
    const findInput = document.getElementById('law-find-input');
    if (findInput) {
      findInput.addEventListener('input', () => {
        clearTimeout(findTimer);
        findTimer = setTimeout(() => runFind(findInput.value), 220);
      });
      findInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          // 输入防抖可能还没跑完，先同步执行一次
          if (findInput.value.trim() && !findHits.length) runFind(findInput.value);
          moveFind(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          findInput.value = '';
          clearFindMarks();
          const c = document.getElementById('law-find-count');
          if (c) c.textContent = '';
        }
      });
    }
    const btnPrev = document.getElementById('law-find-prev');
    if (btnPrev) btnPrev.addEventListener('click', () => moveFind(-1));
    const btnNext = document.getElementById('law-find-next');
    if (btnNext) btnNext.addEventListener('click', () => moveFind(1));
  }

  /* ---------------- 跳转到锚点 ---------------- */

  function jumpTo(anchor) {
    if (!anchor) return;
    const body = document.getElementById('law-body');
    if (!body) return;

    const el = body.querySelector('#' + CSS.escape(anchor));
    if (!el) return;

    // 展开所有祖先章节
    let p = el.closest('.law-children');
    while (p) {
      const h = p.previousElementSibling;
      if (h && h.classList.contains('law-heading')) {
        collapsed.delete(h.dataset.id);
      }
      p = p.parentElement?.closest('.law-children');
    }
    refreshVisibility();

    // 滚动 + 高亮
    setTimeout(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 2000);
    }, 60);
  }

  /* ---------------- 搜索 ---------------- */

  async function search(q) {
    const box = document.getElementById('law-search-results');
    if (!box) return;

    if (!q.trim()) {
      box.innerHTML = '';
      box.style.display = 'none';
      return;
    }

    box.style.display = '';
    box.innerHTML = '<div class="law-loading">搜索中…</div>';
    // 搜索结果区是 #law-panel 的子元素：面板关着时它尺寸为 0，
    // 用户输入了却什么都看不到。这里先打开面板（首次搜索时显示欢迎页），
    // 后续点结果项又会走 openLaw 的打开逻辑，二者幂等。
    setLawPanelVisible(true);

    try {
      const r = await api('/api/law-search?q=' + encodeURIComponent(q) + '&limit=40');
      if (!r.results.length) {
        box.innerHTML = '<div class="law-empty">没有找到</div>';
        return;
      }

      box.innerHTML = `
        <div class="law-sr-head">找到 ${r.total} 条结果</div>
        ${r.results.map((x, i) => `
          <div class="law-sr-item" data-bbbs="${x.bbbs}" data-anchor="${esc(x.anchor)}">
            <div class="law-sr-title">
              ${esc(x.title)}
              ${x.articleNo ? `<span class="law-sr-art">${esc(x.articleNo)}</span>` : '<span class="law-sr-art">标题</span>'}
            </div>
            ${x.preview ? `<div class="law-sr-preview">${esc(x.preview)}</div>` : ''}
            <div class="law-sr-go">点击跳转 →</div>
          </div>
        `).join('')}
      `;

      box.querySelectorAll('.law-sr-item').forEach((el) => {
        el.addEventListener('click', async () => {
          const bbbs = el.dataset.bbbs;
          const anchor = el.dataset.anchor;
          if (bbbs !== currentBbbs) {
            await openLaw(bbbs, anchor);
          } else {
            jumpTo(anchor);
          }
        });
      });
    } catch (e) {
      box.innerHTML = `<div class="law-loading">搜索失败：${esc(e.message)}</div>`;
    }
  }

  /* ---------------- 更新法律库 ---------------- */

  let pollTimer = null;

  async function startUpdate() {
    const btn = document.getElementById('law-update');
    const status = document.getElementById('law-update-status');
    if (!btn || !status) return;

    if (btn.dataset.busy === '1') return;

    // 确认
    const ov = await loadOverview().catch(() => null);
    const existing = ov?.total || 0;
    const msg = existing
      ? `已有 ${existing} 部法规。\n\n将检查更新并下载新增/变更的法规（含：法律、行政法规、监察法规、司法解释）。\n\n预计总量约 1800 部，首次完整下载可能需要较长时间。\n\n现在开始吗？`
      : '将从国家法律法规数据库下载：法律、行政法规、监察法规、司法解释。\n\n预计约 1800 部，需要较长时间。\n\n现在开始吗？';

    if (!confirm(msg)) return;

    btn.dataset.busy = '1';
    btn.disabled = true;
    btn.textContent = '更新中…';
    status.style.display = '';

    try {
      const r = await fetch('/api/laws/crawl', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          categories: ['constitution', 'law', 'regulation', 'supervision', 'judicial'],
          incremental: true,
        }),
      });
      const j = await r.json();
      if (!j.ok) {
        status.innerHTML = `<span style="color:#c0392b">${esc(j.error || '启动失败')}</span>`;
        resetBtn();
        return;
      }
      pollStatus();
    } catch (e) {
      status.innerHTML = `<span style="color:#c0392b">启动失败：${esc(e.message)}</span>`;
      resetBtn();
    }
  }

  function resetBtn() {
    const btn = document.getElementById('law-update');
    if (!btn) return;
    btn.dataset.busy = '';
    btn.disabled = false;
    btn.textContent = '↻ 更新法律库';
    clearTimeout(pollTimer);
  }

  async function pollStatus() {
    const status = document.getElementById('law-update-status');
    try {
      const s = await api('/api/laws/crawl-status');

      if (s.running) {
        const pct = s.total ? (s.done / s.total * 100).toFixed(1) : '0.0';
        const barW = 100;
        const filled = s.total ? Math.round(s.done / s.total * barW) : 0;
        status.innerHTML = `
          <div style="font-size:11.5px;color:#55606f;margin-bottom:5px">
            ${esc(s.phase || '准备中…')}
          </div>
          <div style="height:5px;background:#eef1f6;border-radius:3px;overflow:hidden">
            <div style="height:100%;width:${filled}%;background:#3b6fd4;transition:width .3s"></div>
          </div>
          <div style="display:flex;justify-content:space-between;margin-top:5px;font-size:11px;color:#8b93a1">
            <span>${s.done}/${s.total || '?'}　成功 ${s.ok}　失败 ${s.fail}</span>
            <span>${pct}%</span>
          </div>
          ${s.current ? `<div style="margin-top:4px;font-size:11px;color:#a5adba;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.current)}</div>` : ''}
        `;
        pollTimer = setTimeout(pollStatus, 1500);
      } else {
        // 结束
        resetBtn();
        if (s.error) {
          status.innerHTML = `<span style="color:#c0392b">更新失败：${esc(s.error)}</span>`;
        } else if (s.finishedAt) {
          status.innerHTML = `<span style="color:#1f7a43">✓ 更新完成：新增 ${s.ok} 部，失败 ${s.fail} 部</span>`;
          await loadOverview(true);
        }
      }
    } catch {
      pollTimer = setTimeout(pollStatus, 2500);
    }
  }

  /* ---------------- 初始化 ---------------- */

  function init() {
    const searchInput = document.getElementById('law-search-input');
    if (searchInput) {
      let timer = null;
      searchInput.addEventListener('input', () => {
        clearTimeout(timer);
        const v = searchInput.value;
        timer = setTimeout(() => search(v), 350);
      });
    }

    const refreshBtn = document.getElementById('law-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => loadOverview(true));
    }

    const updateBtn = document.getElementById('law-update');
    if (updateBtn) {
      updateBtn.addEventListener('click', startUpdate);
    }

    loadOverview().catch(() => {});

    // 如果上次更新还在跑，自动接上进度
    api('/api/laws/crawl-status').then((s) => {
      if (s.running) {
        const btn = document.getElementById('law-update');
        if (btn) { btn.dataset.busy = '1'; btn.disabled = true; btn.textContent = '更新中…'; }
        const st = document.getElementById('law-update-status');
        if (st) st.style.display = '';
        pollStatus();
      }
    }).catch(() => {});
  }

  return {
    init, loadOverview, openLaw, jumpTo, search,
    // 面板显隐：供 app.js 的关闭按钮/切标签复用，保证两条路径行为一致
    showPanel: setLawPanelVisible,
    get current() { return currentLaw; },
  };
})();

if (typeof window !== 'undefined') {
  window.LawUI = LawUI;
}
