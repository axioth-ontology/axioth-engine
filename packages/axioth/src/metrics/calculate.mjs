// Only validated identifiers enter SPARQL. Dimension values never enter a query.
export function requireMetric(ok, error, status = 400) {
  if (!ok) throw { status, error };
}

const name = (s) => typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(s) && !(s in Object.prototype);
const label = (s) => typeof s === 'string' && s.length <= 160 && s.trim() === s && s.length > 0 && !/\p{Cc}/u.test(s);

export function compile(input) {
  const { id, version, title, unit, type, dimensions, formula } = input ?? {};
  requireMetric(name(id) && Number.isSafeInteger(version) && version > 0 && label(title) && label(unit) && name(type), 'invalid_definition');
  requireMetric(Array.isArray(dimensions) && (formula?.kind === 'ratio' || dimensions.length > 0) && dimensions.length <= 12 &&
    dimensions.every(name) && new Set(dimensions).size === dimensions.length && !dimensions.includes('unit'), 'invalid_dimensions');
  if (formula?.kind === 'ratio') {
    const { date, numerator, denominator, inputUnit, precision } = formula;
    const fields = [date, numerator, denominator];
    requireMetric(Object.keys(formula).length === 6 && new Set(fields).size === 3 &&
      fields.every(k => name(k) && !dimensions.includes(k) && k !== 'unit') &&
      label(inputUnit) && ['%', '1'].includes(unit) && Number.isInteger(precision) &&
      precision >= 0 && precision <= 6, 'invalid_formula');
    return { definition: { id, version, title, unit, type, dimensions, formula }, measures: [numerator, denominator] };
  }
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
  return { definition: { id, version, title, unit, type, dimensions, formula }, terms, measures: terms.map(t => t.field) };
}

function fieldsOf({ definition, measures }) {
  const fields = new Set([...definition.dimensions, 'unit', ...measures]);
  if (definition.formula.kind === 'ratio') fields.add(definition.formula.date);
  return fields;
}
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

function calendar(period) {
  const { start, end } = period ?? {};
  const day = 86400000;
  requireMetric(validDimension('asOf', start) && validDimension('asOf', end) &&
    Object.keys(period).length === 2 && start <= end && Date.parse(end) - Date.parse(start) < 366 * day, 'invalid_period');
  const days = new Map();
  for (let time = Date.parse(start); time <= Date.parse(end); time += day) {
    const date = new Date(time).toISOString().slice(0, 10);
    days.set(date, { date, count: 0, numerator: null, denominator: null });
  }
  return days;
}

// Round the exact quotient once, including half ties, before converting to JSON.
function ratioValue(numerator, denominator, precision, unit) {
  requireMetric(denominator > 0, 'zero_denominator');
  const scale = 10 ** precision;
  const dividend = BigInt(numerator) * BigInt(scale) * (unit === '%' ? 100n : 1n);
  const divisor = BigInt(denominator);
  const rounded = (dividend + divisor / 2n) / divisor;
  const value = Number(rounded) / scale;
  requireMetric(Number.isSafeInteger(Number(rounded)) &&
    value.toFixed(precision).replace('.', '') === rounded.toString().padStart(precision + 1, '0'), 'overflow');
  return value;
}

export function calculate({ definition, terms, measures }, dimensions, snapshot, { explain = false, maxRows = 10000, period } = {}) {
  const { id, version, formula, unit, type, dimensions: keys } = definition;
  requireMetric(dimensions && typeof dimensions === 'object' && !Array.isArray(dimensions) &&
    Object.keys(dimensions).length === keys.length && keys.every(k => Object.hasOwn(dimensions, k) && validDimension(k, dimensions[k])), 'invalid_dimensions');
  const { records, loadId, classIri, properties } = snapshot;
  const ratio = formula.kind === 'ratio';
  requireMetric(ratio || period === undefined, 'invalid_period');
  const days = ratio ? calendar(period) : null;
  const inputs = Object.fromEntries(measures.map(field => [field, 0]));
  const subjects = [];
  for (const [subject, row] of records) {
    requireMetric(keys.every(k => validDimension(k, row[k])), 'missing_dimension');
    if (!keys.every(k => row[k] === dimensions[k])) continue;
    if (ratio) {
      requireMetric(validDimension('asOf', row[formula.date]), 'missing_dimension');
      if (!days.has(row[formula.date])) continue;
    }
    requireMetric(row.unit === (ratio ? formula.inputUnit : unit), 'unit_mismatch');
    subjects.push(subject);
    requireMetric(subjects.length <= maxRows, 'row_limit');
    for (const field of Object.keys(inputs)) {
      requireMetric(Object.hasOwn(row, field), 'missing_value');
      requireMetric(/^[+-]?\d+$/.test(row[field]) && Number.isSafeInteger(Number(row[field])), 'invalid_number');
      requireMetric(!ratio || Number(row[field]) >= 0, 'invalid_number');
      inputs[field] += Number(row[field]);
      requireMetric(Number.isSafeInteger(inputs[field]), 'overflow');
    }
    if (ratio) {
      const day = days.get(row[formula.date]);
      day.count++;
      day.numerator = (day.numerator ?? 0) + Number(row[formula.numerator]);
      day.denominator = (day.denominator ?? 0) + Number(row[formula.denominator]);
    }
  }
  requireMetric(subjects.length, 'no_match', 404);
  const source = { type, count: subjects.length, loadId, classIri, properties };
  const result = { id, version, dimensions, unit, formula, source, ...(explain ? { inputs, subjects: subjects.sort() } : {}) };
  if (ratio) {
    const numerator = inputs[formula.numerator], denominator = inputs[formula.denominator];
    const value = ratioValue(numerator, denominator, formula.precision, unit);
    return { ...result, value, period, numerator, denominator, daily: [...days.values()] };
  }
  let value = 0;
  for (const { field, sign } of terms) {
    value += sign * inputs[field];
    requireMetric(Number.isSafeInteger(value), 'overflow');
  }
  return { ...result, value };
}

export function verify(plan, checks, data) {
  requireMetric(Array.isArray(checks) && checks.length >= 1 && checks.length <= 20, 'invalid_checks');
  const results = checks.map(check => {
    const { question, dimensions, expected, period, expectedNumerator, expectedDenominator } = check ?? {};
    requireMetric(label(question) && (plan.definition.formula.kind === 'ratio'
      ? Number.isFinite(expected) && expected >= 0 && Number(expected.toFixed(plan.definition.formula.precision)) === expected
      : Number.isSafeInteger(expected)), 'invalid_checks');
    const totals = expectedNumerator !== undefined || expectedDenominator !== undefined;
    requireMetric(!totals || (plan.definition.formula.kind === 'ratio' &&
      Number.isSafeInteger(expectedNumerator) && expectedNumerator >= 0 &&
      Number.isSafeInteger(expectedDenominator) && expectedDenominator > 0), 'invalid_checks');
    try {
      const { value, numerator, denominator } = calculate(plan, dimensions, data, { period });
      const passed = value === expected && (!totals || (numerator === expectedNumerator && denominator === expectedDenominator));
      return { question, passed, actual: value, ...(totals ? { numerator, denominator } : {}) };
    } catch (e) {
      if (!e.error) throw e;
      return { question, passed: false, error: e.error };
    }
  });
  return { passed: results.every(r => r.passed), results, loadId: data.loadId };
}
