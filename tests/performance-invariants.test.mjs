import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine, TaskStore } from '../src/core/index.mjs';
import { DEFAULT_SETTINGS, newTask } from '../src/core/validation.mjs';

const NOW = 1793000000000;
const THREAD = '11111111-1111-4111-8111-111111111111';
const TARGET = { type: 'fixed', link: `codex://threads/${THREAD}` };

test('scanning future tasks copies the full document at most once, independent of task count', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ctimer-snapshot-cost-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tasks = Array.from({ length: 48 }, (_, i) => newTask({
    title: `Task ${i}`, kind: 'once', target: TARGET, message: 'Continue',
    scheduledAt: NOW + 60000 + i, enabled: true
  }, NOW, DEFAULT_SETTINGS));
  const logs = Array.from({ length: 500 }, (_, at) => ({ at, level: 'info', event: 'test', message: 'Old history' }));
  await writeFile(join(directory, 'state.json'), JSON.stringify({ version: 1, tasks, logs, settings: DEFAULT_SETTINGS }));
  const store = new TaskStore(directory);
  const engine = new TaskEngine({
    store, clock: { now: () => NOW, setInterval: () => null },
    adapter: {
      observe: () => assert.fail('Future task was observed'),
      perform: () => assert.fail('Future task was sent')
    }
  });
  t.after(() => engine.stop());
  await engine.start();
  const snapshot = store.snapshot.bind(store);
  let copies = 0;
  store.snapshot = () => { copies++; return snapshot(); };

  assert.deepEqual((await engine.tick()).tasks, tasks);
  assert.ok(copies <= 1, `One tick copied the full document ${copies} times`);
});

test('indexed task and settings reads agree with committed state through failures, updates and restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ctimer-index-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new TaskStore(directory);
  await store.init();
  const model = new Map();
  let paused = false;
  const assertModel = (source) => {
    assert.deepEqual(source.taskIds(), [...model.keys()]);
    assert.deepEqual(source.snapshot().tasks, [...model.values()]);
    assert.equal(source.setting('pausedAll'), paused);
    for (const [id, task] of model) {
      const copy = source.readTask(id);
      assert.deepEqual(copy, task);
      copy.title = 'changed outside the store';
      copy.target.link = 'untrusted value';
      assert.deepEqual(source.readTask(id), task);
    }
  };
  for (let i = 0; i < 5; i++) {
    const task = newTask({
      title: `Task ${i}`, kind: 'watch', target: TARGET,
      message: 'Continue', scheduledAt: NOW + 60000
    }, NOW, DEFAULT_SETTINGS);
    await store.putTask(task);
    model.set(task.id, task);
    const revision = store.revision;
    const settings = store.readSettings();
    settings.pausedAll = !paused;
    assert.equal(store.setting('pausedAll'), paused);
    const write = store._write;
    store._write = async () => { throw new Error('simulated disk failure'); };
    try {
      await assert.rejects(store.updateTask(task.id, { title: 'uncommitted' }), /disk failure/);
      assert.equal(store.revision, revision);
      assertModel(store);
    } finally { store._write = write; }
    const title = `Committed ${i}`;
    paused = !paused;
    await Promise.all([store.updateTask(task.id, { title }), store.updateSettings({ pausedAll: paused })]);
    model.set(task.id, { ...task, title });
    if (i % 2 === 1) {
      const [oldest] = model.keys();
      await store.removeTask(oldest);
      model.delete(oldest);
      assert.equal(store.readTask(oldest), undefined);
    }
    assert.equal(store.revision, revision + 2 + (i % 2));
    assertModel(store);
    const reopened = new TaskStore(directory);
    await reopened.init();
    assertModel(reopened);
  }
});

test('quota wakeup tolerates a deletion already in the durable write queue', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ctimer-quota-delete-'));
  t.after(() => rm(directory, { recursive:true,force:true }));
  const store = new TaskStore(directory);
  const engine = new TaskEngine({
    store, clock:{now:()=>NOW,setInterval:()=>null},
    adapter:{observe:()=>assert.fail('Deleted task was observed'),perform:()=>assert.fail('Deleted task was sent')}
  });
  t.after(() => engine.stop());
  await engine.start();
  const task = await engine.createTask({
    title:'Concurrent deletion',kind:'watch',target:TARGET,message:'Continue',scheduledAt:NOW,enabled:true
  });
  await store.updateTask(task.id,{state:'waiting_quota',nextAttemptAt:NOW+1000});
  const write = store._write.bind(store);
  const removing = Promise.withResolvers(), commit = Promise.withResolvers();
  store._write = async document => {
    if (!document.tasks.some(item=>item.id===task.id) && store.readTask(task.id)) {
      removing.resolve();
      await commit.promise;
    }
    return write(document);
  };
  const deletion = engine.deleteTask(task.id);
  await removing.promise;
  const recheck = engine.recheckQuota();
  await new Promise(resolve=>setImmediate(resolve));
  commit.resolve();
  await Promise.all([deletion,recheck]);
  assert.equal(store.readTask(task.id),undefined);
  assert.equal(engine.status().running,true);
});
