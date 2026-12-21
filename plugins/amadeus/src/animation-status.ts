// Only these trusted facts may enter the next turn's system context.
export const animationFailures = {
  waiting: '排队超时，还没开始生成动画',
  timeout: '动画生成超时',
  cancelled: '动画任务已取消',
  reference: '没能读取这次的参考图，请重新附图',
  missing: '没有收到可用的参考图，请重新附图',
  config: '动画所需的画图服务还没配置好',
  unavailable: '画图服务暂时不可用',
  rate: '画图服务请求过于频繁，暂时被限流',
  rejected: '画图服务明确拒绝了这次内容请求',
  image: '生成 GIF 时出错，具体原因未确认',
  gif: '没有生成可用的动态 GIF',
  render: 'GIF 转换为 WhatsApp 视频时出错',
  size: '动画视频超过了发送大小限制',
  registration: '动画视频准备发送时出错',
} as const;
export type AnimationFailure = keyof typeof animationFailures;
export type AnimationStatus = 'queued' | AnimationFailure;

export function animationFailure(stage: 'waiting' | 'image' | 'render' | 'registration', error: unknown, signal: AbortSignal): AnimationFailure {
  if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? (stage === 'waiting' ? 'waiting' : 'timeout') : 'cancelled';
  if (stage === 'image' && error && typeof error === 'object') {
    const { code, status } = error as { code?: unknown; status?: unknown };
    if (code === 'content_policy_violation' || code === 'safety_refusal') return 'rejected';
    if (status === 429 || code === 'rate_limit_exceeded') return 'rate';
    if (code === 'ETIMEDOUT' || status === 408 || status === 504) return 'timeout';
    if (status === 502 || status === 503 || code === 'provider_unavailable') return 'unavailable';
  }
  if (!(error instanceof Error)) return stage;
  if (error.message === 'expired_turn') return 'cancelled';
  if (error.name === 'TimeoutError') return 'timeout';
  if (error.message === 'animation_reference_missing') return 'missing';
  if (error.message.startsWith('animation_reference_')) return 'reference';
  if (error.message === 'animation_image_model_unconfigured') return 'config';
  if (error.message === 'animation_gif_invalid' || error.message === 'animation_image_format') return 'gif';
  if (error.message === 'animation_size') return 'size';
  return stage;
}
