"""Private NDJSON bridge to a service-owned, real Jupyter Python kernel."""
import json
import importlib.util
import os
import queue
import signal
import subprocess
import sys
import threading
import time

from jupyter_client import KernelManager

MAX_OUTPUT_BYTES = 240_000
MAX_OUTPUTS = 96
write_lock = threading.Lock()
commands = queue.Queue()
stopping = threading.Event()
interrupted = threading.Event()
manager = None
client = None
starting = True


def emit(value):
    with write_lock:
        sys.stdout.write(json.dumps(value, ensure_ascii=True, allow_nan=False) + "\n")
        sys.stdout.flush()


def terminate(_signum, _frame):
    stopping.set()
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    raise SystemExit(0)


def read_commands():
    try:
        for line in sys.stdin:
            value = json.loads(line)
            if value.get("type") == "interrupt":
                interrupted.set()
                if starting:
                    os.kill(os.getpid(), signal.SIGTERM)
                elif manager is not None and manager.has_kernel:
                    manager.interrupt_kernel()
            elif value.get("type") == "shutdown":
                stopping.set()
                os.kill(os.getpid(), signal.SIGTERM)
                return
            elif value.get("type") == "execute":
                interrupted.clear()
                commands.put(value)
    finally:
        if not stopping.is_set():
            stopping.set()
            os.kill(os.getpid(), signal.SIGTERM)


def execute(source, timeout, publish=True):
    if interrupted.is_set():
        return {"status": "interrupted", "outputs": [], "executionCount": None, "diagnostics": "Execution interrupted."}
    message_id = client.execute(source, allow_stdin=False, stop_on_error=True, silent=not publish, store_history=publish)
    outputs = []
    display_ids = {}
    execution_count = None
    reply = None
    idle = False
    clear_pending = False
    truncated = False
    output_bytes = 0
    deadline = time.monotonic() + timeout
    interrupt_deadline = None
    last_publish = 0.0
    dirty = False

    def add_output(output, display_id=None, update=False):
        nonlocal output_bytes, truncated, clear_pending, dirty
        if clear_pending:
            outputs.clear()
            display_ids.clear()
            output_bytes = 0
            clear_pending = False
        encoded = json.dumps(output, ensure_ascii=True, allow_nan=False)
        size = len(encoded)
        indices = display_ids.get(display_id, []) if update else []
        replaced_bytes = sum(len(json.dumps(outputs[index], ensure_ascii=True, allow_nan=False)) for index in indices)
        next_bytes = output_bytes - replaced_bytes + size * (len(indices) if indices else 1)
        if (not indices and len(outputs) >= MAX_OUTPUTS) or next_bytes > MAX_OUTPUT_BYTES:
            truncated = True
            return
        if indices:
            for index in indices:
                outputs[index] = output
        else:
            if display_id:
                display_ids.setdefault(display_id, []).append(len(outputs))
            outputs.append(output)
        output_bytes = next_bytes
        dirty = True

    while not (reply is not None and idle):
        if stopping.is_set():
            raise SystemExit(0)
        now = time.monotonic()
        if now >= deadline and interrupt_deadline is None:
            interrupted.set()
            manager.interrupt_kernel()
            interrupt_deadline = now + 2
        if interrupt_deadline is not None and now >= interrupt_deadline:
            return {"terminal": True, "status": "interrupted", "outputs": outputs, "executionCount": execution_count,
                    "diagnostics": "Jupyter execution exceeded its timeout and did not stop after interrupting. The kernel was stopped."}
        if not manager.is_alive():
            return {"terminal": True, "status": "unavailable", "outputs": outputs, "executionCount": execution_count,
                    "diagnostics": "The Jupyter kernel exited. Run the cell again to start a fresh kernel."}
        try:
            message = client.get_iopub_msg(timeout=0.05)
        except queue.Empty:
            message = None
        if message is not None and message.get("parent_header", {}).get("msg_id") == message_id:
            content = message.get("content", {})
            kind = message.get("msg_type")
            if kind == "status" and content.get("execution_state") == "idle":
                idle = True
            elif kind == "execute_input":
                execution_count = content.get("execution_count")
                dirty = True
            elif kind == "clear_output":
                if content.get("wait"):
                    clear_pending = True
                else:
                    outputs.clear()
                    display_ids.clear()
                    output_bytes = 0
                    dirty = True
            elif kind == "stream":
                add_output({"output_type": "stream", "name": content.get("name", "stdout"), "text": content.get("text", "")})
            elif kind in ("display_data", "execute_result", "update_display_data"):
                data = {key: value if isinstance(value, str) else json.dumps(value, ensure_ascii=True, default=str) for key, value in content.get("data", {}).items()
                        if key in ("text/plain", "text/html", "text/latex", "image/png", "image/jpeg", "application/json")}
                output = {"output_type": "execute_result" if kind == "execute_result" else "display_data", "data": data}
                if kind == "execute_result":
                    output["execution_count"] = content.get("execution_count")
                add_output(output, content.get("transient", {}).get("display_id"), kind == "update_display_data")
            elif kind == "error":
                add_output({"output_type": "error", "ename": content.get("ename", "Error"), "evalue": content.get("evalue", ""), "traceback": content.get("traceback", [])})
        if reply is None:
            try:
                message = client.get_shell_msg(timeout=0)
                if message.get("parent_header", {}).get("msg_id") == message_id:
                    reply = message.get("content", {})
                    execution_count = reply.get("execution_count", execution_count)
            except queue.Empty:
                pass
        now = time.monotonic()
        if publish and dirty and now - last_publish >= 0.08:
            emit({"type": "output", "outputs": outputs, "executionCount": execution_count})
            last_publish = now
            dirty = False
    status = "interrupted" if interrupted.is_set() or reply.get("ename") == "KeyboardInterrupt" else "ok" if reply.get("status") == "ok" else "error"
    diagnostics = "Output truncated at 240 KiB or 96 entries." if truncated else ""
    if interrupt_deadline is not None:
        diagnostics = "Execution timed out and was interrupted. " + diagnostics
    return {"status": status, "outputs": outputs, "executionCount": execution_count, "diagnostics": diagnostics}


def main():
    global manager, client, starting
    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    manager = KernelManager(kernel_name="python3")
    # Select the same interpreter as this bridge, independent of global kernelspecs.
    manager.kernel_spec.argv = [sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"]
    threading.Thread(target=read_commands, daemon=True).start()
    try:
        manager.start_kernel(cwd=sys.argv[1], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        provisioner = manager.provisioner
        emit({"type": "kernel", "pid": provisioner.pid})
        client = manager.client()
        client.start_channels()
        client.wait_for_ready(timeout=20)
        if importlib.util.find_spec("matplotlib") is not None:
            execute("%matplotlib inline", 15, publish=False)
        starting = False
        emit({"type": "ready"})
        while not stopping.is_set():
            try:
                command = commands.get(timeout=0.1)
            except queue.Empty:
                continue
            try:
                result = execute(command["source"], command["timeout"])
                emit({"type": "result", **result})
                if result.get("terminal"):
                    break
            except (RuntimeError, TimeoutError) as error:
                emit({"type": "result", "terminal": True, "preserveOutputs": True, "status": "interrupted" if isinstance(error, TimeoutError) else "unavailable", "outputs": [], "executionCount": None, "diagnostics": str(error)})
                break
    finally:
        stopping.set()
        if client is not None:
            client.stop_channels()
        if manager.has_kernel:
            manager.shutdown_kernel(now=True)


if __name__ == "__main__":
    main()
