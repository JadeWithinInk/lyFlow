import json
import os
import subprocess
import sys
import tempfile


def check(server, version):
    def send(message):
        server.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        server.stdin.flush()

    def call(request_id, method, params):
        send({"id": request_id, "method": method, "params": params})
        reply = json.loads(server.stdout.readline())
        if reply.get("id") != request_id or "error" in reply:
            raise SystemExit(f"{method} failed: {reply}")
        return reply["result"]

    hello = call(1, "initialize", {
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": {"name": "release-test", "version": "0"},
    })
    if hello["serverInfo"]["version"] != version:
        raise SystemExit(f"Unexpected CLI version: {hello['serverInfo']}, expected {version}")
    send({"method": "notifications/initialized"})
    names = {tool["name"] for tool in call(2, "tools/list", {})["tools"]}
    missing = {"run_graph", "eval", "view_outputs"} - names
    if missing:
        raise SystemExit(f"lyflow mcp is missing tools: {sorted(missing)}")


def run(cli, root, version, work):
    with subprocess.Popen(
        [cli, "mcp", "--root", root], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        env={**os.environ, "LYFLOW_WORK_DIR": work}, text=True, encoding="utf-8",
    ) as server:
        try:
            check(server, version)
            server.stdin.close()
            if server.wait(timeout=30):
                raise SystemExit(f"lyflow mcp exited with {server.returncode}")
        finally:
            if server.poll() is None:
                server.kill()


if __name__ == "__main__":
    if len(sys.argv) == 5:
        run(*sys.argv[1:])
    else:
        with tempfile.TemporaryDirectory(prefix="lyflow-mcp-") as work:
            run(*sys.argv[1:], work)
