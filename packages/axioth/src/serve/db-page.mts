import { randomBytes } from 'node:crypto';

// Self-contained browser code, also embedded in the single CLI distribution.
function helperClient(origins: string[], project: string | null) {
  const peer: Window = project ? window.parent : window.opener;
  if (!peer || (project && (peer === window || peer !== window.top))) return;
  function el(id: 'source' | 'driver'): HTMLSelectElement;
  function el(id: 'controls'): HTMLFieldSetElement;
  function el(id: 'port' | 'host' | 'password' | 'save' | 'sample' | 'read'): HTMLInputElement;
  function el(id: string): HTMLElement;
  function el(id: string) { return document.getElementById(id)!; }
  const say = (text: string) => { el('notice').textContent = text; };
  const errors: Record<string, string> = {
    role: '쓰기 또는 관리 권한이 있습니다. SELECT만 허용한 계정으로 다시 시도하세요.',
    password: '사용자 이름과 비밀번호를 확인하세요.',
    database: '데이터베이스 이름을 확인하세요.',
    expired: '테스트가 만료됐습니다. 연결을 다시 테스트하세요.',
    storage: '저장소를 열 수 없습니다. 저장을 해제하고 다시 테스트하세요.',
    connection: '호스트, 포트, TLS 인증서와 접근 권한을 확인하세요. TLS 끄기는 로컬 DB만 가능합니다.',
    busy: '다른 요청을 처리하고 있습니다. 잠시 후 다시 시도하세요.',
  };
  async function open(event: MessageEvent<{ type?: unknown; driver?: unknown; projectId?: unknown; scopes?: unknown }>) {
    if (event.source !== peer || !origins.includes(event.origin) || event.data?.type !== 'axioth.db.open' ||
        typeof event.data.projectId !== 'string' || !/^[\w.:-]{1,200}$/.test(event.data.projectId) ||
        (project && event.data.projectId !== project) || !Array.isArray(event.data.scopes) ||
        !event.data.scopes.includes('db:schema') || event.data.scopes.some(s => !['db:schema', 'db:sample', 'db:read'].includes(s))) return;
    window.removeEventListener('message', open);
    const { origin, data: { projectId, scopes } } = event;
    type Replies = {
      options: { savedDriver: string; saved?: string; secure: boolean; cli?: string; locked: boolean; platform: 'docker' | 'windows' | 'wsl' | 'mac' | 'linux'; localHost?: string };
      forget: object;
      test: { ticket: string; target: string };
      approve: { token: string; scopes: string[]; expiresAt: string };
    };
    const request = async <A extends keyof Replies,>(action: A, fields = {}): Promise<Replies[A]> => {
      const response = await fetch('/db-helper', {
        method: 'POST', credentials: 'omit', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ origin, projectId, action, ...fields }),
      });
      const result: Replies[A] & { error: string } = await response.json();
      if (!response.ok) throw new Error(errors[result.error] || 'Workspace 출처와 프로젝트를 확인하고 다시 여세요.');
      return result;
    };
    const source = el('source');
    const driver = el('driver');
    const fixed = event.data.driver;
    if (typeof fixed === 'string') {
      driver.value = fixed;
      if (!driver.value) return;
      driver.disabled = true;
    }
    const setPort = () => { el('port').value = driver.value === 'mysql' ? '3306' : driver.value === 'sqlserver' ? '1433' : '5432'; };
    driver.onchange = setPort;
    setPort();
    const editor = el('editor');
    let ticket: string | null;
    function edit() {
      ticket = null;
      editor.hidden = source.value !== 'new';
      el('confirm').hidden = true;
      el('test').hidden = false;
      say('');
    }
    const run = async (fn: () => Promise<void>) => {
      el('controls').disabled = true;
      try { await fn(); } catch (e) {
        edit();
        say(e instanceof TypeError ? '도우미를 다시 열어 주세요.' : e instanceof Error ? e.message : String(e));
      } finally { el('controls').disabled = false; }
    };
    await run(async () => {
      const { savedDriver, saved, secure, cli, locked, platform, localHost } = await request('options');
      if (localHost) el('host').value = localHost;
      const platformName = { docker: 'Docker', windows: 'Windows', wsl: 'WSL', mac: 'macOS', linux: 'Linux' }[platform];
      el('context').textContent = platformName + ' · ' + origin + ' · ' + projectId;
      el('duration').textContent = localHost ? '이 프로젝트의 연결을 Docker 볼륨에 암호화해 저장 (Docker 관리자는 접근 가능)' : secure ? 'Windows 계정으로 암호화해 이 프로젝트에 저장' : '도우미가 종료될 때까지 메모리에 저장';
      el('readRow').hidden = !scopes.includes('db:read');
      el('sampleRow').hidden = !scopes?.includes('db:sample');
      if (cli && (!fixed || fixed === 'postgres')) source.add(new Option('CLI · ' + cli, 'cli'));
      if (saved && (!fixed || fixed === savedDriver)) source.add(new Option('저장됨 · ' + saved, 'saved', true, true));
      el('forget').hidden = !(locked || (saved && (!fixed || fixed === savedDriver)));
      el('controls').hidden = false;
      edit();
      if (locked) say('암호화된 연결을 열 수 없습니다. 다시 입력하세요.');
    });
    source.onchange = edit;
    editor.oninput = edit;
    el('forget').onclick = () => run(async () => {
      await request('forget');
      source.querySelector('[value=saved]')?.remove();
      el('forget').hidden = true;
      edit();
      say('저장한 연결을 삭제했습니다.');
    });
    el('test').onclick = () => {
      const fields: Record<string, string | number> = { source: source.value, ...(typeof fixed === 'string' && { driver: fixed }) };
      if (source.value === 'new') {
        for (const field of editor.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select[id]')) {
          if (!field.reportValidity()) return;
          fields[field.id] = field.type === 'number' && 'valueAsNumber' in field ? field.valueAsNumber : field.value;
        }
        el('password').value = '';
      }
      run(async () => {
        say('읽기 권한을 확인하는 중입니다…');
        const result = await request('test', fields);
        ticket = result.ticket;
        editor.hidden = el('test').hidden = true;
        el('confirm').hidden = false;
        el('saveRow').hidden = source.value !== 'new';
        el('save').checked = el('read').checked = el('sample').checked = false;
        say('연결 성공 · ' + result.target);
      });
    };
    el('edit').onclick = edit;
    el('approve').onclick = () => run(async () => {
      if (peer.closed) throw new Error('Workspace에서 다시 열어 주세요.');
      const session = await request('approve', { ticket, read: !el('readRow').hidden && el('read').checked, sample: !el('sampleRow').hidden && el('sample').checked, save: !el('saveRow').hidden && el('save').checked });
      peer.postMessage({ type: 'axioth.db.connected', projectId, ...session }, origin);
      el('controls').hidden = true;
      say('연결했습니다. Workspace로 돌아가세요.');
    });
  }
  window.addEventListener('message', open);
  for (const origin of origins) peer.postMessage({ type: 'axioth.db.ready', projectId: project }, origin);
  window.addEventListener('pagehide', () => { el('password').value = ''; });
}

