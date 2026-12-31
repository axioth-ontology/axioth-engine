import { randomBytes } from 'node:crypto';

export function loadPage(parentOrigin: string | null = null) {
  const nonce = randomBytes(18).toString('base64');
  return new Response(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>내 컴퓨터에서 적재 승인 · Axioth</title>
<style nonce="${nonce}">
body{font:15px/1.58 system-ui,sans-serif;margin:32px auto;padding:0 24px;color:#162e39;max-width:580px}
h1{font-size:24px}strong{color:#146453}fieldset{padding:0;border:0;margin:16px 0}
label{display:block;margin:12px 0}input,button{font:inherit}input:not([type=checkbox]){box-sizing:border-box;width:100%;padding:8px;border:1px solid #a6b9be;border-radius:6px}
button{padding:10px 16px;background:#116453;color:white;border:0;border-radius:7px;cursor:pointer}
button:disabled{opacity:.5}pre,p{overflow-wrap:anywhere;white-space:pre-wrap}pre{max-height:230px;overflow:auto;font-size:13px}
#result,#identity{padding:12px;background:#edf5f4;border-radius:8px}#result:empty{display:none}
[hidden]{display:none!important}body{margin:0 auto;padding:12px;max-width:unset;color:#171717;font-size:14px}
details{margin:10px 0}summary{cursor:pointer;color:#506073}
button{background:#171717;font-weight:600}#identity{padding:0;background:none;color:#526173;font-size:12px;overflow-wrap:anywhere}
#result{background:#f3f6f9;white-space:pre-line}p{margin:8px 0}h1{font-size:17px;margin:0}
</style><h1>적재 범위 확인</h1>
<p id="identity"></p>
<p>신뢰하는 매핑인지 확인하세요. 승인하면 이 프로젝트에 한 번 적재하고 이 사이트에서 12시간 동안 결과를 조회할 수 있습니다.</p>
<details id="options"><summary>고급 설정</summary>
<fieldset id="fields">
<label>기준 IRI<input id="base" placeholder="https://example.org/data/"></label>
<label id="remote" hidden><input id="workspace" type="checkbox"> Workspace 파일 사용</label>
<div id="local"><label>R2RML 매핑<input type="file" multiple accept=".ttl" id="mapping"></label>
<label>온톨로지 (선택)<input type="file" multiple accept=".ttl,.owl,.rdf,.nt,.json" id="ontology"></label></div>
<label><input type="checkbox" id="sample"> 표본만 적재 (논리 테이블당 최대 100행)</label>
<label><input type="checkbox" id="empty"> 빈 문자열을 누락으로 처리 (다른 키 값이 있는 복합 식별자에는 원문 유지)</label>
</fieldset></details>
<details id="review"><summary>테이블과 매핑 보기</summary><pre id="preview"></pre></details>
<p id="result" role="status"></p>
<button id="check">연결과 매핑 점검</button> <button hidden id="approve">한 번 적재 및 조회 승인</button>
<script nonce="${nonce}">
const el=id=>document.getElementById(id);
const params=new URLSearchParams(location.search),origin=params.get('origin'),projectId=params.get('projectId');
const embedded=${Boolean(parentOrigin)};
const peer=embedded?(window.parent===window?null:window.parent):window.opener, show=text=>el('result').textContent=text;
const graphSlot=params.get('graphSlot')||undefined, rowNumber=params.get('rowNumber')==='1';
el('identity').textContent=origin+' · '+projectId+(graphSlot?' · 별도 그래프 '+graphSlot+(rowNumber?' · 임시 행 번호 사용':''):'');
if(graphSlot){el('sample').disabled=true;el('sample').parentElement.hidden=true;}
el('base').value=params.get('base')||'';
el('remote').style.display='none';
let remote,ticket,files=[],revision=0;
async function update(){
  const seq=++revision;el('check').hidden=false;
  ticket=null;el('approve').hidden=true;show('');
  const online=el('workspace').checked;
  el('local').hidden=online;
  files=[];
  const selected=online?remote:await Promise.all(['mapping','ontology'].flatMap(kind=>Array.from(el(kind).files,async f=>({kind,path:f.name,text:await f.text()}))));
  if(seq!==revision)return;
  files=selected;
  el('preview').textContent=files.map(f=>f.path+' ('+f.kind+')'+(f.kind==='mapping'?'\\n'+f.text:'')).join('\\n');
}
el('fields').oninput=async()=>{
  await update();
  if(document.activeElement!==el('base') && files.some(f=>f.kind==='mapping') && el('base').value) await send('check');
};
el('options').open=true;
window.addEventListener('message',e=>{
  if(!peer||e.source!==peer||e.origin!==origin||e.data?.type!=='axioth:load-files'||e.data.projectId!==projectId||remote||ticket||el('fields').disabled)return;
  if(!Array.isArray(e.data.files)||!e.data.files.length)return;
  if(params.get('restore')==='1'||!e.data.files.some(f=>f?.kind==='mapping'))return;
  remote=e.data.files;
  el('workspace').checked=true;
  el('options').open=false;
  update().then(()=>send('check'));
  el('remote').hidden=false;el('remote').style.display='block';
  el('remote').append(' ('+remote.map(f=>f.path).join(', ')+')');
});
const errors={storage:'Docker 디스크 공간과 쓰기 권한을 확인하세요.',incomplete:'적재본이 불완전하거나 손상되어 복원할 수 없습니다.',no_load:'이 프로젝트에서 복원할 수 있는 그래프가 없습니다.',missing:'Workspace에서 같은 프로젝트에 DB를 연결하고 저장하세요.',mapping:'매핑과 온톨로지 파일 형식을 확인하세요.',unsafe:'MySQL과 SQL Server는 rr:tableName만 지원합니다. PostgreSQL은 단일 SELECT와 허용된 내장 함수만 사용하세요.',schema:'테이블·열이 바뀌었다면 다시 선택하세요. SELECT 권한을 확인하세요. 검색 경로 밖에서 표 이름이 겹치면 스키마를 지정하세요.',role:'쓰기 권한이 없는 읽기 전용 계정으로 연결하세요.',connection:'저장한 DB 연결을 다시 확인하세요.',busy:'다른 점검이 끝난 뒤 다시 시도하세요.',expired:'승인이 만료됐습니다. 다시 점검하세요.',too_large:'파일을 합해 4MB 이내로 선택하세요.',input:'기준 IRI와 매핑 파일을 확인하세요.'};
async function send(action){
  if(el('fields').disabled)return;
  el('fields').disabled=el('check').disabled=el('approve').disabled=true;
  if(action==='check'){ticket=null;el('approve').hidden=true;}
  show(action==='restore'?'그래프와 색인을 복원하고 있습니다. 대용량은 몇 분 걸릴 수 있습니다…':action==='check'?'저장한 연결과 매핑을 점검하고 있습니다…':'승인 중…');
  try{
    const body=action==='restore'?{}:action==='approve'?{ticket}:{files,base:el('base').value,sample:el('sample').checked,emptyAsNull:el('empty').checked};
    const res=await fetch('/load-helper',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({origin,projectId,graphSlot,...(action==='check'&&rowNumber?{rowNumber:true}:{}),action,...body})});
    const data=await res.json();
    if(!res.ok){el('check').hidden=false;show(errors[data.error]||'점검을 다시 실행하세요.');el('approve').hidden=true;return}
    if(action==='check'){
      ticket=data.ticket;
      const scope=[data.tables.length && data.tables.length+'개 테이블', data.queries && data.queries+'개 SQL 조회'].filter(Boolean).join(' · ');
      el('check').hidden=true;
      el('approve').textContent=scope+(el('sample').checked?' 표본':' 데이터')+' 적재하기';
      show('점검 완료 · '+data.target+' · '+(el('sample').checked?'테이블당 최대 100행':'전체')+(el('empty').checked?' · 빈 문자열 제외':''));
      el('preview').textContent=data.tables.join(', ')+'\\n'+files.map(f=>f.path+(f.kind==='mapping'?'\\n'+f.text:'')).join('\\n');
      el('approve').hidden=false;
    }else{
      peer.postMessage({type:'axioth:load-approved',projectId,...(graphSlot?{graphSlot}:{}),...data},origin);
      show('Workspace에서 진행 상황을 확인하세요.');el('approve').hidden=true;
      if(!embedded)setTimeout(()=>window.close(),500);
    }
  }catch{show('로컬 프로그램과 Workspace 연결을 확인하세요.')}
  finally{el('fields').disabled=el('check').disabled=el('approve').disabled=false}
}
el('check').onclick=()=>send('check');
el('approve').onclick=()=>send('approve');
if(params.get('restore')==='1'){
  document.querySelector('h1').textContent='저장한 그래프 다시 열기';
  el('identity').nextElementSibling.textContent='이 사이트에서 위 프로젝트의 마지막 그래프를 12시간 동안 조회하도록 허용합니다. 출처와 프로젝트를 확인하세요.';
  el('options').hidden=el('review').hidden=true;
  el('check').textContent='저장한 그래프 조회 승인';
  el('check').onclick=()=>send('restore');
}
if(peer)peer.postMessage({type:'axioth:load-ready',projectId,...(graphSlot?{graphSlot}:{})},origin);
else{el('check').disabled=true;show('Workspace에서 이 창을 다시 여세요.')}
</script></html>`, { headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors ${parentOrigin || "'none'"}; base-uri 'none'; form-action 'none'`,
  } });
}
