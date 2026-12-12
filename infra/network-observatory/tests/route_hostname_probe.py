#!/usr/bin/env python3
"""Run the production ucode interpreter over stdin, without changing the router."""
import copy
import json
import os
from pathlib import Path
import subprocess

BASE = Path(__file__).resolve().parent
sampler = (BASE.parent / "openwrt/route-sampler.uc").read_text()
fixture = json.loads((BASE / "fixtures/route-sampler.json").read_text())
ssh = ["ssh", "-i", os.environ['ANO_SSH_KEY'], "-o", "IdentitiesOnly=yes",
       "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "root@" + os.environ['ANO_ROUTER_IP']]


def run(fixture, host, address):
    cmd = ("ucode -DROUTE_MODE=test -DROUTE_CONFIG= -DROUTE_DETAIL_ID=gaming-pc "
           f"-DROUTE_DETAIL_IP={address} -DROUTE_DETAIL_HOST={host} -DROUTE_FIXTURE= -")
    start = sampler.index("function getFixture()")
    end = sampler.index("function getLiveSnapshot()")
    script = sampler[:start] + "function getFixture() { return " + json.dumps(fixture) + "; }\n" + sampler[end:]
    result = subprocess.run(ssh + [cmd], input=script, text=True, check=True,
                            capture_output=True, timeout=12)
    rows = [json.loads(row) for row in result.stdout.splitlines()]
    assert all(row["event"] not in ("route_sampler_event_dropped", "route_sampler_poll") for row in rows)
    assert not any(key in result.stdout for key in ("sourceIP", "client-a", "client-b", host or "fixture-direct-id"))
    return rows


def main():
    sample = fixture["snapshots"][0]
    a, b = sample["connections"][:2]
    assert (a["metadata"]["sourceIP"], b["metadata"]["sourceIP"]) == ("client-a", "client-b")
    snapshots = []
    for i, owner in enumerate(("client-a", "client-a", "client-b", None, "client-b")):
        items = copy.deepcopy([a, b])
        for conn in items:
            conn["upload"] += i * 7
        snapshots.append({"resolved_client": owner, "connections": items})
    rows = run({"snapshots": snapshots}, "IBM-5100.local", "")
    summaries = [r for r in rows if r["event"] == "route_sampler_summary"]
    assert [s.get("detail_client_active_connections") for s in summaries] == [1, 1, 1, None, 1]
    assert all(s["active_connections"] == 2 for s in summaries)
    assert summaries[3]["detail_client_resolved"] is False
    traffic = [r["detail_client_upload_bytes_delta_by_outcome"] for r in rows
               if r["event"] == "route_sampler_traffic_summary"]
    assert traffic == [{}, {"direct": 7}, {}, None, {}], traffic
    events = [r["route_outcome"] for r in rows if r["event"] == "route_flow_observed"]
    assert events == ["direct", "proxy", "proxy"], events
    assert all(row["client_id"] == "gaming-pc" for row in rows if row["event"] == "route_flow_observed")
    print("PASS hostname change, expiry, reconnection, privacy and byte counters")
    assert any(r["event"] == "route_flow_observed" for r in run(fixture, "", "client-a"))
    assert not any(r["event"] == "route_flow_observed" for r in run(fixture, "", ""))
    print("PASS previous address and whole-network modes")


if __name__ == "__main__":
    main()
