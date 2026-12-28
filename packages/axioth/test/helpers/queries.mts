// 두 저장소의 답을 견주는 시험들이 함께 쓰는 자료와 질의.
export const MODEL = `:Novel rdfs:subClassOf :Book . :Book rdfs:subClassOf :Work . :wrote owl:inverseOf :writtenBy . :writtenBy rdfs:range :Author ; rdfs:domain :Book .
  :near a owl:SymmetricProperty . :partOf a owl:TransitiveProperty . :email rdfs:subPropertyOf :contact . :inRegion owl:propertyChainAxiom ( :livesIn :partOf ) . :Thing2 owl:equivalentClass :Work .`;
export const DATA = String.raw`:n1 a :Novel ; :writtenBy :kim ; :title "하나" , "One"@en-GB , "tab\tquote\"\\back\nline" ; :price 12.50 , "012"^^xsd:integer , 1e3 , true ; :on "2026-02-30"^^xsd:date .
  :n2 a :Novel ; :writtenBy _:ghost ; :title "Two"@en ; :price "1.50"^^xsd:decimal . _:ghost :name "이름 없는 사람" ; :near _:other ; :livesIn :gu . _:other :near _:other2 .
  :kim :name "김" ; :email "kim@x" ; :livesIn :gu ; :near :lee . :lee :livesIn :si . :gu :partOf :si . :si :partOf :do . :do :partOf :gu .
  :n3 a :Book ; :title "_:not a blank node" , "" ; :size "5"^^:cm . <http://e/한글/경로?q=1&r=%20> a :Work ; :title "x" .
  :o1 :size2 100 ; :paid true ; :note "줄\u2028바꿈" . :o2 :size2 5 ; :paid false ; :note "문단\u2029바꿈" . :o3 :size2 200 ; :paid false .`;
