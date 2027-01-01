import type { ResearchAssistantResult } from '@rine-kit/pubg-intelligence';

export function researchRecoveryMessage(reason: ResearchAssistantResult['degradedReason']): string | null {
  switch (reason) {
    case 'model_unavailable':
      return '研究模型未连接。检查本机 9Router 是否在配置地址运行，并确认外部配置文件权限为 0600，再重试。';
    case 'model_request_failed':
      return '连接 arthur-combo 失败。检查 9Router 本机服务和模型路由状态，然后重试。';
    case 'no_read_tool_used':
      return '这次回答没有读取可核验的比赛证据。请改问当前小队的一项统计，或指定一场比赛。';
    case 'invalid_grounded_output':
      return '有些内容缺少可核验的比赛或事件依据，已保留通过校验的结论；无法核实的内容已改用本机统计或省略。若要补全打法分析，请指定时间范围，或选择有 Telemetry 记录的比赛。';
    default:
      return null;
  }
}
