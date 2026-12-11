/* Foundry dashboard. Vanilla JS, no dependencies, no external requests.
 * Every piece of server-provided text is inserted with textContent. */
(() => {
  'use strict';

  // ---------------------------------------------------------------- helpers

  const $ = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  /** Create an element. `props` keys: class, text, attrs (object), dataset (object), on (object). */
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      if (props.class) node.className = props.class;
      if (props.text != null) node.textContent = String(props.text);
      if (props.attrs) for (const [k, v] of Object.entries(props.attrs)) if (v != null) node.setAttribute(k, String(v));
      if (props.dataset) for (const [k, v] of Object.entries(props.dataset)) if (v != null) node.dataset[k] = String(v);
      if (props.on) for (const [k, v] of Object.entries(props.on)) node.addEventListener(k, v);
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  const ICONS = {
    check: 'M3.5 8.5l3 3 6-7',
    x: 'M4 4l8 8M12 4l-8 8',
    clock: 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11zM8 5v3l2 1.5',
    alert: 'M8 2.5l6 10.5H2zM8 6.8v2.7M8 11.3v.1',
    slash: 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11zM4.2 4.2l7.6 7.6',
    loop: 'M12.5 8a4.5 4.5 0 1 1-1.3-3.2M12.6 2.6v2.6H10',
    dot: 'M8 6.2a1.8 1.8 0 1 0 0 3.6a1.8 1.8 0 0 0 0-3.6z',
  };

  function icon(name) {
    if (name === 'spinner') return el('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } });
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.classList.add('icon');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name] || ICONS.dot);
    svg.append(path);
    return svg;
  }

  const STATUS = {
    queued: { label: 'Queued', tone: 'idle', icon: 'clock' },
    running: { label: 'Running', tone: 'run', icon: 'spinner' },
    awaiting_human: { label: 'Needs approval', short: 'Approve?', tone: 'warn', icon: 'alert' },
    shipped: { label: 'Shipped', tone: 'ok', icon: 'check' },
    failed: { label: 'Failed', tone: 'bad', icon: 'x' },
    cancelled: { label: 'Cancelled', tone: 'mute', icon: 'slash' },
  };
  const OUTCOME = {
    pass: { label: 'Pass', tone: 'ok', icon: 'check' },
    fail: { label: 'Fail', tone: 'bad', icon: 'x' },
    error: { label: 'Error', tone: 'bad', icon: 'alert' },
    cancelled: { label: 'Cancelled', tone: 'mute', icon: 'slash' },
    running: { label: 'Running', tone: 'run', icon: 'spinner' },
    waiting: { label: 'Waiting for decision', tone: 'warn', icon: 'alert' },
  };
  const UNKNOWN = { label: 'Unknown', tone: 'idle', icon: 'dot' };
  const statusMeta = (s) => STATUS[s] || { ...UNKNOWN, label: String(s || 'Unknown') };

  function chip(meta) {
    // `short` is an alternative label for narrow cards; CSS shows exactly one of the two.
    return el('span', { class: 'chip', dataset: { tone: meta.tone } }, icon(meta.icon),
      el('span', { class: meta.short ? 'chip-long' : null, text: meta.label }),
      meta.short ? el('span', { class: 'chip-short', text: meta.short, attrs: { title: meta.label } }) : null);
  }

  /** Replace a chip in place only when its meaning changed (keeps spinners from restarting). */
  function setChip(host, meta) {
    const key = meta.tone + '|' + meta.icon + '|' + meta.label;
    if (host.dataset.chipKey === key) return;
    host.dataset.chipKey = key;
    host.replaceChildren(chip(meta));
  }

  function setText(node, text) {
    const s = text == null ? '' : String(text);
    if (node.textContent !== s) node.textContent = s;
  }

  function fmtDuration(ms) {
    if (ms == null || !Number.isFinite(ms)) return '–';
    if (ms < 0) ms = 0;
    if (ms < 1000) return Math.round(ms) + 'ms';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + String(s % 60).padStart(2, '0') + 's';
    const h = Math.floor(m / 60);
    if (h < 48) return h + 'h ' + String(m % 60).padStart(2, '0') + 'm';
    return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
  }

  function fmtAgo(ts) {
    const d = Date.now() - ts;
    if (!Number.isFinite(d)) return '';
    if (d < 45000) return 'just now';
    const m = Math.round(d / 60000);
    if (m < 60) return m + 'm ago';
    const h = Math.round(m / 60);
    if (h < 48) return h + 'h ago';
    return Math.round(h / 24) + 'd ago';
  }

  function fmtCost(usd) {
    if (typeof usd !== 'number' || !Number.isFinite(usd)) return '–';
    if (usd > 0 && usd < 0.01) return '<$0.01';
    return '$' + usd.toFixed(2);
  }

  const fmtClock = (ts) => new Date(ts).toLocaleTimeString([], { hour12: false });
  const fmtDateTime = (ts) => new Date(ts).toLocaleString();

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');

  async function api(path, opts) {
    const init = { headers: { Accept: 'application/json' }, cache: 'no-store' };
    if (opts && opts.body !== undefined) {
      init.method = 'POST';
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch {
      throw new Error('Cannot reach the factory server.');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON body */
    }
    if (!res.ok) {
      const err = new Error((data && typeof data.error === 'string' && data.error) || 'Request failed (HTTP ' + res.status + ').');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function toast(message, tone) {
    const host = $('toasts');
    // A modal dialog makes everything outside it inert and paints above it,
    // so the toast region follows the top-most open dialog.
    const open = [...document.querySelectorAll('dialog[open]')].pop();
    const parent = open || document.body;
    if (host.parentNode !== parent) parent.append(host);
    const node = el('div', { class: 'toast', dataset: { tone: tone || 'info' }, text: message });
    host.append(node);
    while (host.children.length > 4) host.firstChild.remove();
    setTimeout(() => node.remove(), tone === 'bad' ? 8000 : 4500);
  }

  // ------------------------------------------------------------------ state

  const state = {
    config: null,
    metrics: null,
    orders: [],
    loaded: false,
    conn: 'connecting',
    showAllDone: false,
    showAllStopped: false,
    liveLog: new Map(), // orderId -> latest agent log line
    drawer: null, // { id, detail, error, tab, diff, diffLoaded, diffError, confirmCancel, busy, actionsKey, eventsKey }
  };

  const DONE = '__done';
  const STOPPED = '__stopped';
  const COLLAPSE_AT = 8;

  // ----------------------------------------------------------------- header

  function renderHeader() {
    const c = state.config;
    if (!c) return;
    setText($('factory-name'), c.name || 'Foundry');
    document.title = (c.name ? c.name + ' · ' : '') + 'Foundry';
    const repo = $('factory-repo');
    setText(repo, c.repo || '');
    repo.title = c.repo || '';
    const branch = $('factory-branch');
    branch.hidden = !c.baseBranch;
    setText(branch, c.baseBranch || '');
    branch.title = 'Base branch';
    const line = Array.isArray(c.line) ? c.line : [];
    setText($('line-note'), [
      plural(line.length, 'station'),
      'up to ' + plural(Number(c.concurrency) || 0, 'order') + ' at once',
      'rework budget ' + (Number(c.maxRework) || 0),
    ].join(' · '));
  }

  const CONN = {
    connecting: 'Connecting',
    live: 'Live',
    reconnecting: 'Reconnecting',
    offline: 'Offline',
  };

  function setConn(next) {
    if (state.conn === next) return;
    state.conn = next;
    $('conn').dataset.state = next;
    setText($('conn-label'), CONN[next]);
  }

  // ---------------------------------------------------------------- metrics

  function renderMetrics() {
    const m = state.metrics;
    if (!m) return;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    setText($('m-shipped'), num(m.shipped));
    setText($('m-shipped-sub'), 'of ' + plural(num(m.total), 'order'));
    const active = num(m.running) + num(m.queued) + num(m.awaitingHuman);
    setText($('m-progress'), active);
    let parts = [num(m.running) + ' running', num(m.queued) + ' queued'];
    if (num(m.awaitingHuman) > 0) {
      // Orders waiting for a person come first so the tile never truncates
      // them away; zero counts are dropped to make room.
      parts = [num(m.awaitingHuman) + ' awaiting'].concat(parts.filter((p) => p[0] !== '0' || p[1] !== ' '));
    }
    setText($('m-progress-sub'), parts.join(' · '));
    $('m-progress-sub').title = parts.join(' · ');
    setText($('m-yield'), m.firstPassYield == null ? '–' : Math.round(m.firstPassYield * 100) + '%');
    setText($('m-cycle'), m.avgCycleMs == null ? '–' : fmtDuration(m.avgCycleMs));
    setText($('m-rework'), m.reworkRate == null ? '–' : m.reworkRate.toFixed(2));
    setText($('m-cost'), fmtCost(num(m.totalCostUsd)));
    setText($('m-cost-sub'), num(m.shipped) > 0 ? fmtCost(num(m.totalCostUsd) / num(m.shipped)) + ' per shipped order' : 'total spend');
  }

  // ------------------------------------------------------------------ board

  const board = { key: '', cols: new Map(), cards: new Map() };

  const stationTitle = (s) => (s && (s.title || s.id)) || '';

  function stationName(id) {
    const line = (state.config && state.config.line) || [];
    const s = line.find((x) => x.id === id);
    return s ? stationTitle(s) : id || '';
  }

  function buildColumns() {
    const line = (state.config && Array.isArray(state.config.line) && state.config.line) || [];
    const key = JSON.stringify(line.map((s) => [s.id, s.kind, s.title]));
    if (key === board.key && board.cols.size) return;
    board.key = key;
    board.cols.clear();
    const root = $('board');
    const defs = line.map((s, i) => ({
      id: s.id, title: stationTitle(s), kind: s.kind, index: String(i + 1).padStart(2, '0'),
    }));
    defs.push({ id: DONE, title: 'Done', kind: 'shipped', index: '', end: 'done' });
    defs.push({ id: STOPPED, title: 'Stopped', kind: 'halted', index: '', end: 'stopped' });
    const frag = document.createDocumentFragment();
    for (const d of defs) {
      const headingId = 'col-h-' + board.cols.size;
      const count = el('span', { class: 'col-count', text: '0' });
      const stats = el('p', { class: 'col-stats' });
      const list = el('ul', { class: 'col-list' });
      const more = el('button', { class: 'col-more', attrs: { type: 'button' } });
      more.hidden = true;
      if (d.end) {
        more.addEventListener('click', () => {
          if (d.id === DONE) state.showAllDone = !state.showAllDone;
          else state.showAllStopped = !state.showAllStopped;
          renderBoard();
        });
      }
      const section = el('section', { class: 'col', dataset: { end: d.end || null }, attrs: { 'aria-labelledby': headingId } },
        el('header', { class: 'col-head' },
          el('p', { class: 'col-eyebrow' },
            d.index ? el('span', { class: 'col-index mono', text: d.index, attrs: { 'aria-hidden': 'true' } }) : null,
            el('span', { class: 'col-kind', text: d.kind })),
          el('h3', { text: d.title, attrs: { id: headingId, title: d.title } }),
          count, stats),
        list, more);
      board.cols.set(d.id, { def: d, section, count, stats, list, more });
      frag.append(section);
    }
    root.replaceChildren(frag);
    root.style.setProperty('--cols', String(defs.length));
    // Cards belong to the old lists; re-attach lazily on the next render.
    for (const c of board.cards.values()) c.li.remove();
  }

  function columnFor(order) {
    if (order.status === 'shipped') return DONE;
    if (order.status === 'failed' || order.status === 'cancelled') return STOPPED;
    if (order.station && board.cols.has(order.station)) return order.station;
    const first = board.cols.keys().next().value;
    return first === undefined ? DONE : first;
  }

  function makeCard(order) {
    const id = el('span', { class: 'card-id mono' });
    const rework = el('span', { class: 'card-rework' }, icon('loop'), el('span', { class: 'card-rework-n' }));
    const title = el('span', { class: 'card-title' });
    const status = el('span', { class: 'card-status' });
    const time = el('span', { class: 'card-time' });
    const btn = el('button', {
      class: 'card', attrs: { type: 'button' },
      on: { click: () => { location.hash = '#/orders/' + encodeURIComponent(order.id); } },
    }, el('span', { class: 'card-top' }, id, rework), title, el('span', { class: 'card-foot' }, status, time));
    const li = el('li', { class: 'card-item' }, btn);
    return { li, btn, id, rework, reworkN: rework.lastChild, title, status, time };
  }

  function updateCard(card, order) {
    const meta = statusMeta(order.status);
    card.btn.dataset.status = order.status;
    setText(card.id, order.id);
    setText(card.title, order.title);
    card.title.title = order.title || '';
    const rework = Number(order.reworkCount) || 0;
    card.rework.hidden = rework === 0;
    setText(card.reworkN, rework);
    card.rework.title = 'Reworked ' + plural(rework, 'time');
    setChip(card.status, meta);
    const stopped = order.status === 'failed' || order.status === 'cancelled';
    if (stopped && order.station) {
      delete card.time.dataset.ago;
      setText(card.time, 'at ' + stationName(order.station));
    } else {
      const ts = order.finishedAt || order.createdAt;
      card.time.dataset.ago = String(ts);
      setText(card.time, fmtAgo(ts));
    }
    card.time.title = (order.finishedAt ? 'Finished ' : 'Created ') + fmtDateTime(order.finishedAt || order.createdAt);
    card.btn.setAttribute('aria-label',
      order.id + ': ' + order.title + '. ' + meta.label +
      (stopped && order.station ? ' at ' + stationName(order.station) : '') +
      (rework ? '. Reworked ' + plural(rework, 'time') : '') + '. Open details.');
  }

  function renderBoard() {
    if (!state.config) return;
    buildColumns();
    const root = $('board');
    const animate = !reducedMotion.matches && document.visibilityState === 'visible' && state.loaded && board.cards.size > 0;

    // FLIP step 1: remember where every card is.
    const before = new Map();
    if (animate) for (const [id, c] of board.cards) if (c.li.isConnected) before.set(id, c.li.getBoundingClientRect());

    const buckets = new Map();
    for (const id of board.cols.keys()) buckets.set(id, []);
    for (const o of state.orders) buckets.get(columnFor(o)).push(o);

    const seen = new Set();
    for (const [colId, col] of board.cols) {
      let list = buckets.get(colId);
      const isEnd = Boolean(col.def.end);
      if (isEnd) list.sort((a, b) => (b.finishedAt || b.updatedAt || 0) - (a.finishedAt || a.updatedAt || 0));
      else list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
      const total = list.length;
      setText(col.count, total);
      col.count.setAttribute('aria-label', plural(total, 'order'));
      col.section.dataset.empty = total === 0 ? 'true' : 'false';

      if (isEnd) {
        const showAll = colId === DONE ? state.showAllDone : state.showAllStopped;
        col.more.hidden = total <= COLLAPSE_AT;
        if (total > COLLAPSE_AT) {
          setText(col.more, showAll ? 'Show fewer' : 'Show all ' + total);
          col.more.setAttribute('aria-expanded', String(showAll));
          if (!showAll) list = list.slice(0, COLLAPSE_AT);
        }
      }

      list.forEach((order, i) => {
        seen.add(order.id);
        let card = board.cards.get(order.id);
        const fresh = !card;
        if (fresh) {
          card = makeCard(order);
          board.cards.set(order.id, card);
        }
        updateCard(card, order);
        if (col.list.children[i] !== card.li) col.list.insertBefore(card.li, col.list.children[i] || null);
        if (fresh && animate) card.li.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
      });
    }
    for (const [id, card] of board.cards) {
      if (!seen.has(id)) {
        const hadFocus = card.btn === document.activeElement;
        card.li.remove();
        // Collapsed-away cards are kept out of the map so they are rebuilt on demand.
        board.cards.delete(id);
        if (hadFocus) root.focus({ preventScroll: true });
      }
    }

    renderStationStats(buckets);
    $('empty-hint').hidden = !(state.loaded && state.orders.length === 0);

    // FLIP step 2: animate from the old position to the new one.
    if (animate) {
      for (const [id, rect] of before) {
        const card = board.cards.get(id);
        if (!card || !card.li.isConnected) continue;
        const now = card.li.getBoundingClientRect();
        const dx = rect.left - now.left;
        const dy = rect.top - now.top;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
        card.li.animate(
          [{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'translate(0,0)' }],
          { duration: 260, easing: 'cubic-bezier(.2,.7,.2,1)' });
      }
    }
  }

  function renderStationStats(buckets) {
    const stats = new Map();
    const list = (state.metrics && Array.isArray(state.metrics.stations) && state.metrics.stations) || [];
    for (const s of list) stats.set(s.station, s);
    for (const [id, col] of board.cols) {
      if (col.def.end) {
        const list = buckets.get(id) || [];
        let text = '';
        if (id === DONE && list.length) {
          const first = list.filter((o) => !(Number(o.reworkCount) > 0)).length;
          text = first + ' clean · ' + (list.length - first) + ' reworked';
        } else if (list.length) {
          const failed = list.filter((o) => o.status === 'failed').length;
          text = failed + ' failed · ' + (list.length - failed) + ' cancelled';
        }
        setText(col.stats, text);
        col.stats.title = text;
        continue;
      }
      const s = stats.get(id);
      const pass = s ? Number(s.pass) || 0 : 0;
      const fail = s ? Number(s.fail) || 0 : 0;
      if (col.stats.dataset.key !== pass + '/' + fail) {
        col.stats.dataset.key = pass + '/' + fail;
        col.stats.replaceChildren(
          el('span', { class: 'stat-pass', text: pass + ' pass' }),
          el('span', { attrs: { 'aria-hidden': 'true' }, text: ' · ' }),
          el('span', { class: fail > 0 ? 'stat-fail' : 'stat-zero', text: fail + ' fail' }));
      }
      col.stats.title = s && s.avgMs != null ? 'Average run ' + fmtDuration(s.avgMs) + ' over ' + plural(Number(s.runs) || 0, 'run') : '';
    }
  }

  // ----------------------------------------------------------------- drawer

  const drawerEl = $('drawer');
  const TABS = ['timeline', 'diff', 'events'];
  const timelineNodes = new Map(); // run id -> nodes
  let detailSeq = 0;
  let diffSeq = 0;

  function parseHash() {
    const m = /^#\/orders\/([^/?#]+)$/.exec(location.hash);
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return null;
    }
  }

  function syncRoute() {
    const id = parseHash();
    if (id) openDrawer(id);
    else closeDrawer();
  }

  function openDrawer(id) {
    if (state.drawer && state.drawer.id === id) {
      if (!drawerEl.open) drawerEl.showModal();
      return;
    }
    const newDialog = $('new-dialog');
    if (newDialog.open) newDialog.close();
    state.drawer = {
      id, detail: null, error: null, tab: 'timeline', diff: null, diffLoaded: false, diffError: null,
      confirmCancel: false, busy: false, actionsKey: '', eventsKey: '', diffKey: null,
    };
    timelineNodes.clear();
    $('timeline').replaceChildren();
    $('events').replaceChildren();
    $('diff').replaceChildren();
    $('drawer-actions').replaceChildren();
    $('drawer-feedback').open = false;
    selectTab('timeline', false);
    renderDrawer();
    if (!drawerEl.open) drawerEl.showModal();
    $('drawer-body').scrollTop = 0;
    document.documentElement.classList.add('modal-open');
    loadDetail();
  }

  function closeDrawer() {
    const prev = state.drawer;
    state.drawer = null;
    detailSeq++;
    diffSeq++;
    if (drawerEl.open) drawerEl.close();
    if (!$('new-dialog').open) document.documentElement.classList.remove('modal-open');
    if (prev) {
      const card = board.cards.get(prev.id);
      if (card && card.btn.isConnected) card.btn.focus({ preventScroll: true });
    }
  }

  // Esc and programmatic close both land here; keep the URL in step.
  drawerEl.addEventListener('close', () => {
    if (parseHash()) location.hash = '#/';
    else if (state.drawer) closeDrawer();
  });
  $('drawer-close').addEventListener('click', () => { location.hash = '#/'; });
  drawerEl.addEventListener('mousedown', (e) => {
    if (e.target !== drawerEl) return;
    const r = drawerEl.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) location.hash = '#/';
  });

  async function loadDetail() {
    const d = state.drawer;
    if (!d) return;
    const seq = ++detailSeq;
    try {
      const detail = await api('/api/orders/' + encodeURIComponent(d.id));
      if (seq !== detailSeq || state.drawer !== d) return;
      if (!detail || !detail.order) throw new Error('The server returned an unexpected response.');
      d.detail = {
        order: detail.order,
        runs: Array.isArray(detail.runs) ? detail.runs : [],
        events: Array.isArray(detail.events) ? detail.events : [],
      };
      d.error = null;
    } catch (err) {
      if (seq !== detailSeq || state.drawer !== d) return;
      d.error = err.status === 404 ? 'Work order ' + d.id + ' was not found.' : err.message;
      d.notFound = err.status === 404;
    }
    renderDrawer();
  }

  function fact(label, valueNode) {
    return el('div', { class: 'fact' }, el('dt', { text: label }), el('dd', null, valueNode));
  }

  function renderDrawer() {
    const d = state.drawer;
    if (!d) return;
    const order = (d.detail && d.detail.order) || state.orders.find((o) => o.id === d.id) || null;

    setText($('drawer-id'), d.id);
    const err = $('drawer-error');
    const messages = [];
    if (d.error) messages.push(d.error);
    if (order && order.error) messages.push(order.error);
    err.hidden = messages.length === 0;
    setText(err, messages.join('\n'));

    if (!order) {
      setText($('drawer-title'), d.notFound ? 'Order not found' : 'Loading…');
      $('drawer-status').replaceChildren();
      delete $('drawer-status').dataset.chipKey;
      $('drawer-facts').replaceChildren();
      $('drawer-body').dataset.empty = 'true';
      return;
    }
    $('drawer-body').dataset.empty = 'false';

    setText($('drawer-title'), order.title);
    setChip($('drawer-status'), statusMeta(order.status));

    // Facts
    const cfg = state.config;
    const factsKey = [order.status, order.station, order.reworkCount, order.costUsd, order.commit, order.branch, order.createdAt, order.finishedAt, cfg && cfg.maxRework].join('|');
    const facts = $('drawer-facts');
    if (facts.dataset.key !== factsKey) {
      facts.dataset.key = factsKey;
      const items = [];
      if (order.status !== 'shipped') items.push(fact('Station', el('span', { text: order.station ? stationName(order.station) : '–' })));
      items.push(fact('Rework', el('span', { text: (Number(order.reworkCount) || 0) + (cfg ? ' of ' + cfg.maxRework : '') })));
      items.push(fact('Cost', el('span', { text: fmtCost(order.costUsd) })));
      items.push(fact('Created', el('span', { text: fmtAgo(order.createdAt), dataset: { ago: order.createdAt }, attrs: { title: fmtDateTime(order.createdAt) } })));
      if (order.finishedAt) items.push(fact('Cycle time', el('span', { text: fmtDuration(order.finishedAt - order.createdAt) })));
      if (order.branch) items.push(fact('Branch', el('span', { class: 'mono', text: order.branch })));
      if (order.commit) items.push(fact('Commit', el('span', { class: 'mono', text: String(order.commit).slice(0, 10), attrs: { title: order.commit } })));
      facts.replaceChildren(...items);
    }

    renderStepper(order);
    renderActions(order);

    setText($('drawer-request'), order.request);
    const fb = $('drawer-feedback');
    const active = order.status === 'queued' || order.status === 'running' || order.status === 'awaiting_human';
    fb.hidden = !(order.feedback && (active || order.status === 'failed'));
    if (!fb.hidden) setText($('drawer-feedback-text'), order.feedback);

    if (d.detail) {
      renderTimeline(d.detail.runs, order);
      renderEvents(d.detail.events);
    }
  }

  function renderStepper(order) {
    const line = (state.config && state.config.line) || [];
    const d = state.drawer;
    const runs = (d.detail && d.detail.runs) || [];
    const latest = new Map();
    for (const r of runs) latest.set(r.station, r);
    const cur = line.findIndex((s) => s.id === order.station);
    const steps = line.map((s, i) => {
      let st = 'pending';
      if (order.status === 'shipped') st = 'pass';
      else if (i === cur) {
        st = { running: 'running', queued: 'queued', awaiting_human: 'waiting', failed: 'fail', cancelled: 'cancelled' }[order.status] || 'pending';
      } else if (cur === -1 || i < cur) {
        const r = latest.get(s.id);
        if (r && r.outcome === 'pass') st = 'pass';
        else if (r && (r.outcome === 'fail' || r.outcome === 'error')) st = 'fail';
      }
      return { s, st, current: i === cur && order.status !== 'shipped' };
    });
    const host = $('drawer-stepper');
    const key = steps.map((x) => x.s.id + ':' + x.st + ':' + stationTitle(x.s)).join('|');
    if (host.dataset.key === key) return;
    host.dataset.key = key;
    const META = {
      pass: { icon: 'check', label: 'passed' },
      fail: { icon: 'x', label: 'failed' },
      running: { icon: 'spinner', label: 'running' },
      queued: { icon: 'clock', label: 'queued' },
      waiting: { icon: 'alert', label: 'needs approval' },
      cancelled: { icon: 'slash', label: 'cancelled' },
      pending: { icon: 'dot', label: 'not reached' },
    };
    host.replaceChildren(...steps.map(({ s, st, current }) =>
      el('li', { class: 'step', dataset: { state: st }, attrs: { 'aria-current': current ? 'step' : null } },
        icon(META[st].icon),
        el('span', { class: 'step-name', text: stationTitle(s) }),
        el('span', { class: 'visually-hidden', text: ' (' + META[st].label + ')' }))));
  }

  // --- actions

  async function act(path, body, okMessage) {
    const d = state.drawer;
    if (!d || d.busy) return;
    d.busy = true;
    const focusKey = actionFocusKey();
    for (const b of $('drawer-actions').querySelectorAll('button, select, textarea')) b.disabled = true;
    try {
      const order = await api('/api/orders/' + encodeURIComponent(d.id) + path, { body: body || {} });
      if (order && order.id) {
        const i = state.orders.findIndex((o) => o.id === order.id);
        if (i >= 0) state.orders[i] = order;
        if (state.drawer === d && d.detail) d.detail.order = order;
      }
      toast(okMessage, 'ok');
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      d.busy = false;
      d.confirmCancel = false;
      d.actionsKey = '';
      if (state.drawer === d) {
        renderBoard();
        renderDrawer();
        restoreActionFocus(focusKey);
      }
      refresh({ detail: true });
    }
  }

  // Which action control has keyboard focus ('' when focus is elsewhere).
  function actionFocusKey() {
    const a = document.activeElement;
    if (!a || !$('drawer-actions').contains(a)) return '';
    return a.dataset.act || 'other';
  }

  // After the action block was rebuilt: put focus back on the same control if
  // it still exists. Otherwise on something neutral — never on a different
  // action button, which the user did not choose and might activate by
  // pressing Enter just as the order changes state.
  function restoreActionFocus(key) {
    const host = $('drawer-actions');
    if (!key || host.contains(document.activeElement)) return;
    const same = host.querySelector('[data-act="' + key + '"]:not([disabled])');
    (same || $('drawer-close')).focus();
  }

  function renderActions(order) {
    const d = state.drawer;
    const host = $('drawer-actions');
    const line = (state.config && state.config.line) || [];
    const maxRework = state.config && Number.isFinite(state.config.maxRework) ? state.config.maxRework : 0;
    const key = [order.status, order.station, d.confirmCancel, order.reworkCount, maxRework,
      line.map((s) => s.id + '>' + (s.reworkTo || '')).join(',')].join('|');
    if (d.actionsKey === key || d.busy) return;
    d.actionsKey = key;
    const focusKey = actionFocusKey();
    const here = line.find((s) => s.id === order.station);
    const nodes = [];
    const active = order.status === 'queued' || order.status === 'running' || order.status === 'awaiting_human';

    if (order.status === 'awaiting_human') {
      // A rejection only loops back while the station has a rework target and
      // the order has budget left; otherwise it fails the order. Say which.
      const reworkTo = here && here.reworkTo ? here.reworkTo : null;
      const canRework = reworkTo !== null && order.reworkCount < maxRework;
      const hintText = canRework
        ? 'Required to reject. The note is sent back to ' + stationName(reworkTo) + ' as feedback (rework ' +
          (order.reworkCount + 1) + ' of ' + maxRework + ').'
        : 'Required to reject. Rejecting fails this order: ' +
          (reworkTo === null
            ? 'this station has no rework station to send it back to.'
            : 'its rework budget is used up (' + order.reworkCount + ' of ' + maxRework + ').') +
          ' You can retry a failed order from any station.';
      const note = el('textarea', { attrs: { id: 'decision-note', rows: 3, 'aria-describedby': 'decision-hint', 'data-act': 'note' } });
      const hint = el('p', { class: 'hint', attrs: { id: 'decision-hint' }, text: hintText });
      const approve = el('button', { class: 'btn btn-primary', text: 'Approve', attrs: { type: 'button', 'data-act': 'approve' } });
      const reject = el('button', { class: 'btn btn-danger', text: canRework ? 'Reject' : 'Reject and fail order', attrs: { type: 'button', 'data-act': 'reject' } });
      approve.addEventListener('click', () => {
        const text = note.value.trim();
        act('/decision', text ? { approve: true, note: text } : { approve: true }, 'Approved ' + order.id);
      });
      reject.addEventListener('click', () => {
        const text = note.value.trim();
        if (!text) {
          note.setAttribute('aria-invalid', 'true');
          hint.classList.add('hint-bad');
          note.focus();
          return;
        }
        act('/decision', { approve: false, note: text }, 'Rejected ' + order.id);
      });
      note.addEventListener('input', () => {
        note.removeAttribute('aria-invalid');
        hint.classList.remove('hint-bad');
      });
      nodes.push(el('div', { class: 'decision' },
        el('p', { class: 'actions-title', text: 'This order is waiting for your decision at ' + stationName(order.station) + '.' }),
        el('label', { text: 'Note', attrs: { for: 'decision-note' } }), note, hint,
        el('div', { class: 'btn-row' }, approve, reject)));
    }

    if (order.status === 'failed' || order.status === 'cancelled') {
      const select = el('select', { attrs: { id: 'retry-from', 'data-act': 'retry-from' } });
      // An order a human rejected resumes where the note should be acted on,
      // not at the approval it just failed.
      const rejected = order.status === 'failed' && here && here.kind === 'human' && here.reworkTo
        && line.some((s) => s.id === here.reworkTo);
      const resumeAt = rejected ? here.reworkTo : order.station;
      for (const s of line) {
        const opt = el('option', { text: stationTitle(s), attrs: { value: s.id } });
        if (s.id === resumeAt) opt.selected = true;
        select.append(opt);
      }
      const retry = el('button', { class: 'btn btn-primary', text: 'Retry', attrs: { type: 'button', 'aria-describedby': 'retry-hint', 'data-act': 'retry' } });
      retry.addEventListener('click', () => {
        const from = select.value;
        act('/retry', from && from !== order.station ? { fromStation: from } : {}, 'Re-queued ' + order.id);
      });
      nodes.push(el('div', { class: 'retry' },
        el('div', { class: 'retry-row' },
          el('label', { text: 'Resume at', attrs: { for: 'retry-from' } }), select, retry),
        el('p', { class: 'hint', attrs: { id: 'retry-hint' }, text: 'Retrying re-queues the order with a fresh rework budget.' })));
    }

    if (active) {
      if (d.confirmCancel) {
        const yes = el('button', { class: 'btn btn-danger', text: 'Yes, cancel order', attrs: { type: 'button', 'data-act': 'cancel-yes' } });
        const no = el('button', { class: 'btn', text: 'Keep it', attrs: { type: 'button', 'data-act': 'cancel-no' } });
        yes.addEventListener('click', () => act('/cancel', {}, 'Cancelled ' + order.id));
        no.addEventListener('click', () => { d.confirmCancel = false; renderDrawer(); $('drawer-actions').querySelector('[data-cancel]')?.focus(); });
        nodes.push(el('div', { class: 'confirm', attrs: { role: 'group', 'aria-label': 'Confirm cancel' } },
          el('p', { text: 'Cancel this order? Any in-flight run is aborted. The workspace is kept and you can retry later.' }),
          el('div', { class: 'btn-row' }, yes, no)));
      } else {
        const cancel = el('button', { class: 'btn', text: 'Cancel order', attrs: { type: 'button', 'data-cancel': '', 'data-act': 'cancel' } });
        // Focus moves to the confirm button only here, in answer to the click.
        cancel.addEventListener('click', () => { d.confirmCancel = true; renderDrawer(); $('drawer-actions').querySelector('[data-act="cancel-yes"]')?.focus(); });
        nodes.push(el('div', { class: 'btn-row' }, cancel));
      }
    }

    host.hidden = nodes.length === 0;
    host.replaceChildren(...nodes);
    restoreActionFocus(focusKey);
  }

  // --- timeline

  const MAX_OUTPUT_CHARS = 200 * 1024;

  function makeRunNode(run) {
    const station = el('span', { class: 'run-station' });
    const attempt = el('span', { class: 'run-attempt' });
    const outcome = el('span', { class: 'run-outcome' });
    const dur = el('span', { class: 'run-dur mono' });
    const cost = el('span', { class: 'run-cost mono' });
    const summary = el('p', { class: 'run-summary' });
    const log = el('p', { class: 'run-log mono' });
    const pre = el('pre', { class: 'output', attrs: { tabindex: '0' } });
    const sumLabel = el('summary');
    const details = el('details', { class: 'run-output' }, sumLabel, pre);
    const node = { run, station, attempt, outcome, dur, cost, summary, log, pre, sumLabel, details, shown: null };
    details.addEventListener('toggle', () => fillOutput(node));
    node.li = el('li', { class: 'run' },
      el('span', { class: 'run-rail', attrs: { 'aria-hidden': 'true' } }),
      el('div', { class: 'run-main' },
        el('div', { class: 'run-head' }, station, attempt, outcome, el('span', { class: 'run-meta' }, dur, cost)),
        summary, log, details));
    return node;
  }

  function fillOutput(node) {
    if (!node.details.open) return;
    const out = node.run.output || '';
    if (node.shown === out) return;
    node.shown = out;
    node.pre.textContent = out.length > MAX_OUTPUT_CHARS
      ? '[showing the last ' + fmtBytes(MAX_OUTPUT_CHARS) + ' of ' + fmtBytes(out.length) + ']\n' + out.slice(-MAX_OUTPUT_CHARS)
      : out;
  }

  function renderTimeline(runs, order) {
    const host = $('timeline');
    const ids = new Set();
    runs.forEach((run, i) => {
      ids.add(run.id);
      let node = timelineNodes.get(run.id);
      if (!node) {
        node = makeRunNode(run);
        timelineNodes.set(run.id, node);
      }
      node.run = run;
      const running = run.outcome == null;
      const waiting = running && order.status === 'awaiting_human' && order.station === run.station;
      const interrupted = running && !waiting && order.status !== 'running';
      const meta = waiting ? OUTCOME.waiting : running ? (interrupted ? { label: 'Not finished', tone: 'idle', icon: 'dot' } : OUTCOME.running) : OUTCOME[run.outcome] || UNKNOWN;
      node.li.dataset.tone = meta.tone;
      setText(node.station, stationName(run.station));
      setText(node.attempt, 'Attempt ' + run.attempt);
      setChip(node.outcome, meta);
      if (running && !interrupted) {
        node.dur.dataset.since = String(run.startedAt);
        setText(node.dur, fmtDuration(Date.now() - run.startedAt));
      } else {
        delete node.dur.dataset.since;
        setText(node.dur, run.finishedAt != null ? fmtDuration(run.finishedAt - run.startedAt) : '–');
      }
      node.dur.title = 'Started ' + fmtDateTime(run.startedAt);
      node.cost.hidden = !(run.costUsd > 0);
      setText(node.cost, fmtCost(run.costUsd));
      node.summary.hidden = !run.summary;
      setText(node.summary, run.summary || '');
      const live = running && !waiting && !interrupted ? state.liveLog.get(order.id) : null;
      node.log.hidden = !live;
      setText(node.log, live || '');
      const out = run.output || '';
      node.details.hidden = out.length === 0;
      setText(node.sumLabel, 'Output (' + fmtBytes(out.length) + ')');
      fillOutput(node);
      if (host.children[i] !== node.li) host.insertBefore(node.li, host.children[i] || null);
    });
    for (const [id, node] of timelineNodes) {
      if (!ids.has(id)) {
        node.li.remove();
        timelineNodes.delete(id);
      }
    }
    $('timeline-empty').hidden = runs.length > 0;
    setText($('count-timeline'), runs.length || '');
  }

  // --- events

  const MAX_EVENTS = 500;

  function describeEvent(data) {
    if (!data || typeof data !== 'object') return '';
    const parts = [];
    for (const [k, v] of Object.entries(data)) {
      if (v == null || typeof v === 'object') continue;
      let s = String(v).replace(/\s+/g, ' ').trim();
      if (!s) continue;
      if (s.length > 140) s = s.slice(0, 139) + '…';
      parts.push(k + '=' + s);
    }
    return parts.join('  ');
  }

  function renderEvents(events) {
    const d = state.drawer;
    const showLogs = $('events-logs').checked;
    const filtered = showLogs ? events : events.filter((e) => e.type !== 'station.log');
    const last = filtered.length ? filtered[filtered.length - 1].id : 0;
    const key = filtered.length + ':' + last + ':' + showLogs;
    setText($('count-events'), filtered.length || '');
    if (d.eventsKey === key) return;
    d.eventsKey = key;
    const shown = filtered.slice(-MAX_EVENTS).reverse(); // newest first
    const frag = document.createDocumentFragment();
    for (const e of shown) {
      const tone = /failed|error/.test(e.type) ? 'bad' : /shipped/.test(e.type) ? 'ok' : /rework|awaiting|cancel/.test(e.type) ? 'warn' : '';
      frag.append(el('li', { class: 'event', dataset: { tone: tone || null } },
        el('time', { class: 'mono event-time', text: fmtClock(e.ts), attrs: { datetime: new Date(e.ts).toISOString(), title: fmtDateTime(e.ts) } }),
        el('span', { class: 'mono event-type', text: e.type }),
        el('span', { class: 'mono event-data', text: describeEvent(e.data) })));
    }
    if (filtered.length > MAX_EVENTS) {
      frag.append(el('li', { class: 'event event-note', text: 'Showing the latest ' + MAX_EVENTS + ' of ' + filtered.length + ' events.' }));
    }
    $('events').replaceChildren(frag);
    $('events-empty').hidden = filtered.length > 0;
  }

  $('events-logs').addEventListener('change', () => {
    if (state.drawer && state.drawer.detail) renderEvents(state.drawer.detail.events);
  });

  // --- diff

  const MAX_DIFF_LINES = 5000;

  async function loadDiff() {
    const d = state.drawer;
    if (!d) return;
    const seq = ++diffSeq;
    $('diff-refresh').disabled = true;
    try {
      const res = await api('/api/orders/' + encodeURIComponent(d.id) + '/diff');
      if (seq !== diffSeq || state.drawer !== d) return;
      d.diff = res && typeof res.diff === 'string' ? res.diff : '';
      d.diffError = null;
    } catch (err) {
      if (seq !== diffSeq || state.drawer !== d) return;
      d.diffError = err.message;
    } finally {
      if (seq === diffSeq) $('diff-refresh').disabled = false;
    }
    d.diffLoaded = true;
    renderDiff();
  }

  function renderDiff() {
    const d = state.drawer;
    if (!d) return;
    const host = $('diff');
    const empty = $('diff-empty');
    const stats = $('diff-stats');
    if (!d.diffLoaded) {
      host.hidden = true;
      empty.hidden = false;
      setText(empty, 'Loading diff…');
      setText(stats, '');
      return;
    }
    if (d.diffError && d.diff == null) {
      host.hidden = true;
      empty.hidden = false;
      setText(empty, 'Could not load the diff: ' + d.diffError);
      setText(stats, '');
      return;
    }
    const text = d.diff || '';
    if (d.diffKey === text) return;
    d.diffKey = text;
    if (!text.trim()) {
      host.hidden = true;
      host.replaceChildren();
      empty.hidden = false;
      setText(empty, 'No changes on the order branch yet.');
      setText(stats, '');
      return;
    }
    const lines = text.replace(/\n$/, '').split('\n');
    let files = 0;
    let adds = 0;
    let dels = 0;
    let inHunk = false;
    const inner = el('div', { class: 'diff-inner' });
    lines.forEach((line, i) => {
      let t = 'ctx';
      if (line.startsWith('diff --git ')) {
        t = 'file';
        files++;
        inHunk = false;
      } else if (line.startsWith('@@')) {
        t = 'hunk';
        inHunk = true;
      } else if (!inHunk) {
        t = 'meta';
      } else if (line.startsWith('+')) {
        t = 'add';
        adds++;
      } else if (line.startsWith('-')) {
        t = 'del';
        dels++;
      } else if (line.startsWith('\\')) {
        t = 'meta';
      }
      if (i < MAX_DIFF_LINES) inner.append(el('div', { class: 'dl', dataset: { t }, text: line === '' ? ' ' : line }));
    });
    if (lines.length > MAX_DIFF_LINES) {
      inner.append(el('div', { class: 'dl', dataset: { t: 'meta' }, text: '… ' + (lines.length - MAX_DIFF_LINES) + ' more lines not shown' }));
    }
    host.replaceChildren(inner);
    host.hidden = false;
    empty.hidden = true;
    stats.replaceChildren(
      el('span', { text: plural(files, 'file') + ' changed' }),
      el('span', { class: 'diff-add mono', text: '+' + adds, attrs: { 'aria-label': plural(adds, 'addition') } }),
      el('span', { class: 'diff-del mono', text: '−' + dels, attrs: { 'aria-label': plural(dels, 'deletion') } }));
  }

  $('diff-refresh').addEventListener('click', loadDiff);

  // --- tabs

  function selectTab(name, focus) {
    if (state.drawer) state.drawer.tab = name;
    for (const t of TABS) {
      const tab = $('tab-' + t);
      const on = t === name;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      $('panel-' + t).hidden = !on;
      if (on && focus) tab.focus();
    }
    if (name === 'diff' && state.drawer) {
      renderDiff();
      loadDiff();
    }
  }

  for (const t of TABS) {
    const tab = $('tab-' + t);
    tab.addEventListener('click', () => selectTab(t, false));
    tab.addEventListener('keydown', (e) => {
      const i = TABS.indexOf(t);
      let next = null;
      if (e.key === 'ArrowRight') next = TABS[(i + 1) % TABS.length];
      else if (e.key === 'ArrowLeft') next = TABS[(i + TABS.length - 1) % TABS.length];
      else if (e.key === 'Home') next = TABS[0];
      else if (e.key === 'End') next = TABS[TABS.length - 1];
      if (next) {
        e.preventDefault();
        selectTab(next, true);
      }
    });
  }

  // ------------------------------------------------------- new order dialog

  const newDialog = $('new-dialog');
  const newForm = $('new-form');
  let newBusy = false;

  function openNewDialog() {
    if (newDialog.open) return;
    $('new-error').hidden = true;
    // A validation mark left from the last time the dialog was open has no message any more.
    $('new-order-title').removeAttribute('aria-invalid');
    $('new-order-request').removeAttribute('aria-invalid');
    newDialog.showModal();
    document.documentElement.classList.add('modal-open');
    $('new-order-title').focus();
  }

  function fieldError(input, message) {
    input.setAttribute('aria-invalid', 'true');
    const box = $('new-error');
    box.hidden = false;
    setText(box, message);
    input.focus();
  }

  async function submitNewOrder() {
    if (newBusy) return;
    const titleEl = $('new-order-title');
    const requestEl = $('new-order-request');
    titleEl.removeAttribute('aria-invalid');
    requestEl.removeAttribute('aria-invalid');
    const title = titleEl.value.trim();
    const request = requestEl.value.trim();
    if (!title) return fieldError(titleEl, 'Give the order a title.');
    if (!request) return fieldError(requestEl, 'Describe what should be built or changed.');
    newBusy = true;
    const submit = $('new-submit');
    submit.disabled = true;
    setText(submit, 'Submitting…');
    try {
      const order = await api('/api/orders', { body: { title, request } });
      newForm.reset();
      newDialog.close();
      if (order && order.id) {
        if (!state.orders.some((o) => o.id === order.id)) state.orders.unshift(order);
        renderBoard();
        toast('Queued ' + order.id, 'ok');
        const card = board.cards.get(order.id);
        if (card) card.btn.focus();
      }
      refresh();
    } catch (err) {
      const box = $('new-error');
      box.hidden = false;
      setText(box, err.message);
    } finally {
      newBusy = false;
      submit.disabled = false;
      setText(submit, 'Submit order');
    }
  }

  $('new-order-btn').addEventListener('click', openNewDialog);
  $('new-close').addEventListener('click', () => newDialog.close());
  $('new-cancel').addEventListener('click', () => newDialog.close());
  newDialog.addEventListener('close', () => {
    if (!drawerEl.open) document.documentElement.classList.remove('modal-open');
  });
  newDialog.addEventListener('mousedown', (e) => {
    if (e.target !== newDialog) return;
    const r = newDialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) newDialog.close();
  });
  newForm.addEventListener('submit', (e) => {
    e.preventDefault();
    submitNewOrder();
  });
  newForm.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submitNewOrder();
    }
  });
  for (const id of ['new-order-title', 'new-order-request']) {
    $(id).addEventListener('input', (e) => {
      e.target.removeAttribute('aria-invalid');
      $('new-error').hidden = true;
    });
  }

  // ------------------------------------------------------------ data + live

  let refreshing = false;
  let pending = null; // { detail: boolean } queued while a refresh is in flight or debounced
  let debounceTimer;
  let firstQueuedAt = 0;

  /** Debounced: coalesce bursts of events, but never wait longer than 1 s. */
  function scheduleRefresh(opts) {
    pending = { detail: Boolean((pending && pending.detail) || (opts && opts.detail)) };
    const now = Date.now();
    if (!firstQueuedAt) firstQueuedAt = now;
    clearTimeout(debounceTimer);
    const wait = Math.max(0, Math.min(150, firstQueuedAt + 1000 - now));
    debounceTimer = setTimeout(flushRefresh, wait);
  }

  function flushRefresh() {
    firstQueuedAt = 0;
    if (refreshing || !pending) return;
    const opts = pending;
    pending = null;
    refresh(opts);
  }

  async function refresh(opts) {
    if (refreshing) {
      pending = { detail: Boolean((pending && pending.detail) || (opts && opts.detail)) };
      return;
    }
    refreshing = true;
    const wantDetail = Boolean(opts && opts.detail) && state.drawer;
    try {
      const [factory, orders] = await Promise.all([api('/api/factory'), api('/api/orders')]);
      if (factory && factory.config) state.config = factory.config;
      if (factory && factory.metrics) state.metrics = factory.metrics;
      if (Array.isArray(orders)) state.orders = orders;
      state.loaded = true;
      $('load-error').hidden = true;
      renderHeader();
      renderMetrics();
      renderBoard();
      if (state.drawer) renderDrawer();
    } catch (err) {
      if (!state.loaded) {
        $('load-error').hidden = false;
        setText($('load-error-text'), err.message);
      }
    } finally {
      refreshing = false;
    }
    if (wantDetail && state.drawer) {
      loadDetail();
      if (state.drawer.tab === 'diff') loadDiff();
    }
    if (pending) scheduleRefresh(pending);
  }

  $('load-retry').addEventListener('click', () => refresh({ detail: true }));

  let source = null;
  let retryDelay = 1000;
  let retryTimer = 0;

  function logLine(data) {
    if (!data || typeof data !== 'object') return null;
    for (const k of ['line', 'text', 'message', 'log']) {
      if (typeof data[k] === 'string' && data[k].trim()) {
        const s = data[k].trim().split('\n').pop();
        return s.length > 300 ? s.slice(0, 299) + '…' : s;
      }
    }
    return null;
  }

  function onEvent(msg) {
    let e;
    try {
      e = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (!e || typeof e !== 'object' || typeof e.type !== 'string') return;
    const forDrawer = Boolean(state.drawer && e.orderId && e.orderId === state.drawer.id);
    if (e.type === 'station.log') {
      // High-volume: show the latest line in place instead of refetching.
      const line = logLine(e.data);
      if (line && e.orderId) {
        state.liveLog.set(e.orderId, line);
        if (forDrawer && state.drawer.detail) {
          state.drawer.detail.events.push(e);
          renderTimeline(state.drawer.detail.runs, state.drawer.detail.order);
          if ($('events-logs').checked) renderEvents(state.drawer.detail.events);
        }
      }
      return;
    }
    if (e.orderId && e.type !== 'station.started') state.liveLog.delete(e.orderId);
    scheduleRefresh({ detail: forDrawer });
  }

  function connect() {
    clearTimeout(retryTimer);
    if (source) source.close();
    if (typeof EventSource !== 'function') {
      setConn('offline');
      return;
    }
    const es = new EventSource('/api/stream');
    source = es;
    es.onopen = () => {
      if (source !== es) return;
      const wasLive = state.conn === 'live';
      retryDelay = 1000;
      setConn('live');
      // Anything may have changed while disconnected.
      if (!wasLive) refresh({ detail: true });
    };
    es.onmessage = (msg) => {
      if (source === es) onEvent(msg);
    };
    es.onerror = () => {
      if (source !== es) return;
      setConn(navigator.onLine === false ? 'offline' : 'reconnecting');
      // The browser retries by itself unless the stream was closed for good
      // (e.g. an HTTP error status); then reconnect by hand with backoff.
      if (es.readyState === EventSource.CLOSED) {
        retryTimer = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15000);
      }
    };
  }

  // Safety net: poll while the stream is down, and tick relative times.
  setInterval(() => {
    if (state.conn !== 'live' && document.visibilityState === 'visible') refresh({ detail: true });
  }, 5000);

  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    for (const n of document.querySelectorAll('[data-since]')) setText(n, fmtDuration(now - Number(n.dataset.since)));
  }, 1000);
  setInterval(() => {
    for (const n of document.querySelectorAll('[data-ago]')) setText(n, fmtAgo(Number(n.dataset.ago)));
  }, 20000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh({ detail: true });
  });
  window.addEventListener('online', connect);
  window.addEventListener('hashchange', syncRoute);

  // ------------------------------------------------------------------- boot

  refresh().then(syncRoute);
  connect();
})();
