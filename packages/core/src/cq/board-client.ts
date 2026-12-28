import type { BoardData } from './board-html.mjs';

type Labels = BoardData['text'];
type Question = BoardData['questions'][number];
type Status = keyof Labels['status'];
type Term = BoardData['terms'][number];
type Concept = BoardData['concepts']['nodes'][number];
type Relation = BoardData['concepts']['relations'][number];
type Candidate = NonNullable<BoardData['publicMatches']>['matches'][string][number];
type Changes = NonNullable<BoardData['changes']>;

export interface BoardOptions {
  remember?: boolean;
  embed?: boolean;
}

type Child = Node | string | number | false | null | undefined;
type Attributes = Record<string, string | boolean | EventListener | null | undefined>;

// 질문 보드를 그린다. 데이터의 글은 모두 textContent로 넣는다.
// 두 곳에서 쓴다: 파일 하나짜리 보드(board-html.mjs가 이 파일의 글을 HTML 안에 넣는다)와 사이트 화면(이 함수를 불러 페이지 안에 그린다).
// 그래서 바깥 문서를 건드리지 않고 넘겨받은 root 안에서만 찾고 그린다. root는 보통의 요소나 그림자 뿌리(shadow root) 안의 요소다.
//   options.remember  고른 탭과 거르기를 주소의 # 뒤에 남긴다 (파일 하나짜리 보드에서만)
//   options.embed     다른 페이지 안에 넣는다: 바깥 여백과 꼬리말을 뺀다
export function renderBoard(root: Element, D: BoardData, options?: BoardOptions) {
  const settings = options || {};
  var T = D.text;
  root.classList.add('axb');
  if (settings.embed) root.classList.add('embed');
  var fill = function (s: string, vars: Record<string, string | number | undefined>) { return s.replace(/\{(\w+)\}/g, function (_, k: string) { return String(vars[k] ?? ''); }); };

  function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attributes | null, ...children: (Child | Child[] | Child[][])[]) {
    var el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = String(value);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children) {
      for (const x of Array.isArray(child) ? child : [child]) {
        if (x != null && x !== false) el.append(typeof x === 'object' && 'nodeType' in x ? x : document.createTextNode(String(x)));
      }
    }
    return el;
  }
  // 용어 꼬리표의 줄. 이름이 번호뿐이면(OBO 계열 등) 라벨로 보여 주고, 같은 것은 한 번만, 많으면 앞의 것만 보인다.
  var readable = function (n: string) { var t = termBy[n]; return t && t.label && /\d{4,}$/.test(n) ? t.label : n; };
  var CHIP_LIMIT = 24;
  var chips = function (names: string[], cls?: string) {
    var seen: Record<string, number> = {}, uniq = names.filter(function (n) { if (seen[n]) return false; seen[n] = 1; return true; });
    var shownNames = uniq.slice(0, CHIP_LIMIT);
    return h('div', { class: 'terms' }, shownNames.map(function (n) { return h('span', { class: 'term ' + (cls || ''), title: n }, readable(n)); }),
      uniq.length > CHIP_LIMIT ? h('span', { class: 'small muted' }, ' +' + (uniq.length - CHIP_LIMIT)) : null);
  };
  var termBy: Record<string, Term> = {};
  D.terms.forEach(function (t) { termBy[t.name] = t; });
  // 질문을 가리킬 때 쓰는 글: 질문 문장이 있으면 그것을, 없으면 짧은 제목을 쓴다.
  var sentence = function (q: Question) { return q.question || q.title || q.id; };
  var shown = function (t: Term) { return t.label && t.label !== t.name ? t.label + ' (' + t.name + ')' : t.name; };

  var hasArea = D.questions.some(function (q) { return q.area.length; });
  var hasAsker = D.questions.some(function (q) { return q.askedBy && q.askedBy.length; });
  var state = { tab: 'questions', status: 'all', search: '', group: hasAsker ? 'asker' : 'layer', map: hasArea ? 'area' : hasAsker ? 'asker' : 'layer', open: '', concept: '' };
  // 묶는 기준 하나에 대해, 질문이 속한 묶음의 이름들.
  function lookup(labels: Record<string, string>, key: string) { return labels[key]; }
  function keysOf(q: Question, by: string): string[] {
    if (by === 'area') return q.area.length ? q.area : [T.noArea];
    if (by === 'asker') {
      if (!q.askedBy?.length) return [T.noAsker];
      return typeof q.askedBy === 'string' ? [q.askedBy] : q.askedBy;
    }
    return [q.layer ? (lookup(T.layer, q.layer) || q.layer) : T.noLayer];
  }
  var shortLabel = function (label: string) { return label.split(':')[0]; };
  var bySelect = function (value: string, onchange: (value: string) => void) {
    const select = h('select', { 'aria-label': T.groupBy },
      hasArea ? h('option', { value: 'area', selected: value === 'area' }, T.groupBy + ': ' + T.byArea) : null,
      h('option', { value: 'asker', selected: value === 'asker' }, T.groupBy + ': ' + T.byAsker),
      h('option', { value: 'layer', selected: value === 'layer' }, T.groupBy + ': ' + T.byLayer));
    select.addEventListener('change', () => onchange(select.value));
    return select;
  };
  function isStateKey(key: string): key is keyof typeof state {
    return Object.hasOwn(state, key);
  }
  if (settings.remember) try {
    const saved: unknown = JSON.parse(location.hash.slice(1) ? decodeURIComponent(location.hash.slice(1)) : '{}');
    if (saved && typeof saved === 'object') {
      for (const key of Object.keys(saved)) {
        if (!isStateKey(key)) continue;
        const value: unknown = Reflect.get(saved, key);
        if (typeof value === 'string') state[key] = value;
      }
    }
  } catch (e) {}

  // ---------- 머리 ----------
  function header() {
    var s = D.summary, total = s.questions || 1, kinds: Status[] = ['answerable', 'pending', 'held'];
    return h('header', null,
      h('div', { class: 'head' }, h('h1', null, D.title), h('span', { class: 'meta' }, T.made + ' ' + D.generatedAt)),
      h('div', { class: 'stats' },
        kinds.map(function (k) { return h('div', { class: 'stat' }, h('div', { class: 'stat-l' }, h('span', { class: 'dot ' + k }), T.status[k]), h('div', { class: 'stat-n' }, s[k])); }),
        h('div', { class: 'stat' }, h('div', { class: 'stat-l' }, T.termsLabel), h('div', { class: 'stat-n' }, s.terms))),
      h('div', { class: 'meter', role: 'img', 'aria-label': kinds.map(function (k) { return T.status[k] + ' ' + s[k]; }).join(', ') },
        kinds.map(function (k) { return h('span', { class: k, style: 'width:' + (100 * s[k] / total) + '%' }); })));
  }

  // ---------- 질문 ----------
  function card(q: Question) {
    var body = h('div', { class: 'body' });
    if (q.status === 'held' && q.reason) body.append(h('div', { class: 'label' }, T.reason), h('p', null, q.reason));
    if (q.expected && q.expected.description) body.append(h('div', { class: 'label' }, T.expected), h('p', null, q.expected.description));
    // 전제: 질문이 따라가는 길과, 그 길이 온톨로지에 있는지.
    if (q.asks && q.asks.length) body.append(h('div', { class: 'label' }, T.asks), h('ul', { class: 'asks' }, q.asks.map(function (a) {
      var gone = function (n: string) { return a.missing.indexOf(n) >= 0; };
      var part = function (n: string | null) { return n ? h('span', { class: 'term' + (gone(n) ? ' missing' : ''), title: n }, readable(n)) : h('span', { class: 'muted' }, '?'); };
      var note = a.missing.length ? T.askMissing + ': ' + a.missing.join(', ') : a.external && a.external.length ? T.askExternal + ': ' + a.external.join(', ') : a.link ? lookup(T.askLink, a.link) : '';
      return h('li', { class: a.missing.length || a.link === 'unlinked' ? 'bad' : a.link === 'linked' ? 'ok' : 'weak' },
        a.via ? [part(a.from), h('span', { class: 'arrow' }, '—'), part(a.via), h('span', { class: 'arrow' }, '→'), part(a.to)] : part(a.from),
        note ? h('span', { class: 'small muted' }, note) : null);
    })));
    if (q.missing.length) body.append(h('div', { class: 'label' }, T.missing), chips(q.missing, 'missing'));
    if (q.uses.length) body.append(h('div', { class: 'label' }, T.uses), chips(q.uses));
    if (q.reached.length) body.append(h('div', { class: 'label' }, T.reached), chips(q.reached, 'soft'));
    if (q.buildsOn && q.buildsOn.length) body.append(h('div', { class: 'label' }, T.buildsOn), chips(q.buildsOn, 'soft'));
    if (q.shape) body.append(h('div', { class: 'label' }, T.shape), chips([q.shape], 'soft'));
    if (q.query) body.append(h('details', { class: 'inner' }, h('summary', null, T.query), h('pre', null, q.query.trim())));
    return h('details', { class: 'card', open: state.open === q.id, 'data-id': q.id },
      // 카드를 열지 않아도 질문 문장이 보이게 한다. 짧은 제목은 그 아래에 작게 둔다.
      h('summary', null, h('span', { class: 'id' }, q.id),
        h('span', { class: 'title' }, sentence(q), q.question && q.title && q.title !== q.question ? h('span', { class: 'short' }, q.title) : null),
        h('span', { class: 'badge ' + q.status }, lookup(T.status, q.status))),
      body);
  }
  function groupsOf(qs: Question[]) {
    type Group = { label: string; items: Question[] };
    var groups: Group[] = [], by: Record<string, Group> = {};
    qs.forEach(function (q) {
      keysOf(q, state.group).forEach(function (key) {
        if (!by[key]) { by[key] = { label: key, items: [] }; groups.push(by[key]); }
        by[key].items.push(q);
      });
    });
    return groups;
  }
  function questionsTab() {
    var needle = state.search.trim().toLowerCase();
    var qs = D.questions.filter(function (q) {
      if (state.status !== 'all' && q.status !== state.status) return false;
      if (!needle) return true;
      return [q.id, q.title, q.question, q.uses.join(' '), q.missing.join(' ')].join(' ').toLowerCase().indexOf(needle) >= 0;
    });
    var list: Element = h('div', null, groupsOf(qs).map(function (g) { return h('section', null, h('h3', { class: 'group' }, g.label, h('span', { class: 'count' }, g.items.length)), h('div', { class: 'list' }, g.items.map(card))); }));
    var statusChips = h('div', { class: 'chips', role: 'group' }, (['all', 'answerable', 'pending', 'held'] as const).map(function (k) {
      return h('button', { type: 'button', 'aria-pressed': String(state.status === k), onclick: function () { state.status = k; render(); } }, k === 'all' ? T.all : T.status[k]);
    }));
    var search = h('input', { type: 'search', placeholder: T.search, 'aria-label': T.search, value: state.search });
    search.addEventListener('input', function () { state.search = search.value; const next = questionsTab().lastElementChild; if (next) list.replaceWith(list = next); save(); });
    var group = bySelect(state.group, function (value) { state.group = value; render(); });
    return h('div', null, h('div', { class: 'tools' }, statusChips, search, group), list);
  }

  // ---------- 공개 용어 ----------
  var PUB = (D.publicMatches && D.publicMatches.matches) || {};
  function publicList(cs: Candidate[]) {
    return h('ul', { class: 'pub' }, cs.map(function (c) {
      return h('li', null, h('a', { href: 'https://www.axioth.com/' + (D.lang === 'ko' ? 'ko' : 'en') + '/ontologies/' + encodeURIComponent(c.slug), target: '_blank', rel: 'noopener' }, c.prefix + ':' + c.label),
        h('span', { class: 'muted small' }, ' ' + c.ontology), c.comment ? h('div', { class: 'small muted' }, c.comment) : null, h('div', { class: 'mono small faded' }, c.iri));
    }));
  }

  // ---------- 지도 ----------
  const SVG = 'http://www.w3.org/2000/svg';
  function sv<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> | null, ...children: (Node | string)[]) {
    var el = document.createElementNS(SVG, tag);
    for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, String(value));
    for (const c of children) el.append(typeof c === 'string' ? document.createTextNode(c) : c);
    return el;
  }
  // 고리 한 칸(각도 a0~a1, 반지름 r0~r1)에 점 n개를 놓는다. 안쪽 줄부터 채우고, 모자라면 간격을 줄인다.
  function placeDots(n: number, a0: number, a1: number, r0: number, r1: number) {
    for (var gap = 21; gap >= 7; gap -= 2) {
      var rows = [], left = n;
      for (var r = r0 + gap * 0.7; r <= r1 - gap * 0.5 && left > 0; r += gap) {
        var cap = Math.max(1, Math.floor((a1 - a0) * r / gap));
        var take = Math.min(cap, left);
        rows.push({ r: r, n: take }); left -= take;
      }
      if (left > 0) continue;
      if (rows.length === 1) rows[0].r = (r0 + r1) / 2; // 한 줄이면 고리 가운데에
      var out: { x: number; y: number; size: number }[] = [];
      rows.forEach(function (row) { for (var i = 0; i < row.n; i++) { var a = a0 + (a1 - a0) * (i + 0.5) / row.n; out.push({ x: Math.cos(a) * row.r, y: Math.sin(a) * row.r, size: Math.min(8, gap * 0.38) }); } });
      return out;
    }
    return [];
  }
  function mapTab() {
    var by = state.map;
    var order = by === 'area' ? (D.areas || []).slice() : [];
    D.questions.forEach(function (q) { keysOf(q, by).forEach(function (k) { if (order.indexOf(k) < 0) order.push(k); }); });
    var cells: Record<string, Record<string, Question[]>> = {};
    order.forEach(function (k) { cells[k] = { answerable: [], pending: [], held: [] }; });
    D.questions.forEach(function (q) { keysOf(q, by).forEach(function (k) { cells[k][q.status].push(q); }); });
    var weight = order.map(function (k) { var c = cells[k]; return Math.max(2, c.answerable.length + c.pending.length + c.held.length); });
    var sum = weight.reduce(function (a, b) { return a + b; }, 0);
    var R = { hub: 46, answerable: 176, pending: 248, held: 300 }, CX = 480, CY = 345; // 양옆은 영역 이름이 들어갈 자리
    var svg = sv('svg', { viewBox: '0 0 ' + CX * 2 + ' ' + CY * 2, role: 'img', 'aria-label': T.tabs.map, class: 'map' });
    var g = sv('g', { transform: 'translate(' + CX + ' ' + CY + ')' });
    svg.append(g);
    g.append(sv('circle', { r: R.held, class: 'ring held' }), sv('circle', { r: R.pending, class: 'ring pending' }), sv('circle', { r: R.answerable, class: 'ring answerable' }), sv('circle', { r: R.hub, class: 'ring hub' }));
    g.append(sv('text', { y: -2, 'text-anchor': 'middle', class: 'hub-n' }, D.summary.answerable + '/' + (D.summary.answerable + D.summary.pending)), sv('text', { y: 15, 'text-anchor': 'middle', class: 'hub-l' }, T.status.answerable));
    var a = -Math.PI / 2;
    order.forEach(function (k, i) {
      var span = order.length === 1 ? Math.PI * 2 : Math.PI * 2 * weight[i] / sum, a0 = a, a1 = a + span, pad = order.length === 1 ? 0 : 0.035;
      a = a1;
      if (order.length > 1) g.append(sv('line', { x1: Math.cos(a0) * R.hub, y1: Math.sin(a0) * R.hub, x2: Math.cos(a0) * R.held, y2: Math.sin(a0) * R.held, class: 'spoke' }));
      ([['answerable', R.hub, R.answerable], ['pending', R.answerable, R.pending], ['held', R.pending, R.held]] as const).forEach(function (band) {
        var qs = cells[k][band[0]], dots = placeDots(qs.length, a0 + pad, a1 - pad, band[1], band[2]);
        dots.forEach(function (d, j) {
          var q = qs[j];
          var dot = sv('circle', { cx: d.x, cy: d.y, r: d.size, class: 'q ' + q.status, tabindex: 0, role: 'button', 'aria-label': q.id + ' ' + sentence(q) + ', ' + lookup(T.status, q.status) }, sv('title', null, q.id + ' · ' + sentence(q)));
          var open = function () { state.tab = 'questions'; state.status = 'all'; state.search = ''; state.open = q.id; render(); var el = root.querySelector('details[data-id="' + q.id + '"]'); if (el) el.scrollIntoView({ block: 'center' }); };
          dot.addEventListener('click', open);
          dot.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
          g.append(dot);
        });
      });
      var mid = (a0 + a1) / 2, lx = Math.cos(mid) * (R.held + 16), ly = Math.sin(mid) * (R.held + 16);
      var anchor = Math.abs(Math.cos(mid)) < 0.25 ? 'middle' : Math.cos(mid) > 0 ? 'start' : 'end';
      var c = cells[k], label = shortLabel(k);
      g.append(sv('text', { x: lx, y: ly, 'text-anchor': anchor, 'dominant-baseline': 'middle', class: 'sector' }, label.length > 14 ? label.slice(0, 13) + '…' : label,
        sv('tspan', { class: 'sector-n', dx: 5 }, c.answerable.length + '/' + (c.answerable.length + c.pending.length))));
    });
    var legend = h('div', { class: 'legend' }, (['answerable', 'pending', 'held'] as const).map(function (k) { return h('span', null, h('span', { class: 'dot ' + k }), T.status[k] + ' ', h('b', null, D.summary[k])); }));
    var out = h('div', null,
      h('div', { class: 'tools' }, bySelect(by, function (value) { state.map = value; render(); })),
      h('p', { class: 'muted small' }, T.mapNote + ' ' + T.mapMulti), h('div', { class: 'map-wrap' }, svg), legend);

    // 묻는 사람 × 영역
    if (hasArea && hasAsker) {
      var areas = (D.areas || []).slice(), askers: string[] = [];
      var live = D.questions.filter(function (q) { return q.status !== 'held'; });
      live.forEach(function (q) { keysOf(q, 'area').forEach(function (k) { if (areas.indexOf(k) < 0) areas.push(k); }); keysOf(q, 'asker').forEach(function (k) { if (askers.indexOf(k) < 0) askers.push(k); }); });
      var n = function (asker: string, area: string) { return live.filter(function (q) { return keysOf(q, 'asker').indexOf(asker) >= 0 && keysOf(q, 'area').indexOf(area) >= 0; }).length; };
      var max = 1; askers.forEach(function (s1) { areas.forEach(function (a1) { max = Math.max(max, n(s1, a1)); }); });
      out.append(h('h2', null, T.heat), h('p', { class: 'muted small' }, T.heatNote), h('div', { class: 'scroll' }, h('table', { class: 'heat' },
        h('thead', null, h('tr', null, h('th', null, ''), areas.map(function (a1) { return h('th', null, a1); }), h('th', null, T.total))),
        h('tbody', null, askers.map(function (s1) {
          var total = live.filter(function (q) { return keysOf(q, 'asker').indexOf(s1) >= 0; }).length;
          return h('tr', null, h('th', { scope: 'row' }, s1), areas.map(function (a1) { var v = n(s1, a1); return h('td', { style: v ? 'background: color-mix(in srgb, var(--ok) ' + Math.round(12 + 58 * v / max) + '%, transparent)' : '' }, v || ''); }), h('td', { class: 'muted' }, total));
        })))));
    }
    return out;
  }

  // ---------- 범위 ----------
  function scopeTab() {
    var out = h('div', null);
    // 범위 문서의 글 (설정에 적었을 때)
    const scope = D.scope;
    if (scope) out.append(h('h2', null, T.scopeDoc), h('dl', { class: 'scope-doc' }, ([['purpose', T.purpose], ['scope', T.scopeText], ['users', T.users]] as const).filter(function (x) { return scope[x[0]]; }).map(function (x) { return [h('dt', null, x[1]), h('dd', null, [scope[x[0]]].flat().join(', '))]; })));
    // 가장자리: 빼도 잃는 것이 적은 용어
    var edge = (D.glossary || []).filter(function (g) { return g.edge; });
    out.append(h('h2', null, T.edge + ' · ' + edge.length), h('p', { class: 'muted small' }, edge.length ? T.edgeNote : T.edgeNone));
    edge.forEach(function (g) {
      if (!g.edge) return;
      out.append(h('div', { class: 'problem' }, h('span', { class: 'term' + (g.defined ? '' : ' missing') }, g.name),
        h('div', null, lookup(T.edgeWhy, g.edge) + ' ', h('span', { class: 'mono small' }, (g.questions.length ? g.questions : g.held).join(' ')))));
    });
    out.append(h('h2', null, T.toBuild), h('p', { class: 'muted small' }, D.toBuild.length ? T.toBuildNote : T.toBuildNone));
    var max = Math.max.apply(null, D.toBuild.map(function (b) { return b.questions.length; }).concat([1]));
    D.toBuild.forEach(function (b) {
      var known = b.terms.filter(function (t) { return PUB[t]; });
      out.append(h('div', { class: 'build' },
        h('div', null, chips(b.terms, 'missing'), known.length ? h('div', { class: 'small muted', style: 'margin-top:6px' }, T.publicSame + ': ' + known.map(function (t) { return t + ' → ' + PUB[t].map(function (c) { return c.prefix + ':' + c.label; }).join(', '); }).join(' · ')) : null),
        h('div', null,
          h('div', { class: 'bar', style: 'width:' + (100 * b.questions.length / max) + '%' }),
          h('div', { class: 'small' }, T.needs + ' ' + b.questions.length + ': ', h('span', { class: 'mono' }, b.questions.join(' '))),
          b.opens.length ? h('div', { class: 'small muted' }, T.opens + ': ', h('span', { class: 'mono' }, b.opens.join(' '))) : null)));
    });

    var s = D.summary;
    out.append(h('h2', null, fill(T.summaryTerms, { n: s.terms })),
      h('div', { class: 'legend' }, (['direct', 'reached', 'answer', 'above', 'guard', 'data', 'none'] as const).map(function (k) { return h('span', null, h('span', { class: 'dot ' + k }), T.coverage[k] + ' ', h('b', null, s[k])); })));

    // 개념 지도: 계층을 겹친 타일
    var nodes = D.concepts.nodes, nodeBy: Record<string, Concept> = {}, kids: Record<string, Concept[]> = {};
    nodes.forEach(function (n) { nodeBy[n.name] = n; });
    nodes.forEach(function (n) { n.parents.forEach(function (p) { (kids[p] = kids[p] || []).push(n); }); });
    var weightOf = function (n: Concept, seen: Record<string, number> = {}): number { if (seen[n.name]) return 0; seen[n.name] = 1; return n.questions.length + (kids[n.name] || []).reduce(function (a, k) { return a + weightOf(k, seen); }, 0); };
    var byWeight = function (a: Concept, b: Concept) { return weightOf(b) - weightOf(a) || a.name.localeCompare(b.name); };
    var nameOf = function (name: string) { var t = termBy[name]; return t ? shown(t) : name; };
    var pick = function (name: string) { state.concept = name; render(); var el = root.querySelector('#concept-detail'); if (el) el.scrollIntoView({ block: 'nearest' }); };
    var tile = function (n: Concept, path: string[]): HTMLDivElement {
      var children = path.indexOf(n.name) >= 0 ? [] : (kids[n.name] || []).slice().sort(byWeight);
      return h('div', { class: 'tile cov-' + n.coverage + (state.concept === n.name ? ' on' : '') },
        h('button', { type: 'button', class: 'tile-head', 'aria-pressed': String(state.concept === n.name), title: T.coverage[n.coverage], onclick: function () { pick(n.name); } },
          h('span', { class: 'dot ' + n.coverage }), h('span', { class: 'tile-name' }, nameOf(n.name)), n.questions.length ? h('span', { class: 'n' }, n.questions.length) : null),
        children.length ? h('div', { class: 'tile-kids' }, children.map(function (k) { return tile(k, path.concat([n.name])); })) : null);
    };
    var real = nodes.filter(function (n) { return n.coverage !== 'missing'; }), ghosts = nodes.filter(function (n) { return n.coverage === 'missing'; });
    var roots = real.filter(function (n) { return !n.parents.length; }).sort(byWeight);
    if (nodes.length) {
      out.append(h('h2', null, T.conceptMap), h('p', { class: 'muted small' }, T.conceptMapNote), h('div', { class: 'tiles' }, roots.map(function (r) { return tile(r, []); })));
      if (ghosts.length) out.append(h('h3', null, T.missingConcepts + ' · ' + ghosts.length), h('p', { class: 'muted small' }, T.missingConceptsNote), h('div', { class: 'tiles' }, ghosts.sort(byWeight).map(function (g) { return tile(g, []); })));
      var sel = nodeBy[state.concept];
      var detail = h('div', { class: 'detail', id: 'concept-detail' });
      if (!sel) detail.append(h('p', { class: 'muted small' }, T.pickConcept));
      else {
        var outs = D.concepts.relations.filter(function (r) { return r.from === sel.name; }), ins = D.concepts.relations.filter(function (r) { return r.to === sel.name; });
        var openQ = function (id: string) { return h('button', { type: 'button', class: 'term link', onclick: function () { state.tab = 'questions'; state.status = 'all'; state.search = ''; state.open = id; render(); var el = root.querySelector('details[data-id="' + id + '"]'); if (el) el.scrollIntoView({ block: 'center' }); } }, id); };
        var relTable = function (rows: Relation[], otherTitle: string, other: (r: Relation) => string | null) {
          return h('div', { class: 'scroll' }, h('table', null,
            h('thead', null, h('tr', null, h('th', null, T.property), h('th', null, otherTitle), h('th', null, T.learnedFrom), h('th', null, T.by))),
            h('tbody', null, rows.map(function (r) {
              const o = other(r);
              return h('tr', null,
                h('td', null, h('span', { class: 'term' + (r.missing ? ' missing' : '') }, r.property)),
                h('td', null, o ? h('button', { type: 'button', class: 'term link', onclick: function () { pick(o); } }, o) : h('span', { class: 'muted' }, T.unknownEnd)),
                h('td', { class: 'small' }, r.sources.map(function (x) { return lookup(T.source, x) || x; }).join(', ')),
                h('td', null, h('div', { class: 'terms' }, r.questions.map(openQ))));
            }))));
        };
        detail.append(h('h3', null, nameOf(sel.name) + ' · ' + T.coverage[sel.coverage]));
        if (sel.questions.length) detail.append(h('div', { class: 'label' }, T.by), h('div', { class: 'terms' }, sel.questions.map(openQ)));
        if (outs.length) detail.append(h('div', { class: 'label' }, T.outProps), relTable(outs, T.target, function (r) { return r.to; }));
        if (ins.length) detail.append(h('div', { class: 'label' }, T.inProps), relTable(ins, T.origin, function (r) { return r.from; }));
        if (!outs.length && !ins.length) detail.append(h('p', { class: 'muted small' }, T.noProps));
        var same = PUB[sel.name];
        if (same) detail.append(h('div', { class: 'label' }, T.publicSame), publicList(same));
      }
      out.append(detail);
    }

    // 질문 × 개념 격자
    var live = D.questions.filter(function (q) { return q.status !== 'held' && (q.uses.length || q.missing.length); });
    var rank: Record<string, number> = { answerable: 0, pending: 1, held: 2 };
    live.sort(function (a, b) { return rank[a.status] - rank[b.status] || a.id.localeCompare(b.id, undefined, { numeric: true }); });
    var rowsBy: Record<string, { name: string; missing: boolean; cols: number[] }> = {};
    live.forEach(function (q, c) { q.uses.forEach(function (t) { (rowsBy[t] = rowsBy[t] || { name: t, missing: false, cols: [] }).cols.push(c); }); q.missing.forEach(function (t) { (rowsBy[t] = rowsBy[t] || { name: t, missing: true, cols: [] }).cols.push(c); }); });
    var gridRows = Object.keys(rowsBy).map(function (k) { return rowsBy[k]; }).sort(function (a, b) { return (Number(a.missing) - Number(b.missing)) || b.cols.length - a.cols.length || a.name.localeCompare(b.name); });
    if (live.length && gridRows.length) {
      var cell = 14, left = 170, top = 74, W = left + live.length * cell + 8, Hh = top + gridRows.length * cell + 8;
      var grid = sv('svg', { viewBox: '0 0 ' + W + ' ' + Hh, width: W, height: Hh, class: 'grid', role: 'img', 'aria-label': T.grid });
      live.forEach(function (q, c) {
        var x = left + c * cell + cell / 2;
        var label = sv('text', { x: x, y: top - 8, transform: 'rotate(-60 ' + x + ' ' + (top - 8) + ')', class: 'col ' + q.status, tabindex: 0, role: 'button' }, q.id, sv('title', null, q.id + ' · ' + sentence(q)));
        var open = function () { state.tab = 'questions'; state.status = 'all'; state.search = ''; state.open = q.id; render(); var el = root.querySelector('details[data-id="' + q.id + '"]'); if (el) el.scrollIntoView({ block: 'center' }); };
        label.addEventListener('click', open); label.addEventListener('keydown', function (e) { if (e.key === 'Enter') open(); });
        grid.append(label);
        if (c % 5 === 0) grid.append(sv('line', { x1: left + c * cell, x2: left + c * cell, y1: top, y2: Hh - 8, class: 'guide' }));
      });
      gridRows.forEach(function (r, i) {
        var y = top + i * cell;
        if (i % 5 === 0) grid.append(sv('line', { x1: left, x2: W - 8, y1: y, y2: y, class: 'guide' }));
        grid.append(sv('text', { x: left - 8, y: y + cell - 3.5, 'text-anchor': 'end', class: 'row' + (r.missing ? ' missing' : '') }, r.name.length > 22 ? r.name.slice(0, 21) + '…' : r.name));
        r.cols.forEach(function (c) {
          var q = live[c];
          grid.append(sv('rect', { x: left + c * cell + 1.5, y: y + 1.5, width: cell - 3, height: cell - 3, rx: 2.5, class: 'cell ' + (r.missing ? 'missing' : q.status) }, sv('title', null, q.id + ' × ' + r.name)));
        });
      });
      out.append(h('h2', null, T.grid), h('p', { class: 'muted small' }, T.gridNote), h('div', { class: 'scroll plain' }, grid));
    }

    // 속성 표
    var props = D.terms.filter(function (t) { return t.kind !== 'class' && t.kind !== 'annotationProperty'; });
    var order = { direct: 0, reached: 1, answer: 2, above: 3, guard: 4, data: 5, none: 6 };
    props.sort(function (a, b) { return order[a.coverage] - order[b.coverage] || b.direct.length - a.direct.length || a.name.localeCompare(b.name); });
    var how = function (t: Term) {
      if (t.direct.length) return t.direct.join(' ');
      if (t.reached.length) { var seen: Record<string, number> = {}; return t.reached.filter(function (r) { var k = r.from; if (seen[k]) return false; seen[k] = 1; return true; }).map(function (r) { return fill(T.via, { from: r.from }); }).join(', '); }
      if (t.answers.length) return t.answers.join(' ');
      return t.shapes.join(' ');
    };
    if (props.length) out.append(h('h2', null, T.properties), h('div', { class: 'scroll' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, T.term), h('th', null, T.kind), h('th', null, T.how), h('th', null, T.by))),
      h('tbody', null, props.map(function (t) {
        return h('tr', { class: t.coverage === 'none' ? 'faded' : '' }, h('td', null, shown(t)), h('td', null, lookup(T.kindName, t.kind) || t.kind),
          h('td', null, h('span', { class: 'dot ' + t.coverage }), T.coverage[t.coverage]), h('td', { class: 'mono' }, how(t)));
      })))));

    // 공개 온톨로지와 견주기
    if (D.publicMatches) {
      var building: Record<string, number> = {}; D.toBuild.forEach(function (b) { b.terms.forEach(function (t) { building[t] = 1; }); });
      var names = Object.keys(PUB).sort(function (x, y) { return (building[y] || 0) - (building[x] || 0) || x.localeCompare(y); });
      out.append(h('h2', null, T.publicTerms), h('p', { class: 'muted small' }, fill(T.publicNote, { sent: D.publicMatches.sent, found: names.length })));
      if (!names.length) out.append(h('p', { class: 'muted' }, T.publicNone));
      else out.append(h('div', { class: 'scroll' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, T.myTerm), h('th', null, T.candidates))),
        h('tbody', null, names.map(function (n) { return h('tr', null, h('td', null, h('span', { class: 'term' + (building[n] ? ' missing' : '') }, n)), h('td', null, publicList(PUB[n]))); })))));
    }

    var dataOnly = D.terms.filter(function (t) { return t.coverage === 'data' && t.kind !== 'annotationProperty'; });
    if (dataOnly.length) out.append(h('h2', null, T.dataOnly + ' · ' + dataOnly.length), h('p', { class: 'muted small' }, T.dataOnlyNote), chips(dataOnly.map(function (t) { return t.name; }), 'soft'));
    var none = D.terms.filter(function (t) { return t.coverage === 'none' && t.kind !== 'annotationProperty'; });
    out.append(h('h2', null, T.untouched + ' · ' + none.length), h('p', { class: 'muted small' }, none.length ? T.untouchedNote : T.untouchedNone));
    if (none.length) out.append(chips(none.map(function (t) { return t.name; }), 'soft'));
    // 질문 없는 용어에 붙일 질문 (틀로 만든 초안)
    if (D.suggestions && D.suggestions.length) {
      out.append(h('h2', null, T.suggestions + ' · ' + (D.suggestionsTotal || D.suggestions.length)), h('p', { class: 'muted small' }, T.suggestionsNote));
      D.suggestions.forEach(function (s) { out.append(h('div', { class: 'problem' }, h('span', { class: 'term soft' }, s.suggestedFor), h('div', null, s.question))); });
      if (D.suggestionsTotal && D.suggestionsTotal > D.suggestions.length) out.append(h('p', { class: 'muted small' }, fill(T.suggestionsMore, { shown: D.suggestions.length, rest: D.suggestionsTotal - D.suggestions.length })));
    }
    // 사전 용어집: 많이 전제되는 용어부터
    var gloss = (D.glossary || []).filter(function (g) { return g.questions.length; });
    if (gloss.length) out.append(h('h2', null, T.glossary), h('p', { class: 'muted small' }, T.glossaryNote), h('div', { class: 'scroll' }, h('table', null,
      h('thead', null, h('tr', null, T.glossaryHead.map(function (x) { return h('th', null, x); }))),
      h('tbody', null, gloss.map(function (g) { return h('tr', null, h('td', null, h('span', { class: 'term' + (g.defined ? '' : ' missing') }, g.name), PUB[g.name] ? h('span', { class: 'small muted' }, ' ' + PUB[g.name].map(function (c) { return c.prefix + ':' + c.label; }).join(', ')) : null),
        h('td', null, String(g.questions.length)), h('td', null, g.top ? lookup(T.priority, g.top) : ''), h('td', { class: 'mono small' }, g.questions.join(' '))); })))));
    return out;
  }

  // ---------- 확인할 것 ----------
  function problemsTab() {
    var quality = D.quality || [];
    if (!D.problems.length && !quality.length) return h('p', { class: 'muted' }, T.noProblems);
    var order = { error: 0, warn: 1, note: 2 };
    var wording = quality.length ? [h('h2', null, T.quality + ' · ' + quality.length), h('p', { class: 'muted small' }, T.qualityNote)].concat(quality.map(function (x) {
      return h('div', { class: 'problem' }, h('span', { class: 'lv note' }, T.level.note), h('div', null, h('span', { class: 'mono' }, x.id + ' '), fill(lookup(T.qualityCode, x.code) || x.code, { detail: x.detail })));
    })) : null;
    return h('div', null, wording ? problemRows().concat(wording) : problemRows());
    function problemRows() { return D.problems.slice().sort(function (a, b) { return order[a.level] - order[b.level]; }).map(function (p) {
      return h('div', { class: 'problem' }, h('span', { class: 'lv ' + p.level }, T.level[p.level]),
        h('div', null, p.id ? h('span', { class: 'mono' }, p.id + ' ') : null, fill(lookup(T.problem, p.code) || p.code, { detail: p.detail })));
    }); }
  }

  // ---------- 바뀐 것 ----------
  function changesTab(c: Changes) {
    var out = h('div', null, h('p', { class: 'muted' }, fill(T.changesSince, { date: c.since || '?' }) + ': ' + T.status.answerable + ' ' + c.answerable.before + ' → ' + c.answerable.after));
    if (!c.any) out.append(h('p', { class: 'muted' }, T.changesNone));
    c.rows.forEach(function (row) {
      var kind = row[0] === T.change.opened ? '' : row[0] === T.change.regressed ? 'missing' : 'soft';
      out.append(h('h3', null, row[0] + ' · ' + row[1].length), row[1].some(function (x) { return x.indexOf(' ') >= 0; }) ? h('ul', null, row[1].map(function (x) { return h('li', null, x); })) : chips(row[1], kind));
    });
    return out;
  }

  function save() { if (settings.remember) try { history.replaceState(null, '', '#' + encodeURIComponent(JSON.stringify(state))); } catch (e) {} }
  function render() {
    var app = root;
    var urgent = D.problems.filter(function (p) { return p.level !== 'note'; }).length;
    var tabs: [keyof Labels["tabHint"], string, (string | number | null)?][] = [['questions', T.tabs.questions, D.summary.questions], ['map', T.tabs.map], ['scope', T.tabs.scope], ['problems', T.tabs.problems, urgent || null]];
    if (D.changes) tabs.push(['changes', T.changes, [D.changes.opened.length ? '+' + D.changes.opened.length : '', D.changes.regressed.length ? '−' + D.changes.regressed.length : ''].join(' ').trim() || null]);
    var panel = state.tab === 'map' ? mapTab() : state.tab === 'scope' ? scopeTab() : state.tab === 'problems' ? problemsTab() : state.tab === 'changes' && D.changes ? changesTab(D.changes) : questionsTab();
    // replaceChildren은 null을 "null"이라는 글자로 넣는다. 없는 것은 걸러서 넘긴다.
    app.replaceChildren.apply(app, [header(),
      h('nav', { role: 'tablist' }, tabs.map(function (t) { return h('button', { type: 'button', role: 'tab', title: (T.tabHint && T.tabHint[t[0]]) || '', 'aria-selected': String(state.tab === t[0]), onclick: function () { state.tab = t[0]; render(); } }, t[1], t[2] != null ? h('span', { class: 'count' }, t[2]) : null); })),
      h('main', { role: 'tabpanel' }, panel),
      settings.embed ? null : h('footer', null, h('a', { href: 'https://www.axioth.com' }, T.madeWith))].filter(el => el !== null));
    save();
  }
  render();
}
