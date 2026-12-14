"""Control one OBS v5 save through a fresh loopback connection."""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import socket
import time
import uuid
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Protocol


class Socket(Protocol):
    def recv(self) -> str: ...
    def send(self, data: str) -> int: ...


def _hash(value: str) -> str:
    return base64.b64encode(hashlib.sha256(value.encode()).digest()).decode()


def _authenticate(ws: Socket, password: str) -> None:
    hello = json.loads(ws.recv())
    if hello["op"] != 0:
        raise ValueError("no_hello")
    auth = hello["d"]["authentication"]
    response = _hash(_hash(password + auth["salt"]) + auth["challenge"])
    ws.send(json.dumps({"op": 1, "d": {
        "rpcVersion": 1, "eventSubscriptions": 1 << 6, "authentication": response
    }}))
    if json.loads(ws.recv())["op"] != 2:
        raise ValueError("obs_auth_failed")


def active(ws: Socket, password: str) -> bool:
    _authenticate(ws, password)
    request_id = uuid.uuid4().hex
    ws.send(json.dumps({"op": 6, "d": {"requestType": "GetReplayBufferStatus", "requestId": request_id}}))
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        message = json.loads(ws.recv())
        data = message["d"]
        if message["op"] == 7 and data["requestId"] == request_id:
            if data["requestStatus"]["result"] is not True:
                raise ValueError("obs_status_failed")
            return data["responseData"]["outputActive"] is True
    raise TimeoutError("no_obs_status")


def save_replay(ws: Socket, password: str) -> Path:
    _authenticate(ws, password)
    request_id = uuid.uuid4().hex
    ws.send(json.dumps({"op": 6, "d": {"requestType": "SaveReplayBuffer", "requestId": request_id}}))
    deadline = time.monotonic() + 20
    result, path = False, None
    while time.monotonic() < deadline:
        message = json.loads(ws.recv())
        data = message["d"]
        if message["op"] == 7 and data["requestId"] == request_id:
            if data["requestStatus"]["result"] is not True:
                raise ValueError("obs_save_failed")
            result = True
        if message["op"] == 5 and data["eventType"] == "ReplayBufferSaved":
            if path is not None:
                raise ValueError("multiple_saves")
            path = Path(data["eventData"]["savedReplayPath"])
        if result and path is not None:
            return path
    raise TimeoutError("no_saved_event")


@contextmanager
def _connect(port: int):
    import websocket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as local:
        local.settimeout(3)
        local.connect((str(ipaddress.IPv4Address(socket.INADDR_LOOPBACK)), port))
        with closing(websocket.create_connection(f"ws://localhost:{port}", socket=local,
                                                  redirect_limit=0, timeout=20)) as ws:
            yield ws


def running(port: int, password: str) -> bool:
    import websocket

    try:
        with _connect(port) as ws:
            return active(ws, password)
    except websocket.WebSocketException as error:
        raise OSError("obs_unreachable") from error


def request(port: int, password: str) -> Path:
    with _connect(port) as ws:
        return save_replay(ws, password)
