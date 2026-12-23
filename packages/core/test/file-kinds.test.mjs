// 파일 종류 판별과 올리기 필터. 서버, 브라우저, CLI가 같은 답을 내야 하므로 경계를 적어 둔다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KINDS, MAX_FILE, MODEL_KINDS, isModelFile, kindOf, readable } from '@axioth/core/file-kinds';

test('kindOf reads the kind from the path and, where the path is not enough, from the text', () => {
  assert.equal(kindOf('ontology/library.ttl'), 'ontology');
  assert.equal(kindOf('vendor/schema.ttl', 'sh:NodeShape'), 'vendor');
  assert.equal(kindOf('queries/manifest.json'), 'manifest');
  assert.equal(kindOf('rules/rules.json'), 'rules');
  assert.equal(kindOf('queries/Q1.RQ'), 'query');
  assert.equal(kindOf('mappings/a.ttl', '<#m> a rr:TriplesMap .'), 'mapping');
  assert.equal(kindOf('mappings/codes.ttl', 'x a skos:ConceptScheme .'), 'codes');
  assert.equal(kindOf('ontology/codes.ttl', 'x a skos:ConceptScheme .'), 'ontology');
  assert.equal(kindOf('ontology/shapes.ttl', 'x a sh:NodeShape .'), 'shapes');
  assert.equal(kindOf('ontology/hub-alignment.ttl'), 'alignment');
  assert.equal(kindOf('ontology/data/snapshot.nt'), 'data');
  assert.equal(kindOf('reports/cq.json', '{"checkedAt":"…","results":[]}'), 'verification');
  assert.equal(kindOf('package.json', '{}'), 'json');
  assert.equal(kindOf('README.md'), 'other');
  for (const kind of MODEL_KINDS) assert.ok(KINDS.includes(kind));
});

test('isModelFile keeps what makes up the model and leaves other JSON and text out', () => {
  // CLI가 따로 들고 있던 복사본과 같은 답을 낸다.
  const old = (path, text) => {
    const lower = path.toLowerCase();
    const name = lower.split('/').pop();
    if (/(^|\/)vendor\//.test(lower)) return true;
    if (name === 'manifest.json' || name === 'rules.json') return true;
    if (/\.(rq|sparql|ttl|turtle|nt|n3|owl|rdf|jsonld|trig)$/.test(name)) return true;
    return name.endsWith('.json') && /"checkedAt"/.test(text) && /"results"/.test(text);
  };
  const report = '{"checkedAt":"2026-12-01","results":[]}';
  const cases = [
    ['a.ttl', ''], ['A.OWL', ''], ['q/x.rq', ''], ['q/x.sparql', ''], ['x.jsonld', ''], ['x.trig', ''], ['data/s.nt', ''], ['m.ttl', 'rr:TriplesMap'],
    ['vendor/readme.md', ''], ['vendor/x.json', '{}'], ['manifest.json', ''], ['deep/rules.json', ''],
    ['reports/r.json', report], ['reports/r.json', '{"results":[]}'], ['package.json', '{}'], ['tsconfig.json', ''],
    ['README.md', ''], ['schema.sql', ''], ['notes.txt', ''], ['a.csv', ''], ['x.yaml', ''], ['x.shacl', ''],
  ];
  for (const [path, text] of cases) assert.equal(isModelFile(path, text), old(path, text), path);
  assert.equal(isModelFile('a.ttl'), true);
  assert.equal(isModelFile('reports/r.json'), false);
});

test('readable skips tool folders and files over the limit', () => {
  assert.equal(readable('ontology/a.ttl', 10), true);
  assert.equal(readable('ontology/a.ttl', MAX_FILE), true);
  assert.equal(readable('ontology/a.ttl', MAX_FILE + 1), false);
  assert.equal(readable('node_modules/x/a.ttl', 10), false);
  assert.equal(readable('.git/config', 10), false);
  assert.equal(readable('dist/a.ttl', 10), false);
  assert.equal(readable('image.png', 10), false);
});
