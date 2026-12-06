"""Starts a built Windows NooNoo's engine the way NooNoo.exe does, with the Python bundled next to it,
and checks that it says it's ready, serves its page and API, and stops when its stdin closes.
    python windows/smoke_test.py build/windows/NooNoo"""
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path


def main(dist):
    dist = Path(dist).resolve()
    python = dist / "python" / "python.exe"
    engine = dist / "engine"
    for p in (dist / "NooNoo.exe", python, engine / "noonoo" / "__main__.py", engine / "app" / "Info.plist"):
        if not p.exists():
            raise SystemExit("missing: %s" % p)
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONUNBUFFERED="1", PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
    proc = subprocess.Popen([str(python), "-m", "noonoo", "--serve", "--no-setup"], cwd=str(engine), env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                            encoding="utf-8")
    lines = []
    threading.Thread(target=lambda: [lines.append(l.rstrip()) for l in proc.stdout], daemon=True).start()
    errors = []
    threading.Thread(target=lambda: [errors.append(l.rstrip()) for l in proc.stderr], daemon=True).start()
    try:
        deadline = time.time() + 60
        while not any(l.startswith("NOONOO_READY ") for l in lines):
            if proc.poll() is not None or time.time() > deadline:
                raise SystemExit("engine didn't start:\n" + "\n".join(lines + errors))
            time.sleep(0.2)
        url = next(l for l in lines if l.startswith("NOONOO_READY ")).split(" ", 1)[1]
        print("ready:", url.split("?")[0])
        assert "shell=app" in url and "frame=" in url, url
        page = urllib.request.urlopen(url, timeout=20).read().decode()
        assert "NooNoo" in page and "app.js" in page, page[:300]
        token = url.split("t=", 1)[1].split("&", 1)[0]
        req = urllib.request.Request(url.split("/?")[0] + "/api/settings", headers={"X-Token": token})
        settings = json.loads(urllib.request.urlopen(req, timeout=20).read().decode())
        assert settings.get("platform") == "windows", settings.get("platform")
        print("page and API OK; platform:", settings["platform"], "; downloads to:", settings["settings"]["output_dir"])
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            proc.kill()
            raise SystemExit("engine didn't stop when its stdin closed")
    print("engine stopped with code", proc.returncode)
    if errors:
        print("engine log:\n  " + "\n  ".join(errors[-20:]))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "build/windows/NooNoo")
