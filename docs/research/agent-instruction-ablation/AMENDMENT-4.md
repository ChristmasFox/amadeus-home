# Ablation report reconciliation

Registered after all candidate artifacts and blind scores were locked, before final analysis.

The score-bearing condition metadata records the actual common parent as `e13c5211de54840523739ff0313e46bbd7258dc8` for all 12 runs. Amendment 1 already supersedes the earlier `65129936...` baseline stated in the original preregistration. The one pilot on that earlier baseline is excluded; the three 32 KiB A-prefix runs are diagnostic only. The scored sample is three fresh runs each for A-full, B, and C.

Amendment 1 planned a `gpt-6.2-luna` judge. The locked `blind-judge-results.json` records the judge actually used: `gpt-5.6-luna`, distinct from the `gpt-6-luna` coding model. It received only anonymized diffs, build artifacts, probe results, and the registered review rubric. This is a model-version deviation; blindness and judge independence were preserved.

The registered rule refers to paired replicates but did not name a pairing key. For reporting, replicate 1, 2, and 3 are paired by each condition's launch order; the three A-full reruns are paired by their own launch order. Under this mapping, B scores higher than C in 1/3 pairs; A-full scores higher than B in 0/3 pairs. No conclusion depends on the pairing: neither larger condition meets the required +2 median margin.
