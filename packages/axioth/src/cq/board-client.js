// 질문 보드를 그린다. board.mjs가 이 파일을 HTML 안에 그대로 넣는다. 데이터의 글은 모두 textContent로 넣는다.
(function () {
  var D = JSON.parse(document.getElementById('data').textContent);
  var T = D.text;
  var fill = function (s, vars) { return s.replace(/\{(\w+)\}/g, function (_, k) { return vars[k] == null ? '' : vars[k]; }); };

  function h(tag, attrs) {
    var el = document.createElement(tag);
    for (var k in attrs || {}) {
      if (attrs[k] == null || attrs[k] === false) continue;
      if (k === 'class') el.className = attrs[k];
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), attrs[k]);
      else el.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      (Array.isArray(c) ? c : [c]).forEach(function (x) { if (x != null && x !== false) el.append(x.nodeType ? x : document.createTextNode(String(x))); });
    }
    return el;
  }
  var chips = function (names, cls) { return h('div', { class: 'terms' }, names.map(function (n) { return h('span', { class: 'term ' + (cls || '') }, n); })); };
  var termBy = {};
  D.terms.forEach(function (t) { termBy[t.name] = t; });
  var shown = function (t) { return t.label && t.label !== t.name ? t.label + ' (' + t.name + ')' : t.name; };

  var state = { tab: 'questions', status: 'all', search: '', group: D.questions.some(function (q) { return q.askedBy && q.askedBy.length; }) ? 'asker' : 'layer' };
  try { var saved = JSON.parse(location.hash.slice(1) ? decodeURIComponent(location.hash.slice(1)) : '{}'); for (var k in saved) if (k in state) state[k] = saved[k]; } catch (e) {}

  // ---------- 머리 ----------
  function header() {
    var s = D.summary, total = s.questions || 1;
    return h('header', null,
      h('h1', null, D.title),
      h('p', { class: 'muted small' }, T.made + ' ' + D.generatedAt),
      h('div', { class: 'meter', role: 'img', 'aria-label': ['answerable', 'pending', 'held'].map(function (k) { return T.status[k] + ' ' + s[k]; }).join(', ') },
        ['answerable', 'pending', 'held'].map(function (k) { return h('span', { class: k, style: 'width:' + (100 * s[k] / total) + '%' }); })),
      h('div', { class: 'legend' }, ['answerable', 'pending', 'held'].map(function (k) { return h('span', null, h('span', { class: 'dot ' + k }), T.status[k] + ' ', h('b', null, s[k])); })));
  }

  // ---------- 질문 ----------
  function card(q) {
    var body = h('div', { class: 'body' });
    if (q.question) body.append(h('p', null, q.question));
    if (q.status === 'held' && q.reason) body.append(h('div', { class: 'label' }, T.reason), h('p', null, q.reason));
    if (q.expected && q.expected.description) body.append(h('div', { class: 'label' }, T.expected), h('p', null, q.expected.description));
    if (q.missing.length) body.append(h('div', { class: 'label' }, T.missing), chips(q.missing, 'missing'));
    if (q.uses.length) body.append(h('div', { class: 'label' }, T.uses), chips(q.uses));
    if (q.reached.length) body.append(h('div', { class: 'label' }, T.reached), chips(q.reached, 'soft'));
    if (q.buildsOn && q.buildsOn.length) body.append(h('div', { class: 'label' }, T.buildsOn), chips(q.buildsOn, 'soft'));
    if (q.shape) body.append(h('div', { class: 'label' }, T.shape), chips([q.shape], 'soft'));
    if (q.query) body.append(h('details', { class: 'inner' }, h('summary', null, T.query), h('pre', null, q.query.trim())));
    return h('details', { class: 'card' },
      h('summary', null, h('span', { class: 'id' }, q.id), h('span', { class: 'title' }, q.title || q.question), h('span', { class: 'badge ' + q.status }, T.status[q.status])),
      body);
  }
  function groupsOf(qs) {
    var groups = [], by = {};
    var put = function (key, label, q) { if (!by[key]) { by[key] = { label: label, items: [] }; groups.push(by[key]); } by[key].items.push(q); };
    qs.forEach(function (q) {
      if (state.group === 'asker') {
        var askers = q.askedBy && q.askedBy.length ? q.askedBy : [null];
        askers.forEach(function (a) { put(a || '\u0000', a || T.noAsker, q); });
      } else put(q.layer || '\u0000', q.layer ? (T.layer[q.layer] || q.layer) : T.noLayer, q);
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
    var list = h('div', null, groupsOf(qs).map(function (g) { return h('section', null, h('h3', null, g.label + ' · ' + g.items.length), g.items.map(card)); }));
    var statusChips = h('div', { class: 'chips', role: 'group' }, ['all', 'answerable', 'pending', 'held'].map(function (k) {
      return h('button', { type: 'button', 'aria-pressed': String(state.status === k), onclick: function () { state.status = k; render(); } }, k === 'all' ? T.all : T.status[k]);
    }));
    var search = h('input', { type: 'search', placeholder: T.search, 'aria-label': T.search, value: state.search });
    search.addEventListener('input', function () { state.search = search.value; list.replaceWith(list = questionsTab().lastChild); save(); });
    var group = h('select', { 'aria-label': T.groupBy, onchange: function (e) { state.group = e.target.value; render(); } },
      h('option', { value: 'asker', selected: state.group === 'asker' }, T.groupBy + ': ' + T.byAsker),
      h('option', { value: 'layer', selected: state.group === 'layer' }, T.groupBy + ': ' + T.byLayer));
    return h('div', null, h('div', { class: 'tools' }, statusChips, search, group), list);
  }

  // ---------- 범위 ----------
  function scopeTab() {
    var out = h('div', null);
    out.append(h('h2', null, T.toBuild), h('p', { class: 'muted small' }, D.toBuild.length ? T.toBuildNote : T.toBuildNone));
    var max = Math.max.apply(null, D.toBuild.map(function (b) { return b.questions.length; }).concat([1]));
    D.toBuild.forEach(function (b) {
      out.append(h('div', { class: 'build' },
        h('div', null, chips(b.terms, 'missing')),
        h('div', null,
          h('div', { class: 'bar', style: 'width:' + (100 * b.questions.length / max) + '%' }),
          h('div', { class: 'small' }, T.needs + ' ' + b.questions.length + ': ', h('span', { class: 'mono' }, b.questions.join(' '))),
          b.opens.length ? h('div', { class: 'small muted' }, T.opens + ': ', h('span', { class: 'mono' }, b.opens.join(' '))) : null)));
    });

    var s = D.summary;
    out.append(h('h2', null, fill(T.summaryTerms, { n: s.terms })),
      h('div', { class: 'legend' }, ['direct', 'reached', 'answer', 'above', 'guard', 'data', 'none'].map(function (k) { return h('span', null, h('span', { class: 'dot ' + k }), T.coverage[k] + ' ', h('b', null, s[k])); })));

    // 클래스 나무
    var classes = D.terms.filter(function (t) { return t.kind === 'class'; });
    var isClass = {}; classes.forEach(function (c) { isClass[c.name] = true; });
    var children = {};
    classes.forEach(function (c) { c.parents.filter(function (p) { return isClass[p]; }).forEach(function (p) { (children[p] = children[p] || []).push(c); }); });
    var node = function (c, path) {
      var kids = path.indexOf(c.name) >= 0 ? [] : (children[c.name] || []);
      return h('li', null,
        h('span', { class: c.coverage === 'none' || c.coverage === 'data' ? 'faded' : '', title: T.coverage[c.coverage] }, h('span', { class: 'dot ' + c.coverage }), shown(c)),
        c.direct.length ? h('span', { class: 'n' }, c.direct.length) : null,
        kids.length ? h('ul', null, kids.map(function (k) { return node(k, path.concat([c.name])); })) : null);
    };
    var roots = classes.filter(function (c) { return !c.parents.some(function (p) { return isClass[p]; }); });
    if (classes.length) out.append(h('h2', null, T.classTree), h('p', { class: 'muted small' }, T.classTreeNote), h('ul', { class: 'tree' }, roots.map(function (r) { return node(r, []); })));

    // 속성 표
    var props = D.terms.filter(function (t) { return t.kind !== 'class' && t.kind !== 'annotationProperty'; });
    var order = { direct: 0, reached: 1, answer: 2, above: 3, guard: 4, data: 5, none: 6 };
    props.sort(function (a, b) { return order[a.coverage] - order[b.coverage] || b.direct.length - a.direct.length || a.name.localeCompare(b.name); });
    var how = function (t) {
      if (t.direct.length) return t.direct.join(' ');
      if (t.reached.length) { var seen = {}; return t.reached.filter(function (r) { var k = r.from; if (seen[k]) return false; seen[k] = 1; return true; }).map(function (r) { return fill(T.via, { from: r.from }); }).join(', '); }
      if (t.answers.length) return t.answers.join(' ');
      return t.shapes.join(' ');
    };
    if (props.length) out.append(h('h2', null, T.properties), h('div', { class: 'scroll' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, T.term), h('th', null, T.kind), h('th', null, T.how), h('th', null, T.by))),
      h('tbody', null, props.map(function (t) {
        return h('tr', { class: t.coverage === 'none' ? 'faded' : '' }, h('td', null, shown(t)), h('td', null, T.kindName[t.kind] || t.kind),
          h('td', null, h('span', { class: 'dot ' + t.coverage }), T.coverage[t.coverage]), h('td', { class: 'mono' }, how(t)));
      })))));

    var dataOnly = D.terms.filter(function (t) { return t.coverage === 'data' && t.kind !== 'annotationProperty'; });
    if (dataOnly.length) out.append(h('h2', null, T.dataOnly + ' · ' + dataOnly.length), h('p', { class: 'muted small' }, T.dataOnlyNote), chips(dataOnly.map(function (t) { return t.name; }), 'soft'));
    var none = D.terms.filter(function (t) { return t.coverage === 'none' && t.kind !== 'annotationProperty'; });
    out.append(h('h2', null, T.untouched + ' · ' + none.length), h('p', { class: 'muted small' }, none.length ? T.untouchedNote : T.untouchedNone));
    if (none.length) out.append(chips(none.map(function (t) { return t.name; }), 'soft'));
    return out;
  }

  // ---------- 확인할 것 ----------
  function problemsTab() {
    if (!D.problems.length) return h('p', { class: 'muted' }, T.noProblems);
    var order = { error: 0, warn: 1, note: 2 };
    return h('div', null, D.problems.slice().sort(function (a, b) { return order[a.level] - order[b.level]; }).map(function (p) {
      return h('div', { class: 'problem' }, h('span', { class: 'lv ' + p.level }, T.level[p.level]),
        h('div', null, p.id ? h('span', { class: 'mono' }, p.id + ' ') : null, fill(T.problem[p.code] || p.code, { detail: p.detail })));
    }));
  }

  function save() { try { history.replaceState(null, '', '#' + encodeURIComponent(JSON.stringify(state))); } catch (e) {} }
  function render() {
    var app = document.getElementById('app');
    var urgent = D.problems.filter(function (p) { return p.level !== 'note'; }).length;
    var tabs = [['questions', T.tabs.questions + ' ' + D.summary.questions], ['scope', T.tabs.scope], ['problems', T.tabs.problems + (urgent ? ' ' + urgent : '')]];
    var panel = state.tab === 'scope' ? scopeTab() : state.tab === 'problems' ? problemsTab() : questionsTab();
    app.replaceChildren(header(),
      h('nav', { role: 'tablist' }, tabs.map(function (t) { return h('button', { type: 'button', role: 'tab', 'aria-selected': String(state.tab === t[0]), onclick: function () { state.tab = t[0]; render(); } }, t[1]); })),
      h('main', { role: 'tabpanel' }, panel),
      h('footer', null, h('a', { href: 'https://www.axioth.com' }, T.madeWith)));
    save();
  }
  render();
})();
