# Local business metrics

A metric binds a formula to one RDF class, unit and ordered list of dimensions. The local Engine owns the confirmed versions. Both paired apps and MCP resolve the same definition through `src/metrics/service.mjs` in the CLI package. Each calculation uses the current asserted graph. Compare results only when both version and `source.loadId` match. Pinning a version freezes its formula. Loading new data can change its result.

## Reproduce with synthetic data

From a checkout with dependencies installed, run these commands in a shell.

```sh
engine="$PWD/packages/axioth/bin/axioth.mjs"
project=$(node packages/axioth/test/helpers/metric-demo.mjs)
cd "$project"
export AXIOTH_DATA_DIR="$project/.axioth/data"
node "$engine" serve
```

Pair the browser with `graph:read` and `metrics:write`. The first permission exposes the graph, including metric results, validation cases and references. The second allows confirmation and reference changes and is never remembered. Review the origin and permissions in the terminal. All metric routes require the first permission. Only the two write routes require both. Definitions, cases and references live in the project's local data directory under `metrics/`. The Engine does not publish them. Use synthetic cases when sharing examples.

### Confirm and pin

Send this JSON to `POST /v1/metrics/preview`.

```json
{
  "definition": {
    "id": "available_stock", "version": 1, "title": "Available stock",
    "type": "Stock", "unit": "EA", "dimensions": ["item", "warehouse", "asOf"],
    "formula": "[onHand] - [reserved]"
  },
  "dimensions": {"item":"A","warehouse":"W","asOf":"2026-01-01"}
}
```

Preview and explain return the same shape. A sample response follows with a placeholder load ID.

```json
{
  "id":"available_stock","version":1,"value":80,"unit":"EA",
  "dimensions":{"item":"A","warehouse":"W","asOf":"2026-01-01"},
  "formula":"[onHand] - [reserved]",
  "source":{
    "type":"Stock","count":1,"loadId":"L-example","classIri":"http://e/Stock",
    "properties":{"item":"http://e/item","warehouse":"http://e/warehouse","asOf":"http://e/asOf","unit":"http://e/unit","onHand":"http://e/onHand","reserved":"http://e/reserved"}
  },
  "inputs":{"onHand":100,"reserved":20},"subjects":["http://e/lot1"]
}
```

Send the same definition, preview load ID and 1–20 independently chosen expected answers to `POST /v1/metrics/confirm`. For example, given the request and response above as JavaScript objects, build the body as follows.

```js
const body = {
  definition: request.definition,
  loadId: response.source.loadId,
  checks: [{ question: 'How many EA are available?', dimensions: request.dimensions, expected: 80 }]
}
```

The Engine reruns all supplied checks against one load before making the version active. Confirm publishes an immutable file exclusively, so concurrent confirmations cannot overwrite a version. Numbers start at 1 and increase by one. Consumers should carry forward their cases when drafting a change. Setting version 2 and subtracting `[safetyStock]` gives 70. Keeping 80 returns HTTP 409 with `{"error":"check_failed","passed":false,"results":[{"question":"How many EA are available?","passed":false,"actual":70}],"loadId":"L-example"}`. Confirm with 70 after reviewing the change. A stale load or version returns 409 with `load_changed` or `version_conflict`.

Register a pin with `POST /v1/metrics/reference` and `{"id":"available_stock","version":1,"consumer":"report","key":"daily"}`. The response echoes the pin. Registering the same consumer and key moves it. These are advisory references for impact review. Each caller must send the pinned version on every calculation. Omitting version always selects the highest confirmed version.

| HTTP route under /v1/metrics | Request and response | MCP tool |
| --- | --- | --- |
| GET | `{metrics:[...]}` with all confirmed versions | `axioth_list_metrics` |
| POST /definition | `{id,version?}` returns a definition with active, checks, loadId and references, as do confirmation and list entries | `axioth_get_metric` |
| POST /calculate | `{id,version?,dimensions}` returns the example without inputs and subjects | `axioth_calculate_metric` |
| POST /explain | Same arguments, includes totals per field and source subjects | `axioth_explain_metric` |
| POST /check | `{id,version?}` returns `{passed,loadId,results:[{question,passed,actual?,error?}]}` | HTTP only |

