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
const R2RML = 'http://www.w3.org/ns/r2rml#';
/** 이것이 술어로 쓰인 주어는 TriplesMap이다: R2RML에서 rr:TriplesMap이라고 적는 것은 필수가 아니다. */
export const TRIPLES_MAP_PROPERTIES = ['logicalTable', 'subjectMap', 'subject', 'predicateObjectMap'];
/**
 * Turtle 글에 R2RML의 TriplesMap이 있는가. 용어의 이름이 나오는 것으로는 모자라고(주석, 글, R2RML을 설명하는 온톨로지), 술어 자리에 있어야 한다.
 * 파서를 쓰지 않고 낱말로 끊어 본다: 뒤쪽이 깨진 매핑도 매핑으로 알아보고, 이 파일은 의존성 없이 남는다.
 */
function hasTriplesMap(text) {
    if (!text.includes(R2RML) || !TRIPLES_MAP_PROPERTIES.some((p) => text.includes(p)))
        return false;
    // 글과 주석과 IRI를 한 번에 훑어, 글 안의 것을 낱말로 보지 않는다. 닫히지 않은 글은 줄이나 파일의 끝까지로 본다(같은 자리를 되풀이해 훑지 않는다). R2RML의 IRI는 <> 뒤에 이름을 붙여 남긴다.
    const plain = text.replace(/(?:"""(?:\\[^]|"{0,2}[^"\\])*(?:"""|"{0,2}$)|'''(?:\\[^]|'{0,2}[^'\\])*(?:'''|'{0,2}$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?)(?:@[\w-]+|\^\^(?:<[^<>\s]*>|[^\s;,.[\]()]+))?|<([^<>"{}|^`\s]*)>|#[^\n]*/g, (all, iri) => (all[0] === '#' ? ' ' : iri === undefined ? ' "" ' : ` <>${iri.startsWith(R2RML) ? iri.slice(R2RML.length) || '=' : ''} `));
    const prefixes = new Set();
    const body = plain.replace(/(?:@prefix|\bprefix)\s+([^\s:]*):\s*(<>\S*)\s*\.?|(?:@base|\bbase)\s+<>\S*\s*\.?/gi, (_, name, iri) => { if (iri === '<>=')
        prefixes.add(name); return ' . '; });
    const words = (body.match(/[;,[\]()]|[^\s;,[\]()]+/g) ?? []).flatMap((w) => (w.length > 1 && w.endsWith('.') ? [w.slice(0, -1), '.'] : [w]));
    const named = (w) => { const at = w.indexOf(':'); return TRIPLES_MAP_PROPERTIES.includes(w.startsWith('<>') ? w.slice(2) : at >= 0 && prefixes.has(w.slice(0, at)) ? w.slice(at + 1) : ''); };
    const open = [];
    return words.some((w, i) => {
        if (w === '[' || w === '(')
            open.push(w);
        else if (w === ']' || w === ')')
            open.pop() ?? '';
        if (!named(w) || open.at(-1) === '(')
            return false;
        // 술어의 자리: ;나 [의 바로 뒤, 아니면 주어의 뒤이면서 목적어의 앞.
        const before = words[i - 1] ?? '.', after = words[i + 1] ?? '.';
        return before === ';' || before === '[' || (!['.', ',', '('].includes(before) && !['.', ',', ';', ']', ')'].includes(after));
    });
}
/**
 * 경로와 내용으로 파일의 종류를 정한다.
 * @param {string} path @param {string} [text]
 */
export function kindOf(path, text = '') {
    const lower = path.toLowerCase();
    const name = lower.split('/').pop() ?? '';
    if (/(^|\/)vendor\//.test(lower))
        return 'vendor';
    if (name === 'manifest.json')
        return 'manifest';
    if (name === 'rules.json')
        return 'rules';
    if (/\.(rq|sparql)$/.test(name))
        return 'query';
    if (/\.(ttl|turtle|nt|n3|owl|rdf|jsonld|trig)$/.test(name)) {
        if (/\brr:TriplesMap\b|r2rml#TriplesMap/.test(text) || hasTriplesMap(text))
            return 'mapping';
        if (/kmap:sourceColumn|skos:ConceptScheme/.test(text) && /(^|\/)mappings?\//.test(lower))
            return 'codes';
        if (/\bsh:(NodeShape|PropertyShape)\b|shacl#(NodeShape|PropertyShape)/.test(text))
            return 'shapes';
        if (/alignment/.test(name))
            return 'alignment';
        if (/(^|\/)data\//.test(lower))
            return 'data';
        return 'ontology';
    }
    if (name.endsWith('.json') && /"checkedAt"/.test(text) && /"results"/.test(text))
        return 'verification';
    if (name.endsWith('.json'))
        return 'json';
    return 'other';
}
export const KINDS = ['ontology', 'alignment', 'vendor', 'shapes', 'rules', 'manifest', 'query', 'mapping', 'codes', 'data', 'verification', 'json', 'other'];
/**
 * 올리기가 받는 모델 파일인가. 내용을 주지 않으면 경로만으로 판단한다(JSON 판정 보고서는 내용이 있어야 알 수 있다).
 * @param {string} path @param {string} [text]
 */
export const isModelFile = (path, text = '') => MODEL_KINDS.includes(kindOf(path, text));
