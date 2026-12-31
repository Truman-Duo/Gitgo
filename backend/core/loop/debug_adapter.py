"""Bounded DAP messages for Runtime-owned binary pipes. Never opens a listener."""
import json
import queue
import threading
import time


class AdapterLost(RuntimeError):
    pass


def _read_frame(stream):
    header = stream.readline(81)
    if not header.startswith(b"Content-Length: ") or not header.endswith(b"\r\n"):
        raise AdapterLost("Missing DAP message header")
    digits = header[16:-2]
    if not digits.isdigit() or not 0 < int(digits) <= 256 * 1024 or stream.readline(3) != b"\r\n":
        raise AdapterLost("Invalid DAP message size or separator")
    remaining = int(digits)
    body = bytearray()
    while remaining:
        chunk = stream.read(remaining)
        if not chunk:
            raise AdapterLost("Incomplete DAP message")
        body.extend(chunk)
        remaining -= len(chunk)
    value = json.loads(body.decode("utf8"))
    if not isinstance(value, dict) or type(value.get("seq")) is not int:
        raise AdapterLost("Invalid DAP envelope")
    return value


class AdapterChannel:
    """The caller owns pipe closure and the adapter's OS lifetime."""

    def __init__(self, reader, writer):
        self._writer = writer
        self._inbox = queue.Queue(maxsize=32)
        self._lost = threading.Event()
        self._seq = 0
        self._thread = threading.Thread(target=self._read, args=(reader,), daemon=True, name="gitgo-dap")
        self._thread.start()

    def _read(self, reader):
        try:
            while not self._lost.is_set():
                self._inbox.put_nowait(_read_frame(reader))
        except (OSError, ValueError, RecursionError, AdapterLost, queue.Full):
            # Retain the ordering of already received exit/termination events.
            self._lost.set()

    def send(self, command, arguments):
        if self._lost.is_set():
            raise AdapterLost("Adapter pipe closed or exceeded the message limit")
        self._seq += 1
        data = json.dumps({"seq": self._seq, "type": "request", "command": command,
                           "arguments": arguments}, allow_nan=False).encode("utf8")
        if len(data) > 8192:
            raise ValueError("DAP request exceeds the byte limit")
        frame = b"Content-Length: %d\r\n\r\n" % len(data) + data
        try:
            if self._writer.write(frame) != len(frame):
                raise AdapterLost("Incomplete DAP write")
            self._writer.flush()
        except (OSError, ValueError) as exc:
            raise AdapterLost("Cannot confirm DAP dispatch") from exc
        return self._seq

    def receive(self, deadline):
        while True:
            if self._lost.is_set() and self._inbox.empty():
                raise AdapterLost("Adapter pipe closed or exceeded the message limit")
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError("Still waiting for the adapter")
            try:
                return self._inbox.get(timeout=min(left, .1))
            except queue.Empty:
                continue

    def detach(self):
        self._lost.set()
