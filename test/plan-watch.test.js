const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function loadExtension(label) {
  const bundle = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
  return import(`data:text/javascript;base64,${Buffer.from(bundle).toString('base64')}#${label}-${Date.now()}`);
}

test('a watch burst reads only the latest plan once after leaving the input turn', async () => {
  const extension = await loadExtension('watch-burst');
  let callback, pulls = 0, text = 'old';
  const notifications = [];
  const bridge = extension.createPlanWatchBridge({ roam: { data: {
    pull: () => { pulls++; return { ':block/string': text, ':block/children': [] }; },
    addPullWatch: (_pattern, _lookup, fn) => { callback = fn; },
    removePullWatch: () => {},
  } } });
  const stop = bridge.subscribe('plan', value => notifications.push(value));
  pulls = 0;
  for (let i = 0; i < 10; i++) { text = `edit-${i}`; callback(); }
  assert.equal(pulls, 0, 'input handlers must not materialize a full Plan Pull');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(pulls, 1);
  assert.equal(notifications.length, 2);
  assert.equal(notifications.at(-1)['block/string'], 'edit-9');
  callback();
  stop();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(pulls, 1, 'unsubscribing cancels a pending read');
  bridge.destroy();
});

test('two plans share a reference watch until the last consumer leaves', async () => {
  const { createPlanWatchBridge } = await loadExtension('shared-reference-watch');
  const adds = [], removes = [], seen = [], jobs = [];
  let text = 'Original', release;
  const bridge = createPlanWatchBridge({
    readString: () => text,
    schedule: fn => { jobs.push(fn); return () => {}; },
    roam: { data: {
      pull: (_, [, uid]) => ({ ':block/uid': uid, ':block/string': 'Plan', ':block/children': [
        { ':block/uid': `child-${uid}`, ':block/order': 0, ':block/string': '((source-task))' },
      ] }),
      addPullWatch: (pattern, lookup, callback) => {
        if (!lookup.includes('source-task')) return;
        adds.push([pattern, lookup, callback]);
        return new Promise(resolve => { release = resolve; });
      },
      removePullWatch: (...args) => { if (args[1].includes('source-task')) removes.push(args); },
    } },
  });
  const listen = uid => bridge.subscribe(uid, snapshot => {
    seen.push([uid, snapshot['block/children'][0]['block/refs'][0]['block/string']]);
  }, { emitInitial: false });
  const first = listen('plan-a'), second = listen('plan-b');
  assert.equal(adds.length, 1);
  const changed = adds[0][2];
  text = 'Both'; changed(); changed(); jobs.splice(0).forEach(fn => fn());
  first();
  text = 'Second'; changed(); jobs.splice(0).forEach(fn => fn());
  assert.deepEqual(seen, [['plan-a', 'Both'], ['plan-b', 'Both'], ['plan-b', 'Second']]);
  second(); bridge.destroy(); changed();
  assert.equal(jobs.length, 0);
  assert.equal(removes.length, 0);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(removes, adds);
});

test('shared Plan watcher publishes moved daily wrappers without duplicate subscribers', async () => {
  const extension = await loadExtension('plan-watch');
  const calls = { add: [], remove: [], pull: 0 };
  let watchedCallback = null;
  let current = {
    ':block/string': '[[Nautilus Log]] renderer',
    ':block/children': [
      {
        ':block/uid': 'bare-reference',
        ':block/string': '((source-task))',
        ':block/order': 0,
        ':block/refs': [{ ':block/uid': 'source-task', ':block/string': '{{[[DONE]]}} Reusable 15m d09:11' }],
      },
    ],
  };
  const roam = {
    data: {
      pull: () => {
        calls.pull += 1;
        return current;
      },
      addPullWatch: async (...args) => {
        calls.add.push(args);
        watchedCallback = args[2];
      },
      removePullWatch: async (...args) => calls.remove.push(args),
    },
  };
  const bridge = extension.createPlanWatchBridge({ roam });
  const first = [];
  const second = [];
  const stopFirst = bridge.subscribe('plan', (snapshot) => first.push(snapshot));
  const stopSecond = bridge.subscribe('plan', (snapshot) => second.push(snapshot));

  assert.equal(calls.add.length, 3);
  assert.equal(bridge.getWatchCount(), 1);
  assert.equal(first[0]['block/children'][0]['block/string'], '((source-task))');
  assert.equal(second[0]['block/children'][0]['block/refs'][0]['block/string'], '{{[[DONE]]}} Reusable 15m d09:11');

  current = {
    ...current,
    ':block/children': [
      {
        ':block/uid': 'daily-wrapper',
        ':block/string': '{{[[TODO]]}} ((source-task))',
        ':block/order': 0,
        ':block/refs': [{ ':block/uid': 'source-task', ':block/string': '{{[[DONE]]}} Reusable 15m d09:11' }],
      },
    ],
  };
  watchedCallback(null, current);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(first.at(-1)['block/children'][0]['block/string'], '{{[[TODO]]}} ((source-task))');
  assert.equal(second.at(-1)['block/children'][0]['block/uid'], 'daily-wrapper');

  const removedBeforeUnsubscribe = calls.remove.length;
  stopFirst();
  assert.equal(calls.remove.length, removedBeforeUnsubscribe);
  stopSecond();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.remove.length, 4);
  assert.equal(bridge.getWatchCount(), 0);
  bridge.destroy();
});

