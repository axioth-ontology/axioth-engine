// SQL DDL(CREATE TABLE, ALTER TABLE … FOREIGN KEY, COMMENT ON)과 INSERT 문을 읽는다. 브라우저에서 돌며 데이터는 밖으로 나가지 않는다.
// PostgreSQL·MySQL·SQLite에서 흔한 문법만 다룬다. 읽지 못한 문장은 건너뛰고 경고로 남긴다.

// enumValues: ENUM('a','b') 타입이나 CHECK (열 IN ('a','b'))로 정해진 값 목록
export type Column = { name: string; type: string; nullable: boolean; comment: string | null; enumValues?: string[] };
export type ForeignKey = { columns: string[]; table: string; refColumns: string[] };
export type Table = { name: string; columns: Column[]; pk: string[]; fks: ForeignKey[]; uniques: string[][]; comment: string | null; rows: Record<string, string | number | boolean | null>[] };
export type Schema = { tables: Table[]; warnings: string[] };

const unq = (s: string) => s.trim().replace(/^[`"[]|[`"\]]$/g, '');
const lastPart = (s: string) => unq(s.split('.').pop() || s);
const idList = (s: string) => s.split(',').map((x) => lastPart(x.trim())).filter(Boolean);

function stripComments(sql: string) {
  let out = '', i = 0, q: string | null = null;
  while (i < sql.length) {
    const c = sql[i], n = sql[i + 1];
    if (q) { out += c; if (c === q) { if (n === q) { out += n; i += 2; continue; } q = null; } i++; continue; }
    if (c === "'" || c === '"' || c === '`') { q = c; out += c; i++; continue; }
    if (c === '-' && n === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i = sql.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue; }
    out += c; i++;
  }
  return out;
}
// 따옴표와 괄호 밖의 구분자로 나눈다.
function splitTop(s: string, sep: string) {
  const parts: string[] = [];
  let depth = 0, q: string | null = null, cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q) { if (s[i + 1] === q) { cur += s[++i]; } else q = null; } continue; }
    if (c === "'" || c === '"' || c === '`') { q = c; cur += c; continue; }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === sep && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}
