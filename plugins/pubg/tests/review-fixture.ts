import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { registerPubgEvidenceGuard as install } from '../src/evidence-guard.js';
import { assessPubgEvidence as verify, currentTurn, type Request, type Review } from '../src/semantic-review.js';

// Annotated inputs for the synchronous hook tests. The live model is exercised separately.
const requests = new Map<string, Request>();
function label(inputs: string[], decision: Request) {
  for (const input of inputs) requests.set(input, decision);
}
label(['今日战绩','今天战绩','昨日战绩','昨天战绩','本周战绩','@Kurisu 今天战绩','昨日战报','昨天战报','@Kurisu 昨日战报','今日日报',
  '@Kurisu 本周战报','今天战绩？','@Kurisu 昨天战绩','昨天的PUBG战绩','今天全队战绩','查一下昨天战报','请看看昨日战绩',
  '@123 昨天战绩','@123 帮忙查一下昨天战报','@999000000000001 昨天战绩'], { scope: 'team' });
label(['@123456789012345 我的近五场战报','我的昨天战绩','我的今天战绩','昨天我的战绩','本人昨日战报','我的战报','昨天我的战报',
  '@123 我的近五场战报','@123 看看我的近五场战报','@123 我的近5场战绩','我昨天战绩','我的近五场战绩'], { scope: 'self' });
label(['昨天小王的战绩','小王昨天战绩','猴昨日战绩','今日猴的战绩','刷新一下 查最新','@123 猴昨天战报','小王近五场战报','昨天小王的战报','请查一下小王昨天战报',
  '@123 昨日战绩','@123 @456 昨日战绩','@某人 昨日战绩','猴近5场战绩','@456 近三局战报','@team 昨日战报'], { scope: 'named' });
label(['@999000000000001 近5场战绩','@123 近5场战绩','近 5 场的 PUBG 战绩？','看下近五场战绩','近五场战绩','近5场战绩'], { scope:'team', count:5 });
label(['最近三局战报','近三局战报'], { scope:'team', count:3 });
label(['近7场战绩'], {scope:'team',count:7});
for (const n of [3,4,5,7,9]) label(['近' + n + '场'], {scope:'none', count:n});
label(['今日队内误伤','今天队友误伤统计'], { scope:'none', damagePeriod:'today' });
label(['昨日队内误伤','@111111 帮忙查一下 昨天的队内误伤详情？'], { scope:'none', damagePeriod:'yesterday' });
label(['前天队内误伤记录'], { scope:'none', damagePeriod:'day_before_yesterday' });
const conversation = new Set(['你好','我的工作日报','我的日报','我的战报做成海报了吗','阅读今天的销售战报','小王的工作日报','中午吃什么','生成吃鸡小队图片']);
const review: Review = {
  commentary: ({draft}) => !['全队赢了！','十杀！','007 是伤害第一。','九十九杀，真离谱。','sg_labmemno007是伤害第一，布丁给他。'].includes(draft),
  request: body => requests.get(body) ?? { scope:'none' },
  claim: ({ request, draft, scope }) => {
    if (conversation.has(request) || ['这次没有查到数据，我不能确认。','无法确认。','**'].includes(draft)) return 'none';
    if (!scope && ['近五场战绩','近三局战报'].includes(request)) return 'individual';
    const subject = scope ?? requests.get(request)?.scope;
    return subject === 'named' || subject === 'self' ? 'individual' : 'team';
  },
};
export function registerPubgEvidenceGuard(api: OpenClawPluginApi) { install(api, review); }
export function assessPubgEvidence(messages: unknown[], draft: string) {
  const { request, previous } = currentTurn(messages);
  return verify(messages, review.claim({ request, previous, draft, raw: draft, messages }) as import('../src/semantic-review.js').Claim);
}
