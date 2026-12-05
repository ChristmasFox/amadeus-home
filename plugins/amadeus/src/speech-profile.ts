export const SPEAKER_VOICE_IDS = Object.freeze({
  kurisu: 'kurisu-v1',
  okabe: 'Okabe-v1',
  mayuri: 'Mayuri-v1',
} as const);

export type SpeakerVoiceId = typeof SPEAKER_VOICE_IDS[keyof typeof SPEAKER_VOICE_IDS];

/** Voice identity is selected from the trusted OpenClaw session key, never model output. */
export function speakerVoiceForSessionKey(sessionKey: string): SpeakerVoiceId {
  const agentId = /^agent:([^:]+):/u.exec(sessionKey)?.[1];
  if (agentId === 'main') return SPEAKER_VOICE_IDS.kurisu;
  if (agentId === 'okabe') return SPEAKER_VOICE_IDS.okabe;
  if (agentId === 'mayuri') return SPEAKER_VOICE_IDS.mayuri;
  throw new Error('speech_agent_voice_unmapped');
}
