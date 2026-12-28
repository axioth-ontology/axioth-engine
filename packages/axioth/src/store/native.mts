import { defaultGraphs } from './graph-store.mjs';
import type { GraphStore, StoreFiles, Binding, SelectJSON, AskJSON } from './graph-store.mjs';
import type { Rule } from '@axioth/core/inference';
import type { EngineOptions } from './native-process.mjs';

interface Load {
  home: string;
  own: boolean;
  keep: boolean;
  graphs: string[];
  blanks: boolean;
  names: Map<string, string> | null;
  made?: string[] | null;
  derived?: string;
  bytes?: number;
}

// 네이티브 Oxigraph로 만든 GraphStore. 적재본의 N-Quads 파일을 디스크 색인(RocksDB)으로 한 번 만들어 적재본 폴더에 함께 두고, 질의마다 그 색인을 읽기 전용으로 연다.
//   <적재본 폴더>/native-<엔진의 판>/db/          색인
//   <적재본 폴더>/native-<엔진의 판>/index.json   다 만들었다는 표시와 그래프의 이름들. 이것이 없으면 만들다 만 것이다
// 색인은 파일에서 언제든 다시 만들 수 있는 것이다. 적재본의 내용(파일과 manifest)은 어느 저장소로 만들든 같다.
// 다 만든 색인은 고치지 않는다: 여러 프로세스가 함께 읽는다. 사실을 더해야 하면(SHACL용 계층 사실) 옆에 사본을 만들어 거기에 쓴다.
//
// 빈 노드: 엔진은 파일을 넣을 때마다 빈 노드에 새 이름을 붙인다. 그래서 빈 노드가 있는 파일들은 한 흐름으로 이어 넣고(같은 이름이 한 노드가 되게),
// 원래 이름을 따로 둔 그래프(NAMES)에 적어 둔다. 답과 파생 파일에는 원래 이름을 돌려준다. 그 그래프는 데이터셋에 넣지 않으므로 질의에 보이지 않는다.
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ruleAsk, ruleConstruct, ruleUpdate, termSparql } from '@axioth/core/inference';
import { queryForm } from '@axioth/core/sparql-read';
import { readJson, withLock } from '../config.mjs';
import { runRules } from './derive.mjs';
import { VERSION, alive, requireEngine } from './engine.mjs';
import { MEMORY, runEngine } from './native-process.mjs';
import { Unreadable, rewriteQuery } from './native-query.mjs';

export const INDEX = `native-${VERSION}`;
export const ENGINE = `oxigraph ${VERSION} (native)`;
const NAMES = 'urn:axioth:blank-names', NAME = 'urn:axioth:blank-name';
const TYPE = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>';
/** 빈 노드가 든 파생 사실을 한 번에 더하는 수. 엔진의 갱신은 한 번의 것을 모두 메모리에 쌓는다(사실 하나에 2KB쯤). */
const BATCH = 100_000;
/** 이보다 큰 자료(파일의 바이트)로 만든 색인은 다 만든 뒤 한 번 정리한다. 나눠 넣은 조각이 합쳐져 질의가 몇 배 빨라지고 디스크도 준다(1,000만 사실에서 31초가 들고, 조인 하나가 9.6초에서 1.8초로). 작은 것은 얻는 것이 없다. */
const TIDY = 20 * 1024 * 1024;
const FORMAT = { SELECT: 'json', ASK: 'json', CONSTRUCT: 'nt', DESCRIBE: 'nt' };

