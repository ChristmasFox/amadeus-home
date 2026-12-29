"""Run through noninteractive SSH on IBM with Python 3.12 and the probe beside this file."""
import math
import subprocess
from http.client import HTTPConnection
from pathlib import Path


def parse(lines, prefix=""):
    result = {}
    for line in lines:
        if not line.strip():
            break
        if not line.startswith(prefix) or "{" in line or line.startswith("#"):
            continue
        name, value = line.split()
        number = float(value)
        if not math.isfinite(number) or number < 0:
            raise ValueError("invalid metric")
        key = name.removeprefix(prefix)
        if prefix and key == "thermal_cpu_temperature_celsius":
            key = "cpu_temperature_celsius"
        result[key] = number
    return result


def compare(new, old):
    for key in ("memory_total_bytes", "gpu_memory_total_bytes"):
        if key not in new or key not in old or new[key] != old[key]:
            raise ValueError(f"capacity missing or inconsistent: {key}")
    if new["memory_used_bytes"] + new["memory_available_bytes"] != new["memory_total_bytes"]:
        raise ValueError("memory accounting mismatch")
    for key in ("cpu_busy_percent", "gpu_busy_percent", "gpu_memory_used_bytes",
                "network_receive_bps", "network_send_bps", "gpu_temperature_celsius"):
        if key in old and key not in new:
            raise ValueError(f"missing counter: {key}")
        if key.endswith("_percent") and new.get(key, 0) > 100:
            raise ValueError(f"invalid percentage: {key}")
    for key in sorted(new.keys() | {"cpu_temperature_celsius", "cpu_power_watts", "gpu_power_watts"}):
        current = f"{new[key]:.2f}" if key in new else "missing"
        legacy = f"{old[key]:.2f}" if key in old else "missing"
        print(f"{key} rust={current} legacy={legacy}")


def main():
    exe = Path(__file__).resolve().with_name("amadeus-collector.exe")
    with subprocess.Popen([str(exe)], stdout=subprocess.PIPE, text=True,
                          creationflags=subprocess.CREATE_NO_WINDOW) as probe:
        try:
            for _ in range(5):
                sample = parse(probe.stdout)
                conn = HTTPConnection("127.0.0.1", 19182, timeout=2)
                try:
                    conn.request("GET", "/metrics")
                    response = conn.getresponse()
                    if response.status != 200:
                        raise RuntimeError("legacy collector unavailable")
                    compare(sample, parse(response.read(32768).decode().splitlines(), "ibm5100_"))
                finally:
                    conn.close()
            if probe.wait(timeout=5):
                raise RuntimeError("probe failed")
        finally:
            if probe.poll() is None:
                probe.kill()


if __name__ == "__main__":
    main()
