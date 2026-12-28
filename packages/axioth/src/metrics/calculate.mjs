// Only validated identifiers enter SPARQL. Dimension values never enter a query.
export function requireMetric(ok, error, status = 400) {
  if (!ok) throw { status, error };
}

const name = (s) => typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(s) && !(s in Object.prototype);
const label = (s) => typeof s === 'string' && s.length <= 160 && s.trim() === s && s.length > 0 && !/\p{Cc}/u.test(s);

export function compile(input) {
  const { id, version, title, unit, type, dimensions, formula } = input ?? {};
  requireMetric(name(id) && Number.isSafeInteger(version) && version > 0 && label(title) && label(unit) && name(type), 'invalid_definition');
  requireMetric(Array.isArray(dimensions) && dimensions.length > 0 && dimensions.length <= 12 &&
    dimensions.every(name) && new Set(dimensions).size === dimensions.length && !dimensions.includes('unit'), 'invalid_dimensions');
  requireMetric(typeof formula === 'string' && formula.length <= 512, 'invalid_formula');
  const terms = [];
  const token = /\s*([+-]?)\s*\[([A-Za-z_][A-Za-z0-9_]*)\]\s*/y;
  let pos = 0;
  while (pos < formula.length) {
    token.lastIndex = pos;
    const match = token.exec(formula);
    requireMetric(match && Boolean(match[1]) === Boolean(pos) && name(match[2]) && !dimensions.includes(match[2]) && match[2] !== 'unit', 'invalid_formula');
    terms.push({ field: match[2], sign: match[1] === '-' ? -1 : 1 });
    pos = token.lastIndex;
  }
  requireMetric(terms.length > 0 && terms.length <= 32, 'invalid_formula');
  return { definition: { id, version, title, unit, type, dimensions, formula }, terms };
}

const fieldsOf = ({ definition, terms }) => new Set([...definition.dimensions, 'unit', ...terms.map(t => t.field)]);
const local = iri => iri.split(/[/#:]/).at(-1);

export async function snapshot(graph, plan, mask = []) {
  const fields = fieldsOf(plan);
  const { type } = plan.definition;
  const hidden = new Set(mask.flatMap(m => [local(m), m.split('.').at(-1)]));
  requireMetric(![...fields].some(k => hidden.has(k)), 'masked', 403);
  // One asserted snapshot for the whole CQ batch. Never sum a truncated result.
  const sparql = `SELECT ?s ?class ?p ?v WHERE {
    ?s a ?class .
    FILTER(REGEX(STR(?class), "[/#:]${type}$"))
    OPTIONAL { ?s ?p ?v . FILTER(REGEX(STR(?p), "[/#:](${[...fields].join('|')})$")) }
  }`;
  const { result, load } = await graph.ask('query', { sparql, scope: 'asserted', limit: 100000, requireCurrent: true });
  requireMetric(!load.sample && !result.truncated, 'incomplete_source', 409);
  const records = new Map(), properties = new Map(), classes = new Set();
  for (const { s, class: cls, p, v } of result.rows) {
    requireMetric(s.type === 'uri' && cls.type === 'uri', 'invalid_source');
    classes.add(cls.value);
    requireMetric(p && v, 'missing_dimension');
    const key = local(p.value);
    requireMetric(classes.size === 1 && (!properties.has(key) || properties.get(key) === p.value), 'ambiguous_source');
    properties.set(key, p.value);
    if (!records.has(s.value)) records.set(s.value, Object.create(null));
    const row = records.get(s.value);
    requireMetric(!Object.hasOwn(row, key), 'duplicate_value');
    requireMetric(v.type === 'literal' && !v['xml:lang'], 'invalid_value');
    row[key] = v.value;
  }
  return { records, loadId: load.id, classIri: [...classes][0], properties: Object.fromEntries(properties) };
}

function validDimension(key, value) {
  if (!label(value)) return false;
  if (key !== 'asOf') return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
}

export function calculate({ definition, terms }, dimensions, snapshot, explain = false, maxRows = 10000) {
  const { id, version, formula, unit, type, dimensions: keys } = definition;
  requireMetric(dimensions && typeof dimensions === 'object' && !Array.isArray(dimensions) &&
    Object.keys(dimensions).length === keys.length && keys.every(k => Object.hasOwn(dimensions, k) && validDimension(k, dimensions[k])), 'invalid_dimensions');
  const { records, loadId, classIri, properties } = snapshot;
  const inputs = Object.fromEntries(terms.map(t => [t.field, 0]));
  const subjects = [];
  for (const [subject, row] of records) {
    requireMetric(keys.every(k => validDimension(k, row[k])), 'missing_dimension');
    if (!keys.every(k => row[k] === dimensions[k])) continue;
    requireMetric(row.unit === unit, 'unit_mismatch');
    subjects.push(subject);
    requireMetric(subjects.length <= maxRows, 'row_limit');
    for (const field of Object.keys(inputs)) {
      requireMetric(Object.hasOwn(row, field), 'missing_value');
      requireMetric(/^[+-]?\d+$/.test(row[field]) && Number.isSafeInteger(Number(row[field])), 'invalid_number');
      inputs[field] += Number(row[field]);
      requireMetric(Number.isSafeInteger(inputs[field]), 'overflow');
    }
  }
  requireMetric(subjects.length, 'no_match', 404);
  let value = 0;
  for (const { field, sign } of terms) {
    value += sign * inputs[field];
    requireMetric(Number.isSafeInteger(value), 'overflow');
  }
  const source = { type, count: subjects.length, loadId, classIri, properties };
  return { id, version, dimensions, value, unit, formula, source, ...(explain ? { inputs, subjects: subjects.sort() } : {}) };
}

export function verify(plan, checks, data) {
  requireMetric(Array.isArray(checks) && checks.length >= 1 && checks.length <= 20, 'invalid_checks');
  const results = checks.map(check => {
    const { question, dimensions, expected } = check ?? {};
    requireMetric(label(question) && Number.isSafeInteger(expected), 'invalid_checks');
    try {
      const { value } = calculate(plan, dimensions, data);
      return { question, passed: value === expected, actual: value };
    } catch (e) {
      if (!e.error) throw e;
      return { question, passed: false, error: e.error };
    }
  });
  return { passed: results.every(r => r.passed), results, loadId: data.loadId };
}