export function helperPage(origins: string[], project: string | null = null) {
  const nonce = randomBytes(24).toString('base64');
  return new Response(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Axioth · 로컬 연결 도우미</title>
<style nonce="${nonce}">
[hidden]{display:none!important}*{box-sizing:border-box}body{font:14px/1.5 system-ui;color:#161616;margin:28px auto;padding:0 24px;max-width:500px;overflow-wrap:anywhere}
h1{font-size:24px;margin:6px 0}p,small{color:#575757}fieldset{border:0;padding:0;margin:0;min-width:0}
label{display:block;font-weight:550;margin:12px 0}select,input,button{font:inherit;color:inherit;background:white;padding:10px;border:1px solid #ccc;border-radius:9px;max-width:100%}
select,input:not([type=checkbox]){display:block;width:100%;margin-top:4px}button{cursor:pointer}button:disabled{opacity:.5}button.primary{background:#111;color:white;border:none;width:100%;padding:13px;margin:10px 0;font-weight:600}
.row{display:grid;grid-template-columns:2fr 1fr;gap:12px}.row label{margin:0}#notice{color:#165647;font-weight:600}
</style>
<strong>Axioth</strong><h1>로컬 연결 도우미</h1><small id="context"></small>
<p>접속 정보는 이 컴퓨터에서만 사용합니다. SELECT 권한만 있는 계정으로 연결하세요.</p>
<p id="notice" role="status">Workspace에서 이 창을 열어 주세요.</p>
<fieldset id="controls" hidden>
<label>연결<select id="source"><option value="new">새 연결</option></select></label>
<button id="forget" hidden>저장한 연결 삭제</button>
<div id="editor" autocomplete="off">
<label>DB 종류<select id="driver"><option value="postgres">PostgreSQL</option><option value="mysql">MySQL</option><option value="sqlserver">SQL Server</option></select></label>
<div class="row"><label>호스트<input id="host" required autocomplete="off" value="127.0.0.1"></label><label>포트<input id="port" type="number" min="1" max="65535" value="5432" required></label></div>
<label>데이터베이스<input id="database" required autocomplete="off"></label>
<label>사용자<input id="user" required autocomplete="off"></label>
<label>비밀번호<input id="password" type="password" required autocomplete="new-password"></label>
<label>TLS<select id="ssl"><option value="disable">끄기 · 신뢰하는 로컬 DB 전용 (서버 인증 안 함)</option><option value="verify-full" selected>서버 인증서 검증</option></select></label>
</div><button id="test" class="primary">연결 테스트</button>
<div id="confirm" hidden>
<p>위 프로젝트에서 12시간 동안 테이블 구조를 읽도록 허용합니다. AI 사용 권한은 포함되지 않습니다.</p>
<label id="readRow"><input id="read" type="checkbox"> 이 프로젝트에서 선택하는 열의 모든 행 읽기 및 로컬 저장 허용 (12시간)</label>
<label id="sampleRow"><input id="sample" type="checkbox"> 표본 행 조회도 허용</label>
<label id="saveRow"><input id="save" type="checkbox"> <span id="duration"></span></label>
<button id="approve" class="primary">구조 조회 허용하고 연결</button><button id="edit">다시 입력</button>
</div></fieldset><script nonce="${nonce}">(${helperClient.toString()})(${JSON.stringify(origins).replaceAll('<', '\\u003c')},${JSON.stringify(project)})</script></html>`, {
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      ...(project ? {} : { 'x-frame-options': 'DENY' }), 'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors ${project ? origins[0] : "'none'"}; form-action 'none'; base-uri 'none'`,
    },
  });
}