test('direct child edits invalidate the shared plan even when the parent membership watch stays silent', async () => {
  const extension = await loadExtension('plan-watch-child-edit');
  const callbacks = new Map();
  let current = {
    ':block/string': '[[Nautilus Log]] renderer',
    ':block/children': [
      {
        ':block/uid': 'daily-wrapper',
        ':block/string': '((source-task))',
        ':block/order': 0,
        ':block/refs': [{ ':block/uid': 'source-task', ':block/string': '{{[[DONE]]}} Reusable 15m d09:11' }],
      },
    ],
  };
  const roam = {
    data: {
      pull: () => current,
      addPullWatch: async (pattern, entity, callback) => {
        callbacks.set(`${pattern}|${entity}`, callback);
      },
      removePullWatch: async () => undefined,
    },
  };
  const bridge = extension.createPlanWatchBridge({ roam });
  const snapshots = [];
  const stop = bridge.subscribe('plan', (snapshot) => snapshots.push(snapshot));
  await Promise.resolve();

  const childWatch = [...callbacks.entries()]
    .find(([key]) => key.endsWith('|[:block/uid "daily-wrapper"]'))?.[1];
  assert.equal(typeof childWatch, 'function');

  current = {
    ...current,
    ':block/children': [{
      ...current[':block/children'][0],
      ':block/string': '{{[[TODO]]}} ((source-task)) 25m',
    }],
  };
  childWatch(null, { ':block/string': '{{[[TODO]]}} ((source-task)) 25m' });
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(
    snapshots.at(-1)['block/children'][0]['block/string'],
    '{{[[TODO]]}} ((source-task)) 25m',
  );
  stop();
  bridge.destroy();
});

test('renderer task resolution hydrates a referenced source when the plan snapshot omits refs', async () => {
  const extension = await loadExtension('renderer-task-source-fallback');
  const source = '{{[[DONE]]}} Reusable report 15m d10:46';

  const task = extension.resolveRendererTaskInstance({
    uid: 'daily-wrapper',
    localString: '{{[[TODO]]}} ((source-task))',
    references: [],
    fallbackMinutes: 10,
  }, (uid) => (uid === 'source-task' ? source : ''));

  assert.deepEqual(
    {
      title: task.title,
      status: task.status,
      statusOrigin: task.statusOrigin,
      plannedMinutes: task.plannedMinutes,
      effectiveString: task.effectiveString,
    },
    {
      title: 'Reusable report',
      status: 'TODO',
      statusOrigin: 'local',
      plannedMinutes: 15,
      effectiveString: '{{[[TODO]]}} Reusable report 15m',
    },
  );
});

test('shared Plan snapshots hydrate bare references before any chart parses task status', async () => {
  const extension = await loadExtension('plan-watch-source-hydration');
  const source = '{{[[DONE]]}} Reusable report 15m d10:46';
  const roam = {
    data: {
      pull: () => ({
        ':block/string': '[[Nautilus Log]] renderer',
        ':block/children': [{
          ':block/uid': 'daily-wrapper',
          ':block/string': '((source-task))',
          ':block/order': 0,
          ':block/refs': [{
            ':block/uid': 'source-task',
            ':block/string': '{{[[TODO]]}} Stale report 15m',
          }],
        }],
      }),
    },
  };
  const bridge = extension.createPlanWatchBridge({
    roam,
    readString: (uid) => (uid === 'source-task' ? source : ''),
  });

  const snapshot = bridge.read('plan');
  const child = snapshot['block/children'][0];
  assert.deepEqual(child['block/refs'], [{
    'block/uid': 'source-task',
    'block/string': source,
  }]);

  const task = extension.resolveRendererTaskInstance({
    uid: child['block/uid'],
    localString: child['block/string'],
    references: child['block/refs'].map((reference) => ({
      uid: reference['block/uid'],
      string: reference['block/string'],
    })),
    fallbackMinutes: 15,
  }, () => '');
  assert.equal(task.status, 'DONE');
  assert.equal(task.statusOrigin, 'source');
  bridge.destroy();
});

test('shared Plan watcher tracks every exact source in a nested reference status chain', async () => {
  const extension = await loadExtension('plan-watch-nested-source');
  const callbacks = new Map();
  const strings = new Map([
    ['middle-source', '((deep-source))'],
    ['deep-source', '{{[[TODO]]}} Reusable report 20m'],
  ]);
  const roam = {
    data: {
      pull: () => ({
        ':block/string': '[[Nautilus Log]] renderer',
        ':block/children': [{
          ':block/uid': 'daily-wrapper',
          ':block/string': '((middle-source))',
          ':block/order': 0,
          ':block/refs': [],
        }],
      }),
      addPullWatch: async (pattern, entity, callback) => {
        callbacks.set(`${pattern}|${entity}`, callback);
      },
      removePullWatch: async () => undefined,
    },
  };
  const bridge = extension.createPlanWatchBridge({
    roam,
    readString: (uid) => strings.get(uid) || '',
  });
  const snapshots = [];
  const stop = bridge.subscribe('plan', (snapshot) => snapshots.push(snapshot));
  await Promise.resolve();

  const deepWatch = [...callbacks.entries()]
    .find(([key]) => key.endsWith('|[:block/uid "deep-source"]'))?.[1];
  assert.equal(typeof deepWatch, 'function');

  strings.set('deep-source', '{{[[DONE]]}} Reusable report 20m');
  deepWatch(null, { ':block/string': strings.get('deep-source') });
  await new Promise(resolve => setTimeout(resolve, 10));
  const child = snapshots.at(-1)['block/children'][0];
  const task = extension.resolveRendererTaskInstance({
    uid: child['block/uid'],
    localString: child['block/string'],
    references: [],
    fallbackMinutes: 15,
  }, (uid) => strings.get(uid) || '');

  assert.equal(task.status, 'DONE');
  assert.equal(task.statusOwnerUid, 'deep-source');
  stop();
  bridge.destroy();
});
