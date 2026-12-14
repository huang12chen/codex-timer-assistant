import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeQuota, parseRollout, createRolloutReader } from '../src/adapters/rollout.mjs';
import { setLanguage } from '../ui/i18n.mjs';
import { dateFormatter, quotaScheduleAt, toLocalInput, parseLocalInput, upcoming, isEnabledTask } from '../ui/time.mjs';

const NOW = 1793000000000;
const THREAD = '11111111-1111-4111-8111-111111111111';
const EVENT = (type, fields = {}) => ({ type: 'event_msg', payload: { type, ...fields } });
const ITEM = (type, fields = {}) => ({ type: 'response_item', payload: { type, ...fields } });
const META = { type: 'session_meta', payload: { id: THREAD } };
const START = EVENT('task_started', { turn_id: 'turn' });
const lines = (records) => records.map(record => JSON.stringify(record) + '\n').join('');
function generator(seed) {
  return (max) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % max;
}

test('quota scheduling requires a fresh snapshot and every exhausted bucket to have a known reset', () => {
  const next = generator(328975);
  const ages = [-1, 0, 1, 44999, 45000, 45001];
  for (let i = 0; i < 400; i++) {
    const age = ages[next(ages.length)];
    const reset = () => [null, (NOW - 1) / 1000, (NOW + 3600000) / 1000, (NOW + 604800000) / 1000][next(4)];
    const bucket = () => ({ usedPercent: next(3) === 0 ? 100 : next(99), resetsAt:reset() });
    const rateLimits = { primary:bucket(), secondary:next(3) ? bucket() : undefined };
    const quota = normalizeQuota({ rateLimits }, NOW-age);
    const connected = next(8) !== 0;
    const stale = next(8) === 0;
    const bufferMinutes = next(2);
    const windows = [quota.primary, quota.secondary].filter(Boolean);
    const exhausted = windows.filter(window => window.usedPercent === 100);
    const relevant = exhausted.length ? exhausted : windows.slice(0, 1);
    const deadline = Math.max(...relevant.map(window => window.resetAt ?? -Infinity)) + 60000*bufferMinutes;
    const expected = connected && !stale && age >= 0 && age <= 45000 &&
      relevant.every(window => window.resetAt !== null) && deadline > NOW ? deadline : null;
    assert.equal(quotaScheduleAt({ connected, capabilities:{readQuota:true}, quota:{...quota,stale} },
      { now:NOW,bufferMinutes }), expected, `case ${i}`);
  }
});

test('terminal errors, an unresolved approval, or an unrelated terminal event cannot prove goal completion', () => {
  const next = generator(9210);
  const options = { threadId:THREAD, expectDoneMarker:true };
  const errors = [false, 0, {}, [], '', 'unknown', { codex_error_info:'usageLimitExceeded' },
    { codexErrorInfo:{ httpConnectionFailed:{ httpStatusCode:503 } } }];
  const proof = { last_agent_message:'[CODEX_TIMER_DONE]' };
  for (let i=0;i<200;i++) {
    const type = next(2) ? 'task_complete' : 'turn_complete';
    const error = errors[next(errors.length)];
    const prompt = EVENT('exec_approval_request', { call_id:`approval-${i}` });
    const choice = ITEM('function_call', { name:'request_user_input', call_id:'choice',
      arguments:JSON.stringify({questions:[{id:'choice-id',question:'Choose layout',options:[{label:'A'},{label:'B'}]}]}) });
    const choiceAnswered = ITEM('function_call_output',{call_id:'choice',output:'{}'});
    const unrelated = ITEM('function_call_output', { call_id:`other-${i}`, output:'{}' });
    const cases = [
      [START, EVENT(type, { turn_id:'turn', ...proof, error })],
      [START, prompt, unrelated, EVENT(type, { turn_id:'turn', ...proof })],
      [START, prompt, choice, choiceAnswered, EVENT(type,{turn_id:'turn',...proof})],
      [START, choice, prompt, choiceAnswered, EVENT(type,{turn_id:'turn',...proof})],
      [START, EVENT(type, { turn_id:'different-turn', ...proof })]
    ];
    for (const records of cases) assert.equal(parseRollout(records,options).goalCompleted,false,`case ${i}`);
    assert.equal(parseRollout([START,prompt,choice],options).question.kind,'permission');
    const approved = ITEM('function_call_output',{call_id:`approval-${i}`,output:'{}'});
    assert.equal(parseRollout([START,prompt,choice,choiceAnswered,approved,EVENT(type,{turn_id:'turn',...proof})],options).goalCompleted,true);
    assert.equal(parseRollout([START,EVENT(type,{turn_id:'turn',...proof})],options).goalCompleted,true);
  }
});

