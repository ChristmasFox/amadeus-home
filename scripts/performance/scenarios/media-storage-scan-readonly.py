#!/usr/bin/env python3
"""Read-only media storage scan benchmark (readdir + lstat only, no file content reads or writes)."""

import argparse
import json
import math
import os
import platform
import time


def percentile(sorted_values: list[float], pct: float) -> float:
    if not sorted_values:
        return 0.0
    idx = math.ceil((pct / 100.0) * len(sorted_values)) - 1
    idx = max(0, min(len(sorted_values) - 1, idx))
    return sorted_values[idx]


def summarize(samples: list[float]) -> dict[str, float]:
    ordered = sorted(samples)
    return {
        "min": round(ordered[0], 3),
        "p50": round(percentile(ordered, 50), 3),
        "p95": round(percentile(ordered, 95), 3),
        "p99": round(percentile(ordered, 99), 3),
        "max": round(ordered[-1], 3),
    }


def scan_tree_readonly(root_path: str) -> tuple[int, int, int]:
    """Traverse root_path with scandir/lstat only; returns (dirs, files, errors)."""
    dirs = 0
    files = 0
    errors = 0
    stack = [root_path]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    try:
                        st = entry.stat(follow_symlinks=False)
                        if entry.is_dir(follow_symlinks=False):
                            dirs += 1
                            stack.append(entry.path)
                        else:
                            _ = st.st_size
                            files += 1
                    except OSError:
                        errors += 1
        except OSError:
            errors += 1
    return dirs, files, errors


def measure_target(label: str, root_path: str, warmups: int, measurements: int) -> dict:
    warmup_ms: list[float] = []
    formal_ms: list[float] = []
    last_counts = (0, 0)
    total_errors = 0

    for i in range(warmups + measurements):
        t0 = time.monotonic_ns()
        dirs, files, errs = scan_tree_readonly(root_path)
        elapsed_ms = (time.monotonic_ns() - t0) / 1_000_000.0
        last_counts = (dirs, files)
        total_errors += errs
        if i < warmups:
            warmup_ms.append(elapsed_ms)
        else:
            formal_ms.append(elapsed_ms)

    return {
        "target": label,
        "dirCount": last_counts[0],
        "fileCount": last_counts[1],
        "warmups": warmups,
        "measurements": measurements,
        "errors": total_errors,
        "errorRate": round(total_errors / max(1, warmups + measurements), 6),
        "warmupMs": summarize(warmup_ms) if warmup_ms else None,
        "durationMs": summarize(formal_ms),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Read-only Avalon media storage scan benchmark")
    parser.add_argument("--warmups", type=int, default=5)
    parser.add_argument("--measurements", type=int, default=20)
    parser.add_argument("--label", default=platform.system().lower())
    args = parser.parse_args()

    targets = [
        ("downloads_complete", "/Volumes/Avalon/downloads/complete"),
        ("media_library", "/Volumes/Avalon/media"),
    ]
    results = [
        measure_target(label, path, args.warmups, args.measurements)
        for label, path in targets
    ]
    output = {
        "runner": args.label,
        "platform": platform.system().lower(),
        "machine": platform.machine(),
        "python": platform.python_version(),
        "results": results,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
