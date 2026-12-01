import { resultBytes } from '../../../plugins/amadeus/dist/src/tool-budget.js';

const fixture = {
  schema: 'lab-tool-result-size-fixture/v1',
  records: Array.from({ length: 256 }, (_, index) => ({
    player: 'SyntheticPlayer-' + String(index).padStart(3, '0'),
    match: 'SyntheticMatch-' + String(index % 32).padStart(2, '0'),
    stats: {
      kills: index % 19,
      damage: (index * 137) % 4200,
      survivalSeconds: 600 + ((index * 29) % 1800),
      rank: 1 + (index % 16),
    },
    events: Array.from({ length: 8 }, (_, eventIndex) => ({
      type: eventIndex % 2 === 0 ? 'damage' : 'knock',
      elapsedSeconds: eventIndex * 11 + (index % 7),
      amount: (index * 31 + eventIndex * 17) % 500,
    })),
  })),
};

export default {
  profile: 'engineering',
  warmupIterations: 5,
  measurementIterations: 100,
  sourceFiles: [
    'plugins/amadeus/src/tool-budget.ts',
    'plugins/amadeus/dist/src/tool-budget.js',
    'plugins/amadeus/tsconfig.json',
    'pnpm-lock.yaml',
  ],
  environment: {
    fixtureId: 'lab-tool-result-size-v1',
    concurrency: 1,
    coldWarm: 'warm',
  },
  scenarios: [{
    name: 'lab.tool_result_size.synthetic',
    run: async () => ({ resultBytes: resultBytes(fixture) }),
  }],
};
