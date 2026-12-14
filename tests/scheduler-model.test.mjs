import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine, TaskStore } from '../src/core/index.mjs';
import { DEFAULT_SETTINGS, newTask } from '../src/core/validation.mjs';

const NOW = 1793000000000;
const THREAD = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const TARGET = {type:'fixed',link:`codex://threads/${THREAD}`};
const unavailable = new Set(['active','waiting_quota','waiting_network','waiting_user','needs_attention','unknown']);

test('bounded scheduler model agrees with the engine over timing, identity, enable and pause states', async t => {
  const root = await mkdtemp(join(tmpdir(),'ctimer-scheduler-model-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  let examples = 0;
  // Every product of the abstract input domains is run through the real store and engine.
  for(const enabled of [false,true])for(const pausedAll of [false,true])
    for(const due of [false,true])for(const sameThread of [false,true])
      for(const status of ['idle','turn_completed',...unavailable]){
        const directory = join(root,String(++examples));
        const store = new TaskStore(directory);
        const settings = {...DEFAULT_SETTINGS,pausedAll};
        await store.init();
        const task = newTask({ title:'Model task',target:TARGET,message:'Continue',
          kind:'once',enabled,scheduledAt:NOW+(due?0:1000) },NOW,settings);
        // Reopen on every input so persistence and startup handling run too.
        await writeFile(store.path,JSON.stringify({version:1,tasks:[task],settings,logs:[]}));
        const ready = new TaskStore(directory);
        let submissions = 0, observations = 0;
        const engine = new TaskEngine({
          store:ready,clock:{now:()=>NOW,setInterval:()=>null},
          adapter:{
            observe:()=>{observations++;return {status,threadId:sameThread?THREAD:OTHER};},
            perform:async action=>{
              submissions++;
              const disk = JSON.parse(await readFile(ready.path,'utf8'));
              const intent = disk.tasks[0].intents.find(item=>item.id===action.id);
              assert.equal(intent?.status,'pending','submit requires a durable intent');
              assert.equal(intent.threadId,THREAD);
              return {status:'confirmed',threadId:THREAD};
            }
          }
        });
        const key = JSON.stringify({enabled,pausedAll,due,sameThread,status});
        const work = enabled && !pausedAll && due;
        const shouldSend = work && sameThread && !unavailable.has(status);
        try {
          await Promise.all([engine.tick(),engine.tick()]);
          assert.equal(submissions,Number(shouldSend),key);
          assert.equal(observations,Number(work),key);
          if (shouldSend) {
            assert.equal(ready.readTask(task.id).state,'completed',key);
            assert.equal(ready.readTask(task.id).enabled,false,key);
          }
          await engine.tick();
          assert.equal(submissions,Number(shouldSend),key);
        } finally { engine.stop(); }
      }
  assert.equal(examples,128);
});