MCP exposes read operations only. List and definition omit checks, references and load IDs. Calculation and explanation require a person to enable row values. Matching masked fields or exceeding the project row cap refuses the entire result. MCP returns the result inside `structuredContent.data`. Its audit log records counts without arguments or results. In the same directory and environment, run `node "$engine" mcp` for stdio. Only use `--allow-rows` when the receiving AI service may see these values.

## Integer calculation contract

- Use identifiers starting with an ASCII letter or underscore and continuing with letters, digits or underscores, up to 64 characters. Object prototype keys are reserved. Only bracketed field names joined by binary plus or minus are accepted, up to 32 terms and 512 characters. No functions, code, query fragments or constants are evaluated. For another example use `Sales`, dimension `day`, unit `USD` and `[gross] - [refund]`.
- Class and property names match case-sensitive IRI tails after slash, hash or colon. Ambiguous namespaces, blank subjects, repeated values on a subject and nonliteral or language-tagged fields are rejected. Use one stable subject IRI per source record. RDF collapses identical triples. Distinct subjects at the same dimensions contribute independently, so deduplicate business keys upstream.
- Supply exactly the declared 1–12 dimensions as strings. The reserved time dimension `asOf` requires an exact calendar date in YYYY-MM-DD. There is no nearest-date fallback. A missing dimension prevents safe filtering. No matches return 404. Every matched row needs the exact `unit` and all measures. Missing values never become zero. All measures share the row unit. Use integer lexical forms and safe integer totals. Express fractions in smaller units upstream.
- The Engine sums each field across matching subjects before evaluating the linear expression. It rejects sample loads, truncated scans above 100,000 bindings and more than 10,000 matched subjects. Inference does not add stock. Source identity and measures come from the same query.
- Run `axioth cq run --metrics --json` after refresh to check every confirmed version, including older pins. It emits IDs, load IDs and pass flags without row values and exits 1 on a regression. This separate mode leaves the ordinary CQ manifest and verdict records untouched. The repository tests run via `node --test packages/axioth/test/metrics.test.mjs packages/axioth/test/serve.test.mjs`.

## Period ratios

Use the same preview, confirmation, calculation, explanation and regression routes. For a return rate, send this preview body.

```json
{
  "definition": {
    "id": "return_rate", "version": 1, "title": "Return rate",
    "type": "Orders", "unit": "%", "dimensions": ["shop"],
    "formula": {
      "kind": "ratio", "date": "day", "numerator": "returned",
      "denominator": "sold", "inputUnit": "EA", "precision": 2
    }
  },
  "dimensions": {"shop": "A"},
  "period": {"start": "2024-02-28", "end": "2024-03-02"}
}
```

The date and both measures are distinct property names outside the exact dimensions. Use `dimensions: []` in the definition and `dimensions: {}` in calls for a whole-class ratio. The required period includes both calendar dates (YYYY-MM-DD), up to 366 days. Integer formulas reject a period. Use the same dimensions and period with `{id, version}` for HTTP or MCP calculation and explanation.

Each matching subject must have the declared input unit and two nonnegative safe integers. The Engine sums each field across the period, divides the totals, multiplies by 100 for `%` or 1 for dimensionless unit `1`, then rounds half up once to 0–6 decimal places. It never averages daily ratios. JSON numbers can omit trailing zeros. Unsafe totals or unrepresentable scaled results fail with `overflow`.

Both operations include `period`, `numerator`, `denominator` and chronological `daily` entries with date, subject count and both totals. For missing dates count is zero and both totals are null. Observed zero counts retain numeric zeros. Only observed rows contribute. Check coverage against your work calendar before interpreting the result. No rows yield `no_match`, a zero period denominator yields `zero_denominator`, and missing measures yield `missing_value`. Explanation also includes the input fields and sorted subject IRIs.

For the test fixture in `metrics.test.mjs`, confirm with the preview load ID, definition and this check. The optional pair of expected totals catches changes even if the rounded value stays the same.

```json
{
  "question": "Return rate for shop A?",
  "dimensions": {"shop": "A"},
  "period": {"start": "2024-02-28", "end": "2024-03-02"},
  "expected": 3.13, "expectedNumerator": 1, "expectedDenominator": 32
}
```
