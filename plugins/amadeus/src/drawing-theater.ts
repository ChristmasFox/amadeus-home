import { setTimeout as delay } from 'node:timers/promises';

export const actorStyles = {
  main: 'Kurisu notices a tiny inconsistency, tries to explain it rationally, then betrays a soft spot with dry wit. A cat interfering with her experiment is one possibility.',
  mayuri: 'Mayuri finds a little wonder in an ordinary texture, color or sound. Let a gentle imaginative association grow into a playful surprise. An Upa can have a secret errand.',
  okabe: 'Okabe turns a tiny Lab mishap into a grand operation. Let the gap between his dramatic confidence and mundane reality tell the joke. A world-line shift can be his excuse.',
};

export function theaterPrompt(agentId: string) {
  const style = actorStyles[agentId as keyof typeof actorStyles];
  return `Write six plain lines in the requested language. First line only: the short in-character acceptance above, including its reaction tag if requested.
Then five short successive beats of one original Lab vignette inspired by a concrete detail in this drawing request. Each replaces the previous one below the unchanged first line. Make each readable alone. Use a fresh premise, a small turn and a payoff. Free choice of cast, setting and plot. ${style} Examples are optional. Stay in the voice of the speaker who accepted the task, even if Mayuri draws.
Keep each beat under 44 characters for Chinese/Japanese or 90 for English. Plain prose only. No headings, numbering, markup, emoji, mentions, animation, progress, time estimates, or claims that the picture is finished. Do not invent actions or quotes for real group members.`;
}

export function parseTheater(value: string) {
  const [ack, ...lines] = value.trim().split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
  const valid = lines.length >= 2 && lines.length <= 5 && new Set(lines).size === lines.length &&
    lines.every(s => s.length <= 100 && !/[@＠*_~`\[\]{}\p{Cc}\p{Extended_Pictographic}]|(?:https?:|MEDIA:|^\d+[.、)])/iu.test(s));
  return { ack, scenes: valid ? lines : [] };
}

export type DrawingTheater = {
  first: string;
  play(edit: (line: string) => Promise<void>): Promise<void>;
};

export function drawingTheater(scenes: string[], signal: AbortSignal, log: (status: string) => void,
  wait = (ms: number) => delay(ms, undefined, { ref: false, signal })): DrawingTheater {
  return {
    first: scenes[0]!,
    async play(edit) {
      const start = Date.now();
      try {
        for (const [index, scene] of scenes.slice(1).entries()) {
          await wait(15_000);
          if (signal.aborted || Date.now() - start > 120_000) return;
          await edit(scene);
          log('scene=' + (index + 2));
        }
      } catch {
        if (!signal.aborted) log('edit_failed');
      }
    },
  };
}
