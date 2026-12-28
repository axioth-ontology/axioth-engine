// 모델·매핑 파일의 내용 해시. 적재본이 무엇으로 만들어졌는지 적을 때와, 페이지가 프로젝트의 지금 파일과 견줄 때 같은 함수를 쓴다.
// 순수 함수라 브라우저와 Node에서 같이 돈다(WebCrypto).
//
// 파일 바이트의 SHA-256만으로는 모자라다. 스키마에서 만든 온톨로지(@axioth/core/draft의 ontologyTurtle)의 머리에는 만든 날짜가 들어가,
// 다음 날 다시 만들면 내용이 같아도 바이트가 다르다. Windows의 git은 줄바꿈을 CRLF로 바꿔 놓기도 한다.
// 그래서 아래 셋만 지우고 센다. 그 밖의 것(주석, 빈칸, 문장의 차례)이 다르면 다른 파일이다:
// 뜻이 같은데 다르다고 하는 쪽이, 다른데 같다고 하는 쪽보다 낫다.

/** 규칙의 이름. 해시 앞에 붙는다. contentText를 바꾸려면 이 이름을 바꾼다. */
export const CONTENT_RULE = 'axioth-content/1';

// 온톨로지 머리 문장(<IRI> a owl:Ontology ; …) 안에서, 줄 하나를 차지하는 dcterms:created의 날짜. 다른 대상의 dcterms:created는 자료이므로 건드리지 않는다.
const CREATED = /^(<[^<>\s]*> a owl:Ontology ;\n(?:[ \t][^\n]* ;\n)*?[ \t]+dcterms:created )"\d{4}-\d{2}-\d{2}"(?=\^\^xsd:date [;.]$)/m;

/**
 * 해시를 세는 글: 맨 앞의 BOM을 떼고, CRLF를 LF로 바꾸고, 온톨로지 머리의 만든 날짜를 빈 글("")로 바꾼다.
 * @param {string} text 파일의 글(UTF-8로 읽은 것)
 */
export const contentText = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(CREATED, '$1""');

/**
 * 내용 해시: "axioth-content/1:" 뒤에 contentText의 UTF-8 바이트의 SHA-256(소문자 16진수).
 * 앞의 규칙 이름이 다른 두 값은 견줄 수 없다(다르다는 뜻이 아니다).
 * @param {string} text @returns {Promise<string>}
 */
export async function contentHash(text: string) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(contentText(text)));
  return `${CONTENT_RULE}:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
