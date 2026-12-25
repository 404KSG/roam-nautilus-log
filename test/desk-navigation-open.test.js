const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function load() {
  const bundle = fs.readFileSync(path.join(__dirname, '../extension.js'));
  return (await import(`data:text/javascript;base64,${bundle.toString('base64')}#desk-navigation`)).openDeskMainWindow;
}
const rate = () => Object.assign(new Error('roamAlphaApi maximum mutation rate limit exceeded: 1500 per 60000 milliseconds'), { code: 'busy' });
function fixture(hash = '#/app/My%20graph/page/start') {
  const listeners = new Set();
  const host = { roamAlphaAPI: { graph: { name: 'My graph' } }, location: { hash },
    addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn) };
  return { host, changed: () => listeners.forEach(fn => fn()), listeners };
}

test('Desk opens once through the normal API, falling back only for the exact quota error', async () => {
  const navigate = await load();
  for (const route of ['app', 'offline']) for (const rejection of ['sync', 'async']) {
    const f = fixture(`#/${route}/My%20graph/page/start`); let calls = 0;
    await navigate('source-uid', { host: f.host, open: () => { calls++; if (rejection === 'sync') throw rate(); return Promise.reject(rate()); } });
    assert.equal(calls, 1);
    assert.equal(f.host.location.hash, `#/${route}/My%20graph/page/source-uid`);
    assert.equal(f.listeners.size, 0);
  }
  const f = fixture(); let calls = 0;
  await navigate('source-uid', { host: f.host, open: () => { calls++; } });
  assert.equal(calls, 1); assert.equal(f.host.location.hash, '#/app/My%20graph/page/start');
  for (const message of ['busy', 'roamAlphaApi maximum mutation rate limit exceeded: 1499 per 60000 milliseconds', 'other error']) {
    await assert.rejects(navigate('source-uid', { host: f.host, open: () => { throw Error(message); } }), { message });
    assert.equal(f.host.location.hash, '#/app/My%20graph/page/start');
  }
});

test('fallback refuses invalid or stale graph, route, provider, UID and session', async () => {
  const navigate = await load();
  const cases = [
    f => { f.host.location.hash = '#/app/other/page/start'; },
    f => { f.host.location.hash = '#/app/%ZZ/page/start'; },
    f => { f.host.location.hash = '#/unknown/My%20graph'; },
    f => { f.host.roamAlphaAPI.graph.name = ''; },
  ];
  for (const prepare of cases) {
    const f = fixture(); prepare(f); const before = f.host.location.hash;
    await assert.rejects(navigate('uid', { host: f.host, open: () => { throw rate(); } }));
    assert.equal(f.host.location.hash, before);
  }
  for (const uid of ['', '../other', 'a/b', 'x?y']) {
    const f = fixture(); await assert.rejects(navigate(uid, { host: f.host, open: () => { throw rate(); } }));
    assert.equal(f.host.location.hash, '#/app/My%20graph/page/start');
  }
  for (const change of [f => { f.host.roamAlphaAPI = { graph: { name: 'My graph' } }; },
    f => { f.host.roamAlphaAPI.graph.name = 'other'; }, f => { f.host.location.hash = '#/app/My%20graph/page/other'; },
    f => f.changed(), f => { f.active = false; }]) {
    const f = fixture(); f.active = true; let reject;
    const pending = navigate('uid', { host: f.host, open: () => new Promise((_, fail) => { reject = fail; }), isActive: () => f.active });
    change(f); const before = f.host.location.hash; reject(rate());
    await assert.rejects(pending); assert.equal(f.host.location.hash, before); assert.equal(f.listeners.size, 0);
  }
});