// 첫 여는 괄호와 짝이 맞는 닫는 괄호 사이를 돌려준다.
function inner(s: string, from = 0): [string, number] | null {
  const a = s.indexOf('(', from);
  if (a < 0) return null;
  let depth = 0, q: string | null = null;
  for (let i = a; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === "'" || c === '"' || c === '`') { q = c; continue; }
    if (c === '(') depth++;
    if (c === ')' && --depth === 0) return [s.slice(a + 1, i), i + 1];
  }
  return null;
}
// CHECK (열 IN ('a', 'b')) 에서 열과 값 목록을 뽑는다.
const checkIn = (s: string): [string, string[]][] => [...s.matchAll(/check\s*\(\s*[`"[]?(\w+)[`"\]]?\s+in\s*\(([^)]*)\)/gi)].map((m) => [m[1], [...m[2].matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1].replace(/''/g, "'"))]);
const strLit = (s: string) => { const m = s.match(/'((?:[^']|'')*)'/); return m ? m[1].replace(/''/g, "'") : null; };

function parseValue(v: string): string | number | boolean | null {
  const t = v.trim();
  if (/^null$/i.test(t)) return null;
  if (/^true$/i.test(t)) return true;
  if (/^false$/i.test(t)) return false;
  if (/^'/.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t.replace(/^[A-Z]?'|'$/g, '');
}

export function parseDdl(sql: string): Schema {
  const tables = new Map<string, Table>();
  const warnings: string[] = [];
  const get = (name: string) => tables.get(name.toLowerCase());
  for (const raw of splitTop(stripComments(sql), ';')) {
    const st = raw.trim();
    if (!st) continue;
    const head = st.slice(0, 200);
    if (/^create\s+(temporary\s+|temp\s+|unlogged\s+)?table/i.test(head)) {
      const m = st.match(/^create\s+(?:temporary\s+|temp\s+|unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?([^\s(]+)/i);
      const body = inner(st);
      if (!m || !body) { warnings.push(st.slice(0, 60)); continue; }
      const t: Table = { name: lastPart(m[1]), columns: [], pk: [], fks: [], uniques: [], comment: null, rows: [] };
      const pendingEnums: [string, string[]][] = [];
      const after = st.slice(body[1]);
      const tc = after.match(/comment\s*=?\s*'((?:[^']|'')*)'/i);
      if (tc) t.comment = tc[1].replace(/''/g, "'");
      for (const item0 of splitTop(body[0], ',')) {
        const item = item0.trim();
        const it = item.replace(/^constraint\s+\S+\s+/i, '');
        if (/^primary\s+key/i.test(it)) { const p = inner(it); if (p) t.pk = idList(p[0]); continue; }
        if (/^foreign\s+key/i.test(it)) {
          const cols = inner(it), ref = it.match(/references\s+([^\s(]+)\s*(\(([^)]*)\))?/i);
          if (cols && ref) t.fks.push({ columns: idList(cols[0]), table: lastPart(ref[1]), refColumns: ref[3] ? idList(ref[3]) : [] });
          continue;
        }
        if (/^unique/i.test(it)) { const p = inner(it); if (p) t.uniques.push(idList(p[0])); continue; }
        if (/^check/i.test(it)) { checkIn(it).forEach(([c, v]) => pendingEnums.push([c, v])); continue; }
        if (/^(index|key|fulltext|spatial|exclude)\b/i.test(it)) continue;
        const cm = item.match(/^([`"[]?[^\s`"\]]+[`"\]]?)\s+(.*)$/s);
        if (!cm) continue;
        const name = unq(cm[1]), rest = cm[2];
        const type = (rest.match(/^([a-z_][\w ]*?(\([^)]*\))?)(?=\s|$|,)/i)?.[1] || rest.split(/\s/)[0]).trim();
        const col: Column = { name, type, nullable: !/not\s+null/i.test(rest) && !/primary\s+key/i.test(rest), comment: null };
        const en = type.match(/^enum\s*\((.*)\)$/i) || rest.match(/^enum\s*\(([^)]*)\)/i);
        if (en) col.enumValues = [...en[1].matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1].replace(/''/g, "'"));
        for (const [c, v] of checkIn(rest)) if (c.toLowerCase() === name.toLowerCase()) col.enumValues = v;
        const cc = rest.match(/comment\s+'((?:[^']|'')*)'/i);
        if (cc) col.comment = cc[1].replace(/''/g, "'");
        t.columns.push(col);
        if (/primary\s+key/i.test(rest)) t.pk = [name];
        if (/\bunique\b/i.test(rest)) t.uniques.push([name]);
        const ref = rest.match(/references\s+([^\s(]+)\s*(\(([^)]*)\))?/i);
        if (ref) t.fks.push({ columns: [name], table: lastPart(ref[1]), refColumns: ref[3] ? idList(ref[3]) : [] });
      }
      for (const [c, v] of pendingEnums) { const col = t.columns.find((x) => x.name.toLowerCase() === c.toLowerCase()); if (col) col.enumValues = v; }
      tables.set(t.name.toLowerCase(), t);
      continue;
    }
    if (/^alter\s+table/i.test(head)) {
      const m = st.match(/^alter\s+table\s+(?:only\s+)?([^\s]+)/i);
      const t = m && get(lastPart(m[1]));
      const fk = st.match(/foreign\s+key\s*\(([^)]*)\)\s*references\s+([^\s(]+)\s*(\(([^)]*)\))?/i);
      if (t && fk) t.fks.push({ columns: idList(fk[1]), table: lastPart(fk[2]), refColumns: fk[4] ? idList(fk[4]) : [] });
      const pk = st.match(/primary\s+key\s*\(([^)]*)\)/i);
      if (t && pk) t.pk = idList(pk[1]);
      continue;
    }
    if (/^comment\s+on\s+(table|column)/i.test(head)) {
      const m = st.match(/^comment\s+on\s+(table|column)\s+([^\s]+)\s+is\s+/i);
      const text = strLit(st);
      if (!m || text == null) continue;
      if (m[1].toLowerCase() === 'table') { const t = get(lastPart(m[2])); if (t) t.comment = text; }
      else { const parts = m[2].split('.'); const t = get(unq(parts[parts.length - 2] || '')); const c = t?.columns.find((x) => x.name.toLowerCase() === unq(parts[parts.length - 1]).toLowerCase()); if (c) c.comment = text; }
      continue;
    }
    if (/^insert\s+into/i.test(head)) {
      const m = st.match(/^insert\s+into\s+([^\s(]+)\s*(\(([^)]*)\))?\s*values\s*/i);
      const t = m && get(lastPart(m[1]));
      if (!t || !m) { warnings.push(st.slice(0, 60)); continue; }
      const cols = m[3] ? idList(m[3]) : t.columns.map((c) => c.name);
      let pos = m[0].length;
      for (let k = 0; k < 2000; k++) {
        const g = inner(st, pos);
        if (!g) break;
        const vals = splitTop(g[0], ',').map(parseValue);
        t.rows.push(Object.fromEntries(cols.map((c, i) => [c, vals[i] ?? null])));
        pos = g[1];
      }
      continue;
    }
    if (/^(create\s+(unique\s+)?index|drop|set|begin|commit|use|create\s+(schema|database|extension|sequence|type))/i.test(head)) continue;
    warnings.push(st.slice(0, 60));
  }
  // 대상 열을 적지 않은 외래키는 대상 테이블의 기본키를 가리킨다.
  for (const t of tables.values()) for (const fk of t.fks) if (!fk.refColumns.length) fk.refColumns = get(fk.table)?.pk ?? [];
  return { tables: [...tables.values()], warnings };
}