export const QUERIES = [
  'SELECT * WHERE { ?s ?p ?o }', 'SELECT ?g (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g',
  'PREFIX : <http://e/> SELECT ?b ?t WHERE { ?b a :Work OPTIONAL { ?b :title ?t FILTER(lang(?t) = "en") } }',
  'PREFIX : <http://e/> SELECT ?b (SUM(?x) AS ?t) (AVG(?x) AS ?a) (GROUP_CONCAT(STR(?x); separator="|") AS ?c) WHERE { SELECT ?b ?x WHERE { ?b :price ?x FILTER(isNumeric(?x)) } ORDER BY ?x } GROUP BY ?b HAVING (COUNT(?x) > 0) (SUM(?x) > 1)',
  'PREFIX : <http://e/> SELECT ?a ?b WHERE { ?a :partOf+/^:livesIn? ?b }', 'PREFIX : <http://e/> SELECT ?a ?b WHERE { ?a (:near|^:near)* ?b . ?a :name ?n }',
  'PREFIX : <http://e/> SELECT ?a WHERE { ?a a :Book MINUS { ?a a :Novel } }', 'PREFIX : <http://e/> SELECT ?a WHERE { ?a a :Book FILTER NOT EXISTS { ?a :writtenBy ?w } }',
  'PREFIX : <http://e/> SELECT * WHERE { VALUES (?a ?z) { (:n1 UNDEF) (UNDEF 3) } ?a :title ?t BIND(STRLEN(?t) + COALESCE(?z, 0) AS ?k) }',
  'SELECT ?o WHERE { ?s ?p ?o FILTER(isLiteral(?o) && REGEX(STR(?o), "[a-z]", "i")) } ORDER BY DESC(STR(?o)) LIMIT 5 OFFSET 1',
  'SELECT (1/0 AS ?bad) (xsd:integer("7") AS ?x) (NOW() > "2000-01-01T00:00:00Z"^^xsd:dateTime AS ?y) (IF(BOUND(?q), 1, 2) AS ?z) WHERE {}',
  'PREFIX : <http://e/> ASK { :kim a :Author }', 'ASK { ?s <http://e/nothing> ?o }', 'BASE <http://e/> SELECT ?t WHERE { <n1> <title> ?t . }',
  'PREFIX : <http://e/> CONSTRUCT { ?w :by ?a . ?a :named ?n } WHERE { ?w :writtenBy ?a OPTIONAL { ?a :name ?n } }', 'PREFIX : <http://e/> CONSTRUCT WHERE { ?a :near ?b }', 'PREFIX : <http://e/> DESCRIBE :kim :n2',
  'PREFIX : <http://e/> SELECT DISTINCT ?c WHERE { { ?x a ?c } UNION { ?c rdfs:subClassOf ?d } GRAPH ?g { ?c ?any ?thing } }',
].map((q) => `PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>\n${q}`);
/** 다시 쓰는 일이 뜻을 바꾼 적이 있거나 바꾸기 쉬운 것들(native-query.mjs). 자료는 위의 DATA다. */
export const REWRITTEN = Object.fromEntries(Object.entries({
  'an expression on the left of IN': [
    'SELECT ?s ?a WHERE { ?s :size2 ?a ; :paid ?p FILTER((?p || ?a > 50) IN (false)) }', 'SELECT ?s ?a WHERE { ?s :size2 ?a ; :paid ?p FILTER((?a > 50 && ?p) NOT IN (true)) }',
    'SELECT ?s WHERE { ?s :size2 ?a FILTER((?a = 5) IN (true)) }', 'SELECT ?s WHERE { ?s :size2 ?a FILTER((?a + 1) IN (6, 7)) }', 'SELECT ?s WHERE { ?s :paid ?p FILTER(((?p) IN (true)) IN (false)) }',
    'SELECT ?s WHERE { ?s :paid ?p FILTER((EXISTS { ?s :size2 5 }) NOT IN (true, ?p)) }', 'SELECT ?s (((?p || false) IN (true)) AS ?x) WHERE { ?s :paid ?p }',
  ],
  'BASE and relative IRIs': [
    'BASE <http://e/x/y> SELECT (COUNT(*) AS ?n) WHERE { ?o <../size2> ?a }', 'BASE <http://e> SELECT (COUNT(*) AS ?n) WHERE { ?o <size2> ?a }', 'BASE <http://e/x?q=a/b> SELECT ?o WHERE { ?o <./size2> ?a }',
    'BASE <http://f/x> SELECT ?o WHERE { ?o <//e/size2> ?a }', 'BASE <http://e/x/> PREFIX q: <../> SELECT ?o WHERE { ?o q:size2 ?a }',
    'BASE <http://e/x/> BASE <y/> SELECT (IRI("w") AS ?x) (URI("../v") AS ?y) (<z> AS ?z) WHERE {}', 'BASE <http://e/x/> SELECT ?o WHERE { ?o ?p ?a FILTER(?p = IRI("../size2")) }',
  ],
  'line separators and other rare characters in a literal': [
    'SELECT ?s WHERE { ?s :note ?t FILTER(?t = "줄\u2028바꿈") }', 'SELECT ?s WHERE { ?s :note "문단\u2029바꿈" }', "SELECT (STRLEN('''a\nb\r\n\u2028  c\u0085d''') AS ?n) WHERE {}", 'CONSTRUCT { ?s :knows ?s . ?s :said "하나\u2028둘\u2029셋\\n넷" } WHERE { ?s :paid true }',
    String.raw`SELECT ("\U0001F600\U0000FFFF\u00e9" AS ?x) ("\\u0041\t\"" AS ?y) (GROUP_CONCAT(?z; separator="\u2028\n") AS ?w) WHERE { VALUES ?z { 1 2 } }`,
  ],
  'an empty CONSTRUCT template': ['CONSTRUCT { } WHERE { ?o :size2 ?a }', 'CONSTRUCT {} { ?o ?p ?a }', 'CONSTRUCT WHERE { }'],
  'inverse and repeated paths': ['SELECT ?o ?a WHERE { ?o ^(^:size2) ?a }', 'SELECT ?a ?b WHERE { ?a (^:partOf)+ ?b }', 'SELECT ?a ?b WHERE { ?a ^(:partOf*) ?b }', 'SELECT ?a ?b WHERE { ?a ((:partOf?)*)+ ?b }', 'SELECT ?a ?b WHERE { ?a !(:partOf|^:near|a) ?b }', 'SELECT ?a ?b WHERE { ?a (!^:near)?/:livesIn ?b }', 'SELECT ?a ?b WHERE { ?a ^(^(^:near)) ?b }'],
  'blank nodes whose names look alike': ['SELECT ?a ?b WHERE { _:x :near ?a . _:e_x :partOf ?b }', 'SELECT ?a ?b WHERE { [] :near ?a . _:g_0 :partOf ?b . _:e_g_0 :size2 5 }'],
  'groups inside groups, and VALUES': [
    'SELECT ?x WHERE { ?x a :Book { FILTER(BOUND(?x)) } }', 'SELECT ?x WHERE { { { ?x a :Book } } UNION { { { SELECT ?x WHERE { ?x :size2 5 } } } } FILTER EXISTS { { ?x ?p ?o } } }',
    'SELECT ?x WHERE { ?x a :Book FILTER NOT EXISTS { { FILTER(?x = :n3) } } }', 'SELECT ?x ?y WHERE { VALUES (?x ?y) { } }', 'SELECT * WHERE { VALUES () { () () } }', 'SELECT * WHERE { VALUES $x { UNDEF 1 } }', 'SELECT ?x WHERE { ?x a :Book } VALUES (?x ?z) { (:n1 UNDEF) }',
  ],
}).map(([name, list]) => [name, list.map((q) => q.replace(/^((?:(?:BASE|PREFIX) [^>]*> )*)/, '$1PREFIX : <http://e/> '))]));
