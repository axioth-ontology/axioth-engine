import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, discoverDatabase, embedDatabase } from '../src/pairing.mjs';

test('retry in one popup rejects stale platform probes and drops sample scope on switch', async t => {
  let round = 0, opens = 0, disposed = 0, receive, retry;
  const popup = {
    document: { createElement: () => ({}), body: { style: {}, append() {}, replaceChildren() {} } },
    close() { this.closed = true; },
    location: { replace(url) {
      const { origin } = new URL(url);
      assert.match(url, /17880\/db-helper$/);
      receive({ source: popup, origin, data: { type: 'axioth.db.ready' } });
    } },
    postMessage(msg, origin) {
      assert.deepEqual(msg.scopes, ['db:schema']);
      receive({ source: popup, origin, data: { ...msg, type: 'axioth.db.connected', token: 'x'.repeat(43) } });
    },
  };
  globalThis.location = { origin: 'http://127.0.0.1:3179' };
  globalThis.window = {
    open() { opens++; return popup; },
    addEventListener(_, listener) { receive = listener; },
    removeEventListener() {},
  };
  t.after(() => { delete globalThis.window; delete globalThis.location; });
  t.mock.method(globalThis, 'fetch', async url => {
    const { port, searchParams } = new URL(url);
    if (port !== '17880') return { ok: false };
    round++;
    if (round === 1) return { ok: false };
    if (round === 2) queueMicrotask(() => retry('wsl'));
    return Response.json({ name: 'axioth', dbHelper: true, dbPlatform: searchParams.get('dbPlatform') });
  });
  const session = await openDatabase({
    projectId: 'test', scopes: ['db:schema', 'db:sample'], preferredPlatform: 'windows',
    showRecovery(options) {
      retry = options.retry;
      assert.equal(new URL(options.launchUrl).searchParams.get('origin'), location.origin);
      return { dispose() { disposed++; } };
    },
  });
  assert.equal(session.dbPlatform, 'wsl');
  assert.equal(opens, 1);
  assert.equal(disposed, 1);
  assert.equal(popup.closed, true);
});

test('inline discovery prefers Windows background and binds frame, origin, project and consent', async t => {
  let receive, opened = 0;
  globalThis.location = { origin: 'https://workspace.axioth.com' };
  globalThis.window = {
    addEventListener(_, fn) { receive = fn; },
    removeEventListener() { receive = null; },
  };
  t.after(() => { delete globalThis.window; delete globalThis.location; });
  t.mock.method(globalThis, 'fetch', async url => {
    const { port } = new URL(url);
    return Response.json({ name: 'axioth', dbHelper: true, dbInline: true, dbPlatform: port === '17880' ? 'wsl' : 'windows', dbBackground: port === '17880' || port === '17899' });
  });
  const helper = await discoverDatabase({ preferredPlatform: 'windows' });
  const origin = 'http://127.0.0.1:17899';
  assert.equal(helper.address, origin);
  const projectId = 'test';
  const source = { postMessage(data, target) {
    assert.equal(target, origin);
    assert.deepEqual(data, { type: 'axioth.db.open', projectId, scopes: ['db:schema'] });
    opened++;
  } };
  const iframe = { contentWindow: source };
  const result = embedDatabase({ iframe, helper, projectId });
  assert.equal(new URL(iframe.src).searchParams.get('origin'), location.origin);
  for (const data of [{ type: 'axioth.db.ready', projectId }, { type: 'axioth.db.connected', projectId, token: 'x'.repeat(43), scopes: ['db:schema'] }]) {
    const event = { data, source, origin };
    for (const change of [{ source: {} }, { origin: origin + '0' }, { data: { ...data, projectId: 'other' } }]) receive({ ...event, ...change });
    if (data.token) receive({ ...event, data: { ...data, scopes: ['db:schema', 'db:sample'] } });
    receive(event);
  }
  assert.equal(opened, 1);
  assert.equal((await result).dbPlatform, 'windows');
  assert.equal(receive, null);
});
