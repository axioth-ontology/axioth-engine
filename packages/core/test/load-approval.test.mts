import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approval, loadEngines } from '../src/pairing.mjs';

test('load discovery and approval bind messages and credentials to the selected local program and project', async t => {
  const signal = new AbortController().signal;
  const origin = 'http://127.0.0.1:17899', projectId = 'books';
  let receive, sent = 0;
  const popup = {
    close() {},
    postMessage(msg, target) {
      assert.equal(target, origin);
      assert.equal(msg.type, 'axioth:load-files');
      sent++;
    },
  };
  globalThis.location = { origin: 'https://workspace.axioth.com' };
  globalThis.window = { open: () => popup, addEventListener(_, fn) { receive = fn; }, removeEventListener() {} };
  t.after(() => { delete globalThis.window; delete globalThis.location; });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = new URL(url);
    if (target.pathname === '/v1/status') {
      assert.equal(target.searchParams.get('localLoad'), '1');
      return Response.json({ name: 'axioth', api: 1, localLoad: target.origin === origin });
    }
    assert.equal(target.origin, origin);
    assert.equal(init.headers.Authorization, 'Bearer approved');
    assert.equal(init.headers['X-Axioth-Project'], projectId);
    assert.equal(init.redirect, 'error');
    return Response.json({});
  });
  const [{ port }] = await loadEngines([], signal);
  const pending = approval({ projectId, port, files: [{ path: 'test.ttl' }], signal });
  const ready = { source: popup, origin, data: { type: 'axioth:load-ready', projectId } };
  receive({ ...ready, source: {} });
  receive({ ...ready, origin: 'http://127.0.0.1:17880' });
  receive({ ...ready, data: { ...ready.data, projectId: 'other' } });
  assert.equal(sent, 0);
  receive(ready);
  assert.equal(sent, 1);
  const data = { type: 'axioth:load-approved', projectId, token: 'wrong', scopes: ['graph:read'] };
  receive({ ...ready, data });
  receive({ ...ready, data: { ...data, token: 'approved', scopes: ['graph:read', 'load:run'] } });
  const session = await pending;
  assert.throws(() => session.fetch('https://example.com/v1/query'));
  await session.fetch('/v1/load/start', { redirect: 'follow' });
  const restored = approval({ projectId, port, signal, restore: true });
  receive(ready);
  receive({ ...ready, data: { ...data, scopes: ['graph:read', 'load:run'] } });
  receive({ ...ready, data: { ...data, token: 'approved' } });
  await (await restored).fetch('/v1/model');
  assert.equal(sent, 1);
});

test('embedded load stays in the selected frame and cancels without opening a window', async t => {
  const control = new AbortController();
  const projectId = 'test';
  let receive, sent = 0;
  const iframe = { removeAttribute() { delete this.src; }, contentWindow: { postMessage() { sent++; } } };
  globalThis.location = { origin: 'https://workspace.axioth.com' };
  globalThis.window = { addEventListener(_, fn) { receive = fn; }, removeEventListener() {} };
  t.after(() => { delete globalThis.window; delete globalThis.location; });
  const pending = approval({ iframe, port: 17894, projectId, files: [{}], signal: control.signal });
  assert.equal(new URL(iframe.src).searchParams.get('inline'), '1');
  const event = { origin: 'http://127.0.0.1:17894', data: { type: 'axioth:load-ready', projectId } };
  receive({ ...event, source: {} });
  assert.equal(sent, 0);
  receive({ ...event, source: iframe.contentWindow });
  assert.equal(sent, 1);
  control.abort();
  await assert.rejects(pending);
  assert.equal(iframe.src, undefined);
});