test('an incomplete log cannot confirm delivery and incremental and full scans agree on complete records', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ctimer-rollout-properties-'));
  t.after(() => rm(directory, { recursive:true,force:true }));
  const file = join(directory, 'synthetic.jsonl');
  const prefix = lines([META,START]);
  const receipt = '33333333-3333-4333-8333-333333333333';
  const record = lines([EVENT('item_completed', { thread_id:THREAD, turn_id:'turn',
    item:{ type:'UserMessage', client_id:receipt, content:'example中文⚙️' } })]);
  const complete = Buffer.from(record);
  for (const split of [1,31, Math.floor(complete.length/2), complete.length-2, complete.length-1]) {
    await writeFile(file, prefix);
    const read = createRolloutReader({ roots:[directory], chunkBytes:17 });
    const base = await read(file, {threadId:THREAD});
    assert.deepEqual(base.clientMessageIds,[]);
    await appendFile(file,complete.subarray(0,split));
    const partial = await read(file,{threadId:THREAD});
    assert.equal(partial.incomplete,true,`byte ${split}`);
    assert.deepEqual(partial.clientMessageIds,[]);
    await appendFile(file,complete.subarray(split));
    const actual = await read(file,{threadId:THREAD});
    const fresh = await read(file,{threadId:THREAD,verify:true});
    assert.equal(actual.incomplete,false);
    assert.deepEqual(actual.clientMessageIds,[receipt]);
    assert.deepEqual(actual.clientMessageIds,fresh.clientMessageIds);
    assert.deepEqual(actual.records,fresh.records);
  }
});

test('next-task selection preserves phase, eligibility and stable ordering for generated timelines', () => {
  const next = generator(902347);
  const states = ['watching','running','queued','waiting_user','waiting_network','waiting_quota','scheduled','needs_attention','completed','paused','expired'];
  const phase = { queued:'confirmation',running:'running',waiting_user:'user',waiting_network:'retry',waiting_quota:'quota' };
  for(let run=0;run<250;run++){
    const tasks = Array.from({ length:next(48) }, (_,i) => ({
      id:String(i), enabled:next(3)>0, state:states[next(states.length)],
      scheduledAt:NOW+next(6)-3, nextAttemptAt:next(3)?NOW+next(9):null,
      lastObservation:{quota:{resetAt:NOW+9}}
    }));
    const eligible = tasks.filter(task => isEnabledTask(task) && task.state!=='needs_attention');
    const candidates = eligible.map(task => {
      if (task.state === 'scheduled' || task.scheduledAt > NOW) return { task, phase:'start', due:task.scheduledAt };
      if (task.state === 'waiting_quota') return { task, phase:'quota', due:task.nextAttemptAt ?? NOW+9 };
      return { task, phase:phase[task.state] || 'watch', due:task.state === 'waiting_network' ? task.nextAttemptAt : null };
    });
    candidates.sort((a,b)=>(a.due??Infinity)-(b.due??Infinity));
    assert.deepEqual(upcoming(tasks,NOW),candidates[0]??null,`timeline ${run}`);
  }
});

test('cached formatter output is exact across zones, language changes and cache eviction', () => {
  const zones = ['America/Halifax','America/Los_Angeles','Asia/Shanghai','Asia/Kolkata','UTC',
    'Europe/Paris','Australia/Lord_Howe','Pacific/Auckland','America/St_Johns','Africa/Cairo'];
  const styles = [{year:'numeric',month:'long',day:'numeric'},{hour:'2-digit',minute:'2-digit',hourCycle:'h23'},
    {hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}];
  for (const locale of ['zh-CN','en-US']) {
    setLanguage(locale==='en-US'?'en':locale);
    for (const zone of zones) for (const options of styles) {
      assert.equal(dateFormatter(locale,zone,options).format(NOW),new Intl.DateTimeFormat(locale,{timeZone:zone,...options}).format(NOW));
    }
  }
  const leapDay=Date.parse('2024-02-29T18:04:29Z');
  for(const zone of zones) {
    const local = toLocalInput(leapDay,zone,true);
    assert.equal(toLocalInput(new Date(leapDay).toISOString(),zone,true),local);
    assert.equal(parseLocalInput(local,zone),leapDay);
  }
});

test('rollout retains exactly the previous UTF-8 memory bound after appends and replacements', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ctimer-record-budget-'));
  t.after(() => rm(directory, { recursive:true,force:true }));
  const file = join(directory,'synthetic.jsonl');
  const cap = 4*1024*1024;
  const sizedError = bytes => ({ type:'event_msg', payload:{type:'error',message:'中'.repeat(5000)+'a'.repeat(bytes)} });
  const earlyFinal = ITEM('message',{role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'previous'.repeat(1000)}]});
  const lastFinal = ITEM('message',{role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'replaced'}]});
  const repeated = Array.from({length:110},()=>sizedError(20000));
  const tail = Array.from({length:6},()=>sizedError(0));
  const remaining = cap-Buffer.byteLength(JSON.stringify([START,...repeated,lastFinal,...tail]));
  for (let i = 0; i < tail.length; i++) tail[i].payload.message += 'a'.repeat(Math.floor((remaining+i)/tail.length));
  const read = createRolloutReader({roots:[directory]});
  for (const extra of [0,1]) {
    tail.at(-1).payload.message += 'a'.repeat(extra);
    // Remove the previous final before appending the large last error.
    await writeFile(file,lines([META,START,earlyFinal,...repeated,lastFinal,...tail]));
    if (extra) await assert.rejects(read(file,{threadId:THREAD,verify:true}),/上限/);
    else {
      const result = await read(file,{threadId:THREAD,verify:true});
      assert.equal(result.incomplete,false);
      assert.equal(Buffer.byteLength(JSON.stringify(result.records)),cap);
    }
  }
});