/** 죽은 프로세스가 남긴 작업 폴더를 치운다. @param dir 적재본들이 든 폴더 */
async function sweepScratch(dir: string) {
  for (const name of await readdir(dir).catch(() => [])) { const pid = Number(/^\.scratch-(\d+)-/.exec(name)?.[1]); if (pid && !alive(pid)) await rm(join(dir, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
}

/** 파일에 빈 노드일 수 있는 글("_:")이 있는가. 리터럴 안의 것도 걸리지만, 느린 길로 갈 뿐 결과는 같다. */
async function mentionsBlank(path: string) {
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    if (chunk.includes('_:') || (tail.length && tail[0] === 95 && chunk[0] === 58)) return true;
    tail = chunk.subarray(-1);
  }
  return false;
}
const blanksIn = (line: string) => [/^_:(\S+)/.exec(line)?.[1], /^\S+ \S+ _:(\S+)/.exec(line)?.[1]].filter((v): v is string => Boolean(v));
/** N-Triples 한 줄의 빈 노드 이름을 바꾼다. 주어와 목적어 자리만 본다(리터럴 안의 글은 그대로). */
const renameBlanks = (line: string, names: Map<string, string>) => line.replace(/^_:(\S+)/, (all, b) => (names.has(b) ? '_:' + names.get(b) : all)).replace(/^(\S+ \S+ )_:(\S+)/, (all, head, b) => (names.has(b) ? `${head}_:${names.get(b)}` : all));

/** 조각으로 온 글을 줄 경계에서 끊어 넘긴다. */
function byLines(onLines: (text: string) => void | Promise<void>) {
  let rest = Buffer.alloc(0);
  return {
    push(chunk: Buffer) { const all = rest.length ? Buffer.concat([rest, chunk]) : chunk; const cut = all.lastIndexOf(10) + 1; rest = Buffer.from(all.subarray(cut)); return cut ? onLines(all.toString('utf8', 0, cut)) : undefined; },
    end: () => (rest.length ? onLines(rest.toString('utf8') + '\n') : undefined),
  };
}

/** paramtag: 작업 폴더의 이름에 넣을 말(graph-store.mjs의 dropScratch) */
export async function nativeStore({ tag }: { tag?: string } = {}): Promise<GraphStore> {
  const file = await requireEngine();
  /** type가 든 폴더. own: 이 저장소가 만들어 고칠 수 있는 것. keep: 닫을 때 남길 것 */
  const loads = new Map<string, Load | null>();
  let sync: ReturnType<typeof import('./native-sync.mjs').syncEngine> | null = null;
  const get = (id: string) => { const s = loads.get(id); if (!s) throw new Error(`적재본 ${id}가 저장소에 없습니다.`); return s; };
  // 색인의 자리는 실행 폴더 기준으로 준다: 경로에 어떤 글자가 있어도 엔진에는 ASCII 이름만 간다.
  const engine = (s: Load, args: string[], options: Omit<EngineOptions, 'cwd'> = {}) => runEngine(file, [args[0], '--location', 'db', ...args.slice(1)], { cwd: s.home, ...options });
  const ask = async (s: Load, text: string, format = 'json') => engine(s, ['query', '--results-format', format], { input: text });
  const rowsOf = async (s: Load, text: string): Promise<Binding[]> => {
    const json: SelectJSON = JSON.parse(await ask(s, text));
    return json.results.bindings;
  };
  const from = (graphs: string[]) => graphs.map((g) => `FROM <${g}>`).join(' ');

  /** 파일들로 색인을 만든다. home은 비어 있는 새 폴더다. */
  async function build(home: string, files: StoreFiles) {
    const list = [files.data, files.model, files.derived].filter((f): f is string => Boolean(f));
    let bytes = 0;
    const plain: string[] = [], blank: string[] = [];
    for (const path of list) { bytes += (await stat(path)).size; (await mentionsBlank(path) ? blank : plain).push(path); }
    // 넣는 동안 임시 파일까지 파일의 세 배쯤 쓴다. 반쯤 쓰다 디스크를 채우기 전에 멈춘다.
    const disk = await statfs(home);
    if (disk.bavail * disk.bsize < bytes * 3) throw new Error(`디스크가 모자랍니다: 색인을 만들려면 ${(bytes * 3 / 1e9).toFixed(1)}GB쯤이 비어 있어야 합니다(지금 ${(disk.bavail * disk.bsize / 1e9).toFixed(1)}GB).`);
    const s: Load = { home, own: true, keep: false, graphs: [], blanks: blank.length > 0, names: null, bytes };
    if (plain.length) await engine(s, ['load', '--format', 'nq', ...plain.flatMap((path) => ['--file', path])]);
    if (blank.length) {
      await engine(s, ['load', '--format', 'nq', '--non-atomic'], { input: async (write) => {
        const seen = new Set<string>();
        for (const path of blank) {
          const lines = byLines((text) => {
            let named = '';
            if (text.includes('_:')) for (const line of text.split('\n')) if (line.includes('_:')) for (const b of blanksIn(line)) if (!seen.has(b)) { seen.add(b); named += `_:${b} <${NAME}> "${b}" <${NAMES}> .\n`; }
            return write(text + named);
          });
          for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) await lines.push(chunk);
          await lines.end();
        }
      // 여러 파일과 이름을 이어 넣은 흐름의 줄 번호는 파일의 줄이 아니다.
      } }).catch((e: unknown) => { if (!(e instanceof Error)) throw e; throw new Error(e.message.replace(/ at line \d+/, '')); });
    }
    s.graphs = (await rowsOf(s, 'SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }')).map((r) => r.g.value).filter((g) => g !== NAMES).sort();
    return s;
  }
  const mark = async (s: Load) => {
    if ((s.bytes ?? 0) > TIDY) await engine(s, ['optimize']);
    await writeFile(join(s.home, 'index.json'), JSON.stringify({ engine: ENGINE, graphs: s.graphs, blanks: s.blanks }, null, 2) + '\n');
  };
  async function scratch(near: string) {
    await sweepScratch(near);
    const home = join(near, `.scratch-${process.pid}-${tag ? tag + '-' : ''}${randomBytes(4).toString('hex')}`);
    await mkdir(home, { mode: 0o700 });
    return home;
  }
  async function stored(home: string): Promise<Load | null> {
    const about = await readJson<{ engine: string; graphs: string[]; blanks: boolean }>(join(home, 'index.json')).catch(() => null);
    return about?.engine === ENGINE && Array.isArray(about.graphs) ? { home, own: false, keep: true, graphs: about.graphs, blanks: Boolean(about.blanks), names: null } : null;
  }
  const tidy = async (s: Load) => { for (const f of await readdir(s.home).catch(() => [])) if (/^fresh-\d+\.nt$/.test(f)) await rm(join(s.home, f), { force: true }); };
  const drop = async (s: Load) => { if (s.own && !s.keep) await rm(s.home, { recursive: true, force: true, maxRetries: 5 }); };

  /** 엔진이 붙인 이름 → 파일의 이름. 빈 노드가 답에 나올 때만 읽는다. */
  const parseNames = (csv: string) => new Map(csv.split(/\r?\n/).slice(1).filter(Boolean).map((l): [string, string] => { const [key, value] = l.replace(/^_:/, '').split(','); return [key, value]; }));
  const NAMES_QUERY = `SELECT ?b ?n WHERE { GRAPH <${NAMES}> { ?b <${NAME}> ?n } }`;
  const namesOf = async (s: Load) => (s.names ??= s.blanks ? parseNames(await ask(s, NAMES_QUERY, 'csv')) : new Map<string, string>());

  /** 엔진이 문법 오류를 냈거나 우리가 읽지 못한 글이면, 내장 엔진(같은 판)이 원래 글에서 가리키는 자리를 말한다. */
  const syntaxOf = (oxigraph: typeof import('oxigraph'), e: unknown, sparql: string) => {
    if (!(e instanceof Error)) return e;
    if (!(e instanceof Unreadable) && !/^error at \d+:\d+/.test(e.message)) return e;
    let known = true;
    try { new oxigraph.Store().query(sparql); } catch (own) { if (own instanceof Error && /^error at \d+:\d+/.test(String(own?.message))) return new Error(String(own.message)); known = false; }
    return new Error(`이 글은 디스크 저장소가 읽지 못합니다: ${e instanceof Unreadable ? e.message : '엔진이 읽는 꼴로 다시 쓰지 못했습니다'}. ${known ? '문법은 맞습니다. ' : ''}다른 꼴로 적거나 내장 저장소로 만든 적재본에 물으세요. SPARQL 1.2의 새 문법과 IRI 안의 \\u 표기가 그렇습니다.`);
  };
  const wasm = async () => (await import('oxigraph')).default;

  /** 이 저장소가 고칠 수 있는 색인으로. 함께 쓰는 색인이면 사본을 만든다(엔진의 백업은 바뀌지 않는 조각을 하드 링크로 잇는다). */
  async function writable(id: string) {
    const s = get(id);
    if (s.own) return s;
    const home = await scratch(dirname(dirname(s.home)));
    await engine(s, ['backup', '--destination', join(home, 'db')]);
    const copy = { ...s, home, own: true, keep: false };
    loads.set(id, copy);
    return copy;
  }

  async function fill(id: string, files: StoreFiles, { index }: { index?: string | null } = {}) {
    const at = dirname(files.data);
    let s;
    if (index) {
      // 새 적재본: 만들고 있는 폴더 안에 만든다. seal이 불려야 다 만든 것이 된다.
      await mkdir(join(index, INDEX), { mode: 0o700 });
      s = { ...(await build(join(index, INDEX), files)), keep: true };
    } else if (index === null) {
      const home = await scratch(dirname(at));
      try { s = await build(home, files); } catch (e) { await rm(home, { recursive: true, force: true, maxRetries: 5 }); throw e; }
    } else {
      const place = join(at, INDEX);
      s = await stored(place);
      if (!s) {
        // 색인이 없거나 만들다 만 것이다. 파일로 다시 만들어 한 번에 옮겨 놓는다. 그 사이 다른 프로세스가 만들었으면 그것을 쓴다.
        console.error('디스크 저장소의 색인을 적재본의 파일로 다시 만듭니다. 큰 자료면 몇 분 걸립니다.');
        const home = await scratch(dirname(at));
        try {
          await mark(await build(home, files));
          // 바꿔 놓는 일은 한 번에 하나만: 확인한 뒤 지우는 사이에 다른 프로세스가 놓은 멀쩡한 색인을 지우지 않게 한다. 만드는 일(몇 분)은 잠그지 않는다.
          await withLock(`index-${id}.lock`, async () => {
            if (await stored(place)) return;
            await rm(place, { recursive: true, force: true, maxRetries: 5 });
            await rename(home, place);
          }, { waitMs: 120_000, staleMs: 300_000 });
          s = await stored(place);
        } finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
      }
    }
    if (loads.has(id)) await drop(get(id));
    loads.set(id, s);
  }

  return {
    kind: 'native',
    engine: ENGINE,
    /** 파일을 다루다 난 오류의 글에는 절대 경로가 든다. 짝지은 페이지로도 가므로 파일의 이름만 말한다. */
    put: (id, files, options) => fill(id, files, options).catch((e: NodeJS.ErrnoException) => { throw e.syscall ? new Error(`적재본의 파일을 다루지 못했습니다(${e.code}${e.path ? `, ${basename(e.path)}` : ''}).`) : e; }),
    has: (id) => loads.has(id),
    async count(id, graph) { return Number((await rowsOf(get(id), `SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${graph}> { ?s ?p ?o } }`))[0].n.value); },
    async query(id, sparql, { graphs, maxRows } = {}) {
      const form = queryForm(sparql);
      if (form !== 'SELECT' && form !== 'ASK' && form !== 'DESCRIBE' && form !== 'CONSTRUCT') throw new Error('SELECT, ASK, CONSTRUCT, DESCRIBE 질의가 아닙니다.');
      const s = get(id), select = form === 'SELECT';
      let text;
      try {
        const written = rewriteQuery(sparql, { graphs: graphs ?? s.graphs, ...(maxRows ? { maxRows: maxRows + 1 } : {}) });
        // 그래프를 내는 질의의 상한은 줄로 건다: 하나 더 받으면 엔진을 끝낸다.
        text = await engine(s, ['query', '--results-format', FORMAT[form]], { input: written, memory: MEMORY, ...(maxRows && FORMAT[form] === 'nt' ? { lines: maxRows + 1 } : {}) });
      } catch (e) { throw syntaxOf(await wasm(), e, sparql); }
      if (form === 'CONSTRUCT' || form === 'DESCRIBE') return { form, ntriples: s.blanks && /(^|\n)_:|> _:/.test(text) ? await renamed(s, text) : text };
      if (form === 'ASK') {
        const json: AskJSON = JSON.parse(text);
        return { form, value: json.boolean };
      }
      const json: SelectJSON = JSON.parse(text);
      const rows = json.results.bindings;
      const blank = rows.flatMap((r) => Object.values(r)).filter((t) => t.type === 'bnode');
      if (blank.length && s.blanks) { const names = await namesOf(s); for (const t of blank) t.value = names.get(t.value) ?? t.value; }
      return { form, variables: json.head.vars, rows: select && maxRows ? rows.slice(0, maxRows) : rows, ...(maxRows ? { truncated: rows.length > maxRows } : {}) };
    },
    /**
     * 규칙을 실행해 파생 사실을 파생 그래프에 쓴다. 차례와 상한은 내장 저장소와 같은 코드다(derive.mjs).
     * 규칙 하나의 결과를 질의로 뽑아 파일에 쓰고 대량으로 넣는다. 갱신(INSERT)으로 하면 엔진이 그 결과를 모두 메모리에 쌓고, 뒤의 질의마다 기록(WAL)을 다시 읽는다.
     */
    async derive(id, { rules, loop, graphs, limits }) {
      const s = await writable(id);
      // 만든 사실의 파일들을 dump할 때까지 둔다: 엔진에게 다시 내려 쓰게 하는 것보다 훨씬 빠르다.
      s.made = [];
      const sources = [graphs.data, graphs.model, graphs.derived].filter((v): v is string => Boolean(v));
      // 규칙의 전제에 나오는 술어와 클래스가 그래프에 없거나, 지난번에 돌린 뒤로 바뀌지 않았으면 더 만들 것이 없다: 프로세스를 띄우지 않는다.
      const changed = new Map<string, number>(), last = new Map<string, number>();
      let tick = 1;
      for (const r of await rowsOf(s, `SELECT DISTINCT ?p ${from(sources)} WHERE { ?s ?p ?o }`)) changed.set(`<${r.p.value}>`, tick);
      for (const r of await rowsOf(s, `SELECT DISTINCT ?c ${from(sources)} WHERE { ?x ${TYPE} ?c FILTER(isIRI(?c)) }`)) changed.set(`${TYPE} <${r.c.value}>`, tick);
      const keysOf = (rule: Rule, t: Rule['head']) => {
        const listed = rule.values?.iris.map((i) => `<${i}>`) ?? [];
        if (t.p === rule.values?.name) return listed;
        if (t.p !== TYPE || (t.o.startsWith('?') && t.o !== rule.values?.name)) return [t.p];
        return (t.o === rule.values?.name ? listed : [t.o]).map((c) => `${TYPE} ${c}`);
      };
      const idle = (rule: Rule) => {
        const at = rule.body.map((t) => Math.max(0, ...keysOf(rule, t).map((k) => changed.get(k) ?? 0)));
        return at.some((x) => !x) || Math.max(...at) <= (last.get(rule.id) ?? 0);
      };
      const touched = (rule: Rule) => { tick++; changed.set(rule.head.p, tick); if (rule.head.p === TYPE) changed.set(`${TYPE} ${rule.head.o}`, tick); };
      const headCount = async (rule: Rule) => Number((await rowsOf(s, `SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${graphs.derived}> { ${rule.head.s} ${rule.head.p} ${rule.head.o} } }`))[0].n.value);
      const place = (name: string) => join(s.home, name);
      /** 뽑아 두고 아직 넣지 않은 결과: 파일과, 그 사실들의 열쇠. 넣는 일은 한 번에 드는 품이 크므로, 다음 규칙이 그 사실을 보지 않으면 모아서 넣는다. */
      const waiting = { files: new Array<string>(), keys: new Set<string>() };
      let files = 0;
      const flush = async () => {
        if (!waiting.files.length) return;
        await engine(s, ['load', ...waiting.files.flatMap((f) => ['--file', f]), '--format', 'nt', '--graph', graphs.derived]);
        s.made?.push(...waiting.files.splice(0));
        waiting.files = [];
        waiting.keys.clear();
      };
      const headKey = (rule: Rule) => (rule.head.p === TYPE && !rule.head.o.startsWith('?') ? `${TYPE} ${rule.head.o}` : rule.head.p);
      const wait = (file: string, rule: Rule) => { waiting.files.push(file); waiting.keys.add(headKey(rule)); };
      /** 이 규칙이 보는 것(전제와, 이미 있는지 볼 결론)에 아직 넣지 않은 사실이 있는가. */
      const needs = (rule: Rule) => [headKey(rule), ...rule.body.flatMap((t) => keysOf(rule, t))].some((k) => waiting.keys.has(k) || (k === TYPE ? [...waiting.keys].some((w) => w.startsWith(TYPE)) : k.startsWith(TYPE) && waiting.keys.has(TYPE)));
      try {
        const result = await runRules({ rules, loop, limits }, {
          more: async (rule: Rule) => { await flush(); const json: AskJSON = JSON.parse(await ask(s, ruleAsk(rule).replace(/^ASK /, () => `ASK ${from(sources)} `))); return json.boolean; },
          async schema(facts) {
            const missing = new Set((await rowsOf(s, `SELECT ?s ?p ?o ${from(sources)} WHERE { VALUES (?s ?p ?o) { ${facts.map((r) => `(${r.head.s} ${r.head.p} ${r.head.o})`).join(' ')} } FILTER NOT EXISTS { ?s ?p ?o } }`)).map((r) => [r.s, r.p, r.o].map(termSparql).join(' ')));
            const added = facts.map((r) => (missing.delete(`${r.head.s} ${r.head.p} ${r.head.o}`) ? 1 : 0));
            if (added.includes(1)) {
              const name = `fresh-${files++}.nt`;
              await writeFile(place(name), facts.filter((_, i) => added[i]).map((r) => `${r.head.s} ${r.head.p} ${r.head.o} .\n`).join(''));
              waiting.files.push(name);
              await flush();
              facts.forEach((r, i) => { if (added[i]) touched(r); });
            }
            return added;
          },
          async apply(rule, room) {
            if (rule.body.length && idle(rule)) return 0;
            const started = tick, name = `fresh-${files++}.nt`;
            let added = 0;
            if (!rule.body.length || needs(rule)) await flush();
            if (!rule.body.length) {
              // 계층 사실을 하나씩 넣는 것은 상한이 그 수보다도 작을 때뿐이다.
              const before = await headCount(rule);
              await engine(s, ['update'], { input: ruleUpdate(rule, { derived: graphs.derived, sources, limit: room }) });
              added = await headCount(rule) - before;
            } else {
              // 결론의 술어(타입이면 클래스)가 아직 어디에도 없으면, 이미 있는 사실인지 하나씩 볼 것이 없다.
              // 결과는 엔진이 파일에 바로 쓴다: 표준 출력으로는 잘게 끊어 써서 두 배 넘게 걸린다.
              await engine(s, ['query', '--results-format', 'nt', '--results-file', name], { input: ruleConstruct(rule, { sources, limit: room, unseen: !changed.has(headKey(rule)) }) });
              for await (const chunk of createReadStream(place(name), { highWaterMark: 4 * 1024 * 1024 })) for (let at = -1; (at = chunk.indexOf(10, at + 1)) >= 0;) added++;
              const blank = s.blanks && added > 0 && await mentionsBlank(place(name));
              if (added && !blank) wait(name, rule);
              else await rm(place(name), { force: true });
              if (added && blank) {
                await flush();
                s.made = null;
                // 빈 노드가 든 사실은 파일로 넣으면 다른 노드가 된다. 갱신으로, 나눠서 더한다.
                const before = await headCount(rule);
                added = 0;
                for (let more = true; more && added < room;) {
                  await engine(s, ['update'], { input: ruleUpdate(rule, { derived: graphs.derived, sources, limit: Math.min(BATCH, room - added) }) });
                  // 갱신의 기록(WAL)을 색인으로 옮긴다. 두면 뒤의 질의가 모두 그것을 다시 읽는다.
                  await engine(s, ['optimize']);
                  const now = await headCount(rule) - before;
                  more = now - added === BATCH;
                  added = now;
                }
              }
            }
            // 자기 결과를 전제로 삼는 규칙은 다시 돌아야 하므로, 시작할 때의 눈금을 적는다.
            last.set(rule.id, started);
            if (added) touched(rule);
            return added;
          },
        });
        await flush();
        s.derived = graphs.derived;
        if (result.derived && !s.graphs.includes(graphs.derived)) s.graphs = [...s.graphs, graphs.derived].sort();
        return result;
      } catch (e) { s.made = null; await tidy(s); throw e; }
    },
    /** 내장 저장소의 view와 같은 창. 다른 스레드가 엔진을 돌리는 동안 이 스레드를 세워, 기다리지 않고 답하는 꼴을 지킨다. */
    async view(id, { graphs } = {}) {
      const s = get(id);
      sync ??= (await import('./native-sync.mjs')).syncEngine();
      const oxigraph = await wasm();
      const names = await namesOf(s);
      const scope = graphs ?? s.graphs;
      const runner = sync;
      const run = (text: string, format: string) => runner.run(file, ['query', '--location', 'db', '--results-format', format], { cwd: s.home, input: text, memory: MEMORY });
      const KIND = { uri: 'NamedNode', bnode: 'BlankNode', literal: 'Literal' };
      const nt = (text: string) => (names.size ? text.split('\n').map((l) => renameBlanks(l, names)).join('\n') : text);
      return {
        query(sparql) {
          const form = queryForm(sparql);
          let text;
          try { text = run(rewriteQuery(sparql, { graphs: scope }), form === 'DESCRIBE' || form === 'CONSTRUCT' ? FORMAT[form] : FORMAT.SELECT); } catch (e) { throw syntaxOf(oxigraph, e, sparql); }
          if (form === 'CONSTRUCT' || form === 'DESCRIBE') return nt(text);
          if (form === 'ASK') {
            const json: AskJSON = JSON.parse(text);
            return json.boolean;
          }
          const json: SelectJSON = JSON.parse(text);
          return json.results.bindings.map((row) => new Map(json.head.vars.filter((v) => row[v]).map((v) => [v, { termType: KIND[row[v].type], value: row[v].type === 'bnode' ? names.get(row[v].value) ?? row[v].value : row[v].value }])));
        },
        dump: () => nt(run(`CONSTRUCT { ?s ?p ?o } ${from(defaultGraphs(scope))} WHERE { ?s ?p ?o }`, 'nt')),
      };
    },
    async dump(this: GraphStore, id, graph, write) {
      const s = get(id), names = await namesOf(s);
      let count = 0;
      const lines = byLines((text) => {
        let out = '';
        for (const line of text.split('\n')) if (line) { count++; out += `${(names.size ? renameBlanks(line, names) : line).slice(0, -2)} <${graph}> .\n`; }
        return write(out);
      });
      if (s.made?.length && graph === s.derived) for (const f of s.made) for await (const chunk of createReadStream(join(s.home, f), { highWaterMark: 1024 * 1024 })) await lines.push(chunk);
      else await engine(s, ['dump', '--graph', graph, '--format', 'nt'], { onData: (chunk) => lines.push(chunk) });
      await lines.end();
      const inside = await this.count(id, graph);
      if (inside !== count) throw new Error(`그래프를 내려 쓰다 수가 어긋났습니다: 색인 ${inside}개, 파일 ${count}개.`);
      return count;
    },
    async seal(id) { const s = get(id); s.made = null; await tidy(s); await mark(s); },
    async remove(id) { const s = loads.get(id); loads.delete(id); if (s) await drop(s); },
    async close() {
      const all = [...loads.values()];
      loads.clear();
      await sync?.close();
      sync = null;
      for (const s of all) if (s) await drop(s);
    },
  };

  async function renamed(s: Load, text: string) { const names = await namesOf(s); return text.split('\n').map((l) => renameBlanks(l, names)).join('\n'); }
}
