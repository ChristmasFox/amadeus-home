import assert from 'node:assert/strict';
import test from 'node:test';
import { assessPubgEvidence as verify, semanticReview } from '../src/semantic-review.js';

const user = { role:'user', content:'新版支持 PUBG 武器生涯战绩查询' };
const name = 'amadeus_pubg_weapon_mastery';
const tool = { id:'openclaw:pubg:' + name, name };
const call = { role:'assistant', content:[{type:'toolCall', name:'tool_call', id:'a', arguments:{id:tool.id,args:{}}}] };
const details = {status:'ok',data:{weapons:[{name:'test'}]}};
const message = (data:unknown) => [{type:'text',text:JSON.stringify(data)}];
const result = {content:message(details), details};
const receipt = {role:'toolResult',toolName:'tool_call',toolCallId:'a',content:message({tool,result})};

test('a release greeting needs no receipt, an unsolicited claim still does', async t => {
  const key = '__amadeusDeliveryBoundaryV2_20260930';
  const registry = globalThis as Record<string,unknown>;
  const old = registry[key];
  t.after(() => { registry[key] = old; });
  const input = {request:user.content, draft:'恭喜发布！', previous:'', raw:'', messages:[user]};
  registry[key] = {reviewPubgClaim:async ()=>'none'};
  assert.equal(verify([user],await semanticReview.claim(input)),'not_applicable');
  registry[key] = {reviewPubgClaim:async ()=>'weapon'};
  assert.equal(verify([user],await semanticReview.claim({...input,draft:'你用它拿下了首杀'})),'missing_data');
  delete registry[key];
  assert.equal(verify([user,call,receipt],await semanticReview.claim(input)),'missing_data');
});
test('weapon receipts must be successful, scoped to this turn and paired with their directory call', () => {
  assert.equal(verify([user,call,receipt],'weapon'),'verified');
  assert.equal(verify([user,call,receipt],'team'),'missing_data');
  for (const messages of [[user,receipt],[user,receipt,call],[user,call,receipt,user],[user,call,{...receipt,toolCallId:'b'}],
    [user,call,{...receipt,isError:true}], [user,call,{...receipt,toolName:name}],
    [user,call,{...receipt,content:message({tool:{...tool,id:'other'},result})}],
    [user,call,{...receipt,content:message({tool,result:{...result,details:{status:'error'}}})}],
    [user,call,{...receipt,content:message({tool,result:{content:message({status:'ok'})}})}],
    [user,call,{...receipt,content:'invalid'}]]) assert.equal(verify(messages,'weapon'),'missing_data');
});
test('a team receipt cannot validate a player answer', () => {
  const name = 'pubg_query_stats';
  const messages = [user,{role:'assistant',content:[{type:'toolCall',id:'a',name,arguments:{team:true}}]},
    {...receipt,toolName:name,content:message({status:'ok'})}];
  assert.equal(verify(messages,'team'),'verified');
  assert.equal(verify(messages,'individual'),'wrong_scope');
  assert.equal(verify(messages,'team','self'),'wrong_scope');
});

test('ranked aggregate evidence must match this turn, query plan, coverage and team scope', () => {
  const name = 'pubg_aggregate_telemetry';
  const plan = { event: 'down', related: 'hit', side: 'both', groupBy: [], where: [], relatedWhere: [],
    member: 'teammate', opponent: 'sameTeam', withinSeconds: 10, direction: 'after', sameKnock: false };
  const request = { role: 'assistant', content: [{ type: 'toolCall', id: 'q', name,
    arguments: { team: true, selector: { type: 'relative_period', value: 'yesterday' }, ...plan } }] };
  const result = (patch = {}) => ({ role: 'toolResult', toolName: name, toolCallId: 'q',
    content: message({ status: 'ok', plan, selected: 2, verified: 2, rows: [], ...patch }) });
  const turn = [user, request, result()];
  assert.equal(verify(turn, 'team'), 'verified');
  assert.equal(verify(turn, 'individual'), 'wrong_scope');
  assert.equal(verify([...turn, user], 'team'), 'missing_data');
  assert.equal(verify([user, request, result({status:'partial',verified:1})], 'team'), 'verified');
  for (const patch of [{verified:0}, {verified:1}, {status:'error'}, {plan:{...plan,withinSeconds:5}}, {rows:null}])
    assert.equal(verify([user, request, result(patch)], 'team'), 'missing_data');
});

test('only an exact friendly anchor can support a named aggregate, never a self binding', () => {
  const name = 'pubg_aggregate_telemetry';
  const player = { field:'player', op:'eq', value:'Alpha' };
  const plan = { event:'down', related:'hit', side:'ours', groupBy:[], where:[player], relatedWhere:[],
    member:'teammate', opponent:'sameTeam', withinSeconds:10, direction:'after', sameKnock:false };
  function turn(query = {}, returned = query) {
    const args = { team:true, selector:{ type:'relative_period', value:'today' }, ...plan, ...query };
    return [user, { role:'assistant', content:[{ type:'toolCall', id:'a', name, arguments:args }] },
      { role:'toolResult', toolName:name, toolCallId:'a',
        content:message({ status:'ok', plan:{...plan,...returned}, selected:2, verified:2, rows:[] }) }];
  }
  assert.equal(verify(turn(), 'individual', 'named'), 'verified');
  assert.equal(verify(turn(), 'individual', 'self'), 'wrong_scope');
  assert.equal(verify(turn({}, {where:[]}), 'individual'), 'missing_data');
  for (const change of [{side:'both'}, {side:'champion'}, {where:[], relatedWhere:[player]},
    {where:[{...player,op:'ne'}]}, {where:[{...player,value:'OTHER'}]}, {where:[], groupBy:['player']}])
    assert.equal(verify(turn(change), 'individual'), 'wrong_scope');
});

test('tactical team selectors support named claims only with verified per-player breakdowns', () => {
  const toolName = 'pubg_query_stats';
  const segment = { selected:3, verified:3, players:[['One',{games:2,knocks:3}],['Two',{games:1,knocks:0}]] };
  const turn = (operation:string, patch = {}) => [user,
    {role:'assistant', content:[{type:'toolCall', name:toolName, id:'t', arguments:{operation,team:true}}]},
    {role:'toolResult', toolName, toolCallId:'t', content:message({status:'ok',
      analysis:{total:3,verified:3,segments:[{...segment,...patch}]}})}];
  for (const operation of ['analysis','review']) {
    assert.equal(verify(turn(operation),'individual','named'),'verified');
    assert.equal(verify(turn(operation),'individual','self'),'wrong_scope');
    for (const patch of [{players:[]},{players:[['A',{games:4}]]},{verified:0},{selected:4},{players:undefined}])
      assert.equal(verify(turn(operation,patch),'individual'),'wrong_scope');
  }
  assert.equal(verify(turn('report'),'individual'),'wrong_scope');
});
