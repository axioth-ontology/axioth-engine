// Validate the bytes that will be written. A filename, declared kind or a
// single schema triple cannot certify the rest of a file.
import { Parser } from 'n3';
import sparqljs from 'sparqljs';
import { kindOf } from '@axioth/core/file-kinds';

export function localOnly(): never {
  throw new Error('Local-only data or unsupported definition. Use a separate folder with model and CQ definitions only.');
}

const schemaTypes = new Set([
  'owl:Ontology', 'owl:Class', 'owl:ObjectProperty', 'owl:DatatypeProperty', 'owl:AnnotationProperty',
  'owl:FunctionalProperty', 'owl:InverseFunctionalProperty', 'owl:TransitiveProperty', 'owl:SymmetricProperty',
  'owl:Restriction', 'rdfs:Class', 'rdfs:Datatype', 'rdf:Property', 'sh:NodeShape', 'sh:PropertyShape', 'rr:TriplesMap',
]);
const predicates = new Set([
  'rdfs:subClassOf', 'rdfs:subPropertyOf', 'rdfs:domain', 'rdfs:range', 'rdfs:isDefinedBy',
  'owl:imports', 'owl:inverseOf', 'owl:equivalentClass', 'owl:equivalentProperty', 'owl:disjointWith',
  'owl:onProperty', 'owl:someValuesFrom', 'owl:allValuesFrom', 'owl:cardinality', 'owl:minCardinality', 'owl:maxCardinality',
  'sh:targetClass', 'sh:property', 'sh:path', 'sh:class', 'sh:datatype', 'sh:minCount', 'sh:maxCount', 'sh:nodeKind',
  'rr:logicalTable', 'rr:tableName', 'rr:subjectMap', 'rr:predicateObjectMap', 'rr:predicateMap', 'rr:objectMap',
  'rr:template', 'rr:column', 'rr:class', 'rr:predicate', 'rr:datatype', 'rr:termType', 'rr:parentTriplesMap',
  'rr:joinCondition', 'rr:child', 'rr:parent',
]);
function term(iri: string) {
  if (!iri.startsWith('http://www.w3.org/')) return '';
  return iri.replace('http://www.w3.org/1999/02/22-rdf-syntax-ns#', 'rdf:')
    .replace('http://www.w3.org/2000/01/rdf-schema#', 'rdfs:')
    .replace('http://www.w3.org/2002/07/owl#', 'owl:')
    .replace('http://www.w3.org/ns/shacl#', 'sh:').replace('http://www.w3.org/ns/r2rml#', 'rr:');
}
function schema(text: string) {
  const triples = new Parser({ format: 'Turtle' }).parse(text);
  const defined = new Set<string>();
  for (const q of triples) {
    const p = term(q.predicate.value);
    if (!['NamedNode','BlankNode'].includes(q.subject.termType) || !['NamedNode','BlankNode','Literal'].includes(q.object.termType)) return false;
    if (p === 'rdfs:label' || p === 'rdfs:comment') {
      if (q.object.termType !== 'Literal') return false;
      continue;
    }
    if (q.object.termType === 'Literal' && !['owl:cardinality', 'owl:minCardinality', 'owl:maxCardinality',
      'sh:minCount', 'sh:maxCount', 'rr:tableName', 'rr:column', 'rr:template', 'rr:child', 'rr:parent'].includes(p)) return false;
    if (p === 'rdf:type' ? q.object.termType !== 'NamedNode' || !schemaTypes.has(term(q.object.value)) : !predicates.has(p)) return false;
    defined.add(q.subject.id);
  }
  return triples.length > 0 && triples.every(q => defined.has(q.subject.id));
}

function query(text: string) {
  try {
    const parsed = new sparqljs.Parser().parse(text);
    return parsed.type === 'query' && !/"(?:type":"values"|values":)/.test(JSON.stringify(parsed));
  } catch { return false; }
}

type Dict = Record<string, unknown>;
function fields(value: unknown, keys: string, nested: Record<string, (v: unknown) => boolean> = {}): value is Dict {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([k, v]) =>
    Object.hasOwn(nested, k) ? nested[k](v) : k.length > 0 && keys.split(' ').includes(k) && (v === null || typeof v !== 'object'));
}
const list = (test: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.every(test);
export function definitionModel(v: unknown) {
  return fields(v, 'format version title purpose lang ns updated', {
    things: x => Array.isArray(x) && !x.length,
    extraData: x => x === '',
    classes: list(x => fields(x, 'name label parent comment reuse')),
    props: list(x => fields(x, 'name label kind domain range required single inverse reuse')),
    questions: list(x => fields(x, 'id text priority held ok reason', {
      asks: list(a => fields(a, 'from via to')),
      sparql: q => q === '' || (typeof q === 'string' && query(q)),
    })),
  }) && Object.hasOwn(v, 'things');
}

export function definitionPath(path: string) {
  return typeof path === 'string' && !/[\\%?#\p{Cc}]/u.test(path) &&
    !path.split('/').some(s => !s || /^(?:\.{1,2}|data|samples?|snapshots?|rows?)$/i.test(s)) &&
    /(?:\.(?:ttl|turtle|rq|sparql)|(?:^|\/)(?:manifest|rules)\.json)$/i.test(path);
}
export function definitionFile(file: unknown) {
  if (!fields(file, 'path text kind')) return false;
  const { path, text, kind } = file;
  if (typeof path !== 'string' || !definitionPath(path) || typeof text !== 'string' || (kind !== undefined && kind !== kindOf(path, text))) return false;
  try {
    if (/\.(rq|sparql)$/i.test(path)) return query(text);
    if (/\.json$/i.test(path)) {
      const json = JSON.parse(text);
      // Refuse duplicate keys too. JSON.parse alone would hide earlier values.
      const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => token.startsWith('"') ? token : '');
      if (compact !== JSON.stringify(json)) return false;
      if (/rules\.json$/i.test(path)) return fields(json, '', { chains: list(c => fields(c, 'left right result')) });
      return list(c => fields(c, 'id question file priority'))(json);
    }
    return schema(text);
  } catch { return false; }
}
