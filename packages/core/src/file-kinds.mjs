// 프로젝트 파일의 종류와, 올리기가 받는 파일. 순수 함수라 서버, 브라우저, CLI(axioth push)가 같은 판단을 한다.
// Axioth Workspace의 lib/file-kinds.js를 옮겨 왔다. CLI가 따로 들고 있던 복사본 대신 이 파일 하나를 쓴다.

/** 파일 하나의 크기 한도(바이트). */
export const MAX_FILE = 5 * 1024 * 1024;
/** 글로 읽을 수 있는 파일의 확장자. */
export const TEXT = /\.(ttl|turtle|nt|n3|owl|rdf|trig|jsonld|rq|sparql|json|md|txt|sql|ya?ml|csv|shacl)$/i;
/** 도구와 의존성 폴더에는 프로젝트 파일이 없다. */
export const SKIP = /(^|\/)(\.git|\.venv|venv|node_modules|__pycache__|\.ruff_cache|\.pytest_cache|\.mypy_cache|\.next|dist|build|\.DS_Store)(\/|$)/;

/**
 * 읽어 볼 만한 글 파일인가: 도구 폴더 밖이고 한도보다 작다.
 * @param {string} path @param {number} size
 */
export const readable = (path, size) => TEXT.test(path) && !SKIP.test(path) && size <= MAX_FILE;

/** 모델을 이루는 종류: 폴더나 zip을 올릴 때 남기는 것. 그 밖의 JSON과 글은 뺀다. */
export const MODEL_KINDS = ['ontology', 'alignment', 'vendor', 'shapes', 'rules', 'manifest', 'query', 'mapping', 'codes', 'data', 'verification'];

/**
 * 경로와 내용으로 파일의 종류를 정한다.
 * @param {string} path @param {string} [text]
 */
export function kindOf(path, text = '') {
  const lower = path.toLowerCase();
  const name = lower.split('/').pop();
  if (/(^|\/)vendor\//.test(lower)) return 'vendor';
  if (name === 'manifest.json') return 'manifest';
  if (name === 'rules.json') return 'rules';
  if (/\.(rq|sparql)$/.test(name)) return 'query';
  if (/\.(ttl|turtle|nt|n3|owl|rdf|jsonld|trig)$/.test(name)) {
    if (/\brr:TriplesMap\b|r2rml#TriplesMap/.test(text)) return 'mapping';
    if (/kmap:sourceColumn|skos:ConceptScheme/.test(text) && /(^|\/)mappings?\//.test(lower)) return 'codes';
    if (/\bsh:(NodeShape|PropertyShape)\b|shacl#(NodeShape|PropertyShape)/.test(text)) return 'shapes';
    if (/alignment/.test(name)) return 'alignment';
    if (/(^|\/)data\//.test(lower)) return 'data';
    return 'ontology';
  }
  if (name.endsWith('.json') && /"checkedAt"/.test(text) && /"results"/.test(text)) return 'verification';
  if (name.endsWith('.json')) return 'json';
  return 'other';
}
export const KINDS = ['ontology', 'alignment', 'vendor', 'shapes', 'rules', 'manifest', 'query', 'mapping', 'codes', 'data', 'verification', 'json', 'other'];

/**
 * 올리기가 받는 모델 파일인가. 내용을 주지 않으면 경로만으로 판단한다(JSON 판정 보고서는 내용이 있어야 알 수 있다).
 * @param {string} path @param {string} [text]
 */
export const isModelFile = (path, text = '') => MODEL_KINDS.includes(kindOf(path, text));
