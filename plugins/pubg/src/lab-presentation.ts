// Lab-only evidence tools produce structured input for the model, never a user-facing card.
export const labPresentation = {
  pubg_aggregate_telemetry: {
    classification: 'intermediate',
    render: (evidence: object) => JSON.stringify(evidence),
  },
  pubg_check_updates: {
    classification: 'intermediate',
    render: (evidence: object) => JSON.stringify(evidence),
  },
} as const;
