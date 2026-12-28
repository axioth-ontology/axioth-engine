// R2RML mappings and code tables read for display: per TriplesMap what it reads and which property each
// value comes from; per code table which code means which term. Pure and isomorphic.
// Moved here from the Axioth Workspace app (lib/r2rml.js), where the Mapping tab uses it.
// This is a summary for people. To run a mapping, read it with r2rml-plan.mjs, which keeps everything
// the W3C Recommendation defines (graph maps, shortcut properties, full IRIs) and rejects invalid documents.
import { Parser } from 'n3';
import { TRIPLES_MAP_PROPERTIES } from './file-kinds.mjs';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RR = 'http://www.w3.org/ns/r2rml#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';

const local = (iri) => iri.replace(/^.*[#/]/, '');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Tables a SQL query reads (FROM and JOIN targets; not `IS DISTINCT FROM`). */
export const tablesOf = (sql) =>
  [...new Set([...sql.matchAll(/(?<!DISTINCT\s+)\b(?:FROM|JOIN)\s+([A-Za-z_][\w.]*)/gi)].map((m) => m[1].toLowerCase()))].filter(
    (t) => !['select', 'lateral', 'unnest'].includes(t),
  );

/** The source a mapping file belongs to: the folder under mappings/ (mappings/acme/x.ttl → acme). */
export function sourceOf(path) {
  const parts = path.split('/');
  const i = parts.findIndex((p) => /^mappings?$/.test(p));
  return i >= 0 && parts.length > i + 2 ? parts[i + 1] : parts.at(-1).replace(/\..*$/, '');
}

// SQL written inside triple quotes keeps the file's indentation; take the common indent off.
function dedent(sql) {
  const lines = sql.replace(/^\s*\n|\s+$/g, '').split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  return lines.map((l) => l.slice(indent)).join('\n');
}

function parse(text, path) {
  return new Parser({ baseIRI: 'file:///' + path }).parse(text);
}

function lineOf(text, name, tail) {
  // prefix:Name, <#Name> or <…/Name>, then `tail` on the same line.
  const re = new RegExp('^\\s*(?:\\S*[:#/])?' + esc(name) + '>?\\s+' + tail);
  const i = text.split('\n').findIndex((l) => re.test(l));
  return i >= 0 ? i + 1 : null;
}

/**
 * TriplesMaps of an R2RML file: what is typed rr:TriplesMap, and what has a property only a TriplesMap has.
 * The type is optional in the Recommendation; r2rml-plan.mjs reads the same ones.
 */
export function readMapping(text, path) {
  const quads = parse(text, path);
  const out = (s, p) => quads.filter((q) => q.subject.equals(s) && q.predicate.value === RR + p).map((q) => q.object);
  const one = (s, p) => out(s, p)[0];
  const termMap = (m) => {
    if (!m) return null;
    if (one(m, 'parentTriplesMap'))
      return {
        kind: 'parent',
        value: local(one(m, 'parentTriplesMap').value),
        joins: out(m, 'joinCondition').map((j) => ({ child: one(j, 'child')?.value, parent: one(j, 'parent')?.value })),
      };
    const kind = ['column', 'template', 'constant'].find((k) => one(m, k));
    return {
      kind: kind ?? 'unknown',
      value: kind ? one(m, kind).value : null,
      iri: kind === 'constant' && one(m, kind).termType === 'NamedNode',
      datatype: one(m, 'datatype')?.value ?? null,
      language: one(m, 'language')?.value ?? null,
      termType: one(m, 'termType')?.value?.replace(RR, '') ?? null,
    };
  };
  const properties = new Set(TRIPLES_MAP_PROPERTIES.map((p) => RR + p));
  const subjects = new Map(quads
    .filter((q) => (q.predicate.value === RDF + 'type' && q.object.value === RR + 'TriplesMap') || properties.has(q.predicate.value))
    .map((q) => [q.subject.id, q.subject]));
  const maps = [...subjects.values()]
    .map((tm) => {
      const lt = one(tm, 'logicalTable');
      const sql = lt && one(lt, 'sqlQuery')?.value;
      const tableName = lt && one(lt, 'tableName')?.value?.replace(/"/g, '');
      const sm = one(tm, 'subjectMap');
      const constant = one(tm, 'subject');
      const poms = out(tm, 'predicateObjectMap').map((pom) => ({
        predicates: [
          ...out(pom, 'predicate').map((p) => ({ kind: 'constant', value: p.value, iri: true })),
          ...out(pom, 'predicateMap').map(termMap),
        ],
        objects: [
          ...out(pom, 'object').map((o) => ({ kind: 'constant', value: o.value, iri: o.termType === 'NamedNode' })),
          ...out(pom, 'objectMap').map(termMap),
        ],
      }));
      return {
        id: 'map:' + path + '#' + local(tm.value),
        name: local(tm.value),
        file: path,
        line: lineOf(text, local(tm.value), 'a\\s+rr:TriplesMap') ?? lineOf(text, local(tm.value), ''),
        sql: sql ? dedent(sql) : null,
        tableName: tableName ?? null,
        tables: tableName ? [tableName.toLowerCase()] : sql ? tablesOf(sql) : [],
        subject: sm ? { ...termMap(sm), classes: out(sm, 'class').map((c) => c.value) } : constant ? { kind: 'constant', value: constant.value, iri: true, classes: [] } : null,
        poms,
      };
    });
  return maps;
}

/** Code tables (skos:ConceptScheme with kmap:sourceColumn): each code and the term it means. */
export function readCodes(text, path) {
  const quads = parse(text, path);
  const val = (s, p) => quads.filter((q) => q.subject.equals(s) && q.predicate.value === p).map((q) => q.object);
  const ending = (s, suffix) => quads.filter((q) => q.subject.equals(s) && q.predicate.value.endsWith(suffix)).map((q) => q.object);
  const label = (s) => {
    const ls = val(s, SKOS + 'prefLabel');
    return (ls.find((l) => l.language === 'ko') ?? ls.find((l) => l.language === 'en') ?? ls[0])?.value ?? null;
  };
  const lines = text.split('\n');
  return quads
    .filter((q) => q.predicate.value === RDF + 'type' && q.object.value === SKOS + 'ConceptScheme')
    .map((q) => q.subject)
    .map((scheme) => {
      const concepts = quads
        .filter((q) => q.predicate.value === SKOS + 'inScheme' && q.object.equals(scheme))
        .map((q) => q.subject)
        .map((c) => {
          const notation = val(c, SKOS + 'notation')[0]?.value ?? local(c.value);
          const i = lines.findIndex((l) => l.includes('"' + notation + '"'));
          return {
            id: c.value,
            notation,
            label: label(c),
            exact: val(c, SKOS + 'exactMatch').map((o) => o.value),
            close: [...val(c, SKOS + 'closeMatch'), ...val(c, SKOS + 'broadMatch'), ...val(c, SKOS + 'narrowMatch')].map((o) => o.value),
            line: i >= 0 ? i + 1 : null,
          };
        });
      const column = ending(scheme, 'sourceColumn')[0]?.value ?? null;
      return {
        id: 'codes:' + path + '#' + local(scheme.value),
        name: local(scheme.value),
        file: path,
        line: lineOf(text, local(scheme.value), 'a\\s+skos:ConceptScheme'),
        label: label(scheme),
        column,
        table: column?.split('.')[0]?.toLowerCase() ?? null,
        rowFilter: ending(scheme, 'rowFilter')[0]?.value ?? null,
        fallback: ending(scheme, 'default')[0]?.value ?? null,
        concepts,
      };
    });
}

/**
 * Everything the Mapping tab shows, grouped by source: [{source, maps, codes, errors}].
 * Files that fail to parse are listed in `errors` with the message.
 */
export function readSources(files) {
  const by = new Map();
  const at = (s) => by.get(s) ?? by.set(s, { source: s, maps: [], codes: [], errors: [] }).get(s);
  for (const f of files ?? []) {
    if (f.kind !== 'mapping' && f.kind !== 'codes') continue;
    const group = at(sourceOf(f.path));
    try {
      if (f.kind === 'mapping') group.maps.push(...readMapping(f.text, f.path));
      else group.codes.push(...readCodes(f.text, f.path));
    } catch (e) {
      group.errors.push({ file: f.path, message: String(e.message).split('\n')[0] });
    }
  }
  return [...by.values()].sort((a, b) => a.source.localeCompare(b.source));
}
