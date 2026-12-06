"""Local HTTP API + static UI. Bound to 127.0.0.1 and guarded by a per-launch token."""
import json
import mimetypes
import os
import re
import secrets
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from . import editor as editor_mod
from . import engine as engine_mod
from . import settings as settings_mod
from . import tools
from . import updater as updater_mod

WEB_DIR = Path(__file__).parent / "web"
WINDOWS = os.name == "nt"
TOKEN = secrets.token_urlsafe(24)
# Remote images are search thumbnails; media is the trim window's preview, always served by us.
# Scripts must be ours, so injected markup can't run code.
CSP = ("default-src 'none'; script-src 'self' 'nonce-%s'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data: https: http:; media-src 'self'; connect-src 'self'; font-src 'self'; "
       "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


class App:
    def __init__(self):
        self.engine = engine_mod.Engine()
        self.library = editor_mod.Library(self.engine)
        self.updater = updater_mod.Updater()
        self.searcher = engine_mod.Searcher()
        self.tool_log = []
        self.tools_busy = False
        self.window = None  # set by the pywebview launcher

    def install_tools(self, names=None, update=False):
        if self.tools_busy:
            return
        self.tools_busy = True

        def log(msg):
            self.tool_log.append(msg)
            del self.tool_log[:-50]

        def work():
            try:
                if update:
                    tools.update(log)
                else:
                    tools.ensure(log, names)
                log("Done.")
            finally:
                self.tools_busy = False

        threading.Thread(target=work, daemon=True).start()

    def keep_engine_current(self, every=12 * 3600):
        """yt-dlp keeps up with sites by releasing often; install each new release without being asked."""
        def loop():
            time.sleep(20)   # after the window is up and any first downloads have started
            while True:
                if settings_mod.load()["auto_update_engine"] and not tools.missing() and not self.tools_busy:
                    self.tools_busy = True
                    try:
                        new = tools.update_ytdlp(self.tool_log.append)
                        if new:
                            self.tool_log.append("Updated yt-dlp to %s automatically." % new)
                    except Exception as e:   # offline, GitHub down, a check failed: keep the current copy
                        self.tool_log.append("Automatic yt-dlp update skipped: %s" % e)
                    finally:
                        del self.tool_log[:-50]
                        self.tools_busy = False
                time.sleep(every)
        threading.Thread(target=loop, daemon=True).start()


def clean_folder(raw):
    """A folder path as typed or pasted -> {"path", "exists"}, or {"error"} saying what's wrong with it."""
    p = (raw or "").strip()
    if len(p) > 1 and p[0] == p[-1] and p[0] in "\"'":     # 'quoted' or "quoted"
        p = p[1:-1].strip()
    if p.lower().startswith("file://"):                    # a dragged or copied file URL
        p = unquote(urlparse(p).path)
        if WINDOWS and re.match(r"^/[A-Za-z]:", p):          # file:///C:/Users -> C:/Users
            p = p[1:]
    if re.search(r"[\x00-\x1f]", p):
        return {"error": "That doesn't look like a folder path."}
    if not WINDOWS and not os.path.exists(os.path.expanduser(p)):
        p = re.sub(r"\\(.)", r"\1", p)                      # copied from Terminal: My\ Folder
    p = os.path.expanduser(p)
    if not os.path.isabs(p):
        return {"error": "Enter the full path to the folder, such as %s." % (
            r"C:\Users\You\Videos or D:\Media" if WINDOWS else "~/Movies or /Volumes/Drive/Media")}
    p = os.path.normpath(p)
    if os.path.exists(p) and not os.path.isdir(p):
        return {"error": "That's a file, not a folder: %s" % p}
    parent = p
    while not os.path.exists(parent):                      # new folders are created when a download lands
        parent = os.path.dirname(parent)
    if not os.access(parent, os.W_OK):
        return {"error": "NooNoo can't save there, because it can't write to %s. If it's on a drive, is the drive connected?" % parent}
    return {"path": p, "exists": os.path.isdir(p)}


def make_handler(app):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        # ---- helpers -------------------------------------------------------
        def _send(self, code, body=b"", ctype="application/json", headers=None):
            if isinstance(body, (dict, list)):
                body = json.dumps(body).encode()
            elif isinstance(body, str):
                body = body.encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _file(self, path, ctype=None):
            """A file, in the byte ranges a <video> asks for (WebKit won't play media without them)."""
            try:
                size = path.stat().st_size
                f = open(path, "rb")
            except OSError:
                return self._send(404, {"error": "not found"})
            with f:
                ctype = ctype or mimetypes.guess_type(str(path))[0] or "application/octet-stream"
                m = re.match(r"bytes=(\d*)-(\d*)$", self.headers.get("Range") or "")
                start, end = 0, size - 1
                if m and (m.group(1) or m.group(2)):
                    if m.group(1):
                        start = int(m.group(1))
                        end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
                    else:   # "bytes=-N": the last N bytes
                        start = max(0, size - int(m.group(2)))
                    if start > end or start >= size:
                        return self._send(416, b"", ctype, {"Content-Range": "bytes */%d" % size})
                self.send_response(206 if m else 200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(end - start + 1))
                self.send_header("Accept-Ranges", "bytes")
                if m:
                    self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                if self.command == "HEAD":
                    return
                f.seek(start)
                left = end - start + 1
                try:
                    while left > 0:
                        chunk = f.read(min(left, 256 * 1024))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        left -= len(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    pass   # the player moved on to another range

        def _host_ok(self):
            host = (self.headers.get("Host") or "").split(":")[0]
            return host in ("127.0.0.1", "localhost")

        def _authed(self, q):
            return secrets.compare_digest(self.headers.get("X-Token") or (q.get("t") or [""])[0], TOKEN)

        def _body(self):
            n = int(self.headers.get("Content-Length") or 0)
            return json.loads(self.rfile.read(n) or b"{}") if n else {}

        # ---- GET -----------------------------------------------------------
        def do_GET(self):
            u = urlparse(self.path)
            q = parse_qs(u.query)
            if not self._host_ok():
                return self._send(403, {"error": "bad host"})
            if u.path == "/":
                if not self._authed(q):
                    return self._send(403, "Forbidden", "text/plain")
                nonce = secrets.token_urlsafe(16)
                html = (WEB_DIR / "index.html").read_text(encoding="utf-8").replace("__TOKEN__", TOKEN).replace("__NONCE__", nonce)
                return self._send(200, html, "text/html; charset=utf-8", {"Content-Security-Policy": CSP % nonce})
            if u.path.startswith("/static/"):
                f = (WEB_DIR / u.path[len("/static/"):]).resolve()
                if WEB_DIR.resolve() not in f.parents or not f.is_file():
                    return self._send(404, {"error": "not found"})
                return self._send(200, f.read_bytes(), mimetypes.guess_type(str(f))[0] or "application/octet-stream")
            if not self._authed(q):
                return self._send(403, {"error": "forbidden"})
            if u.path == "/api/state":
                snap = app.engine.snapshot()
                snap["tools_busy"] = app.tools_busy
                snap["update"] = app.updater.snapshot()
                return self._send(200, snap)
            if u.path == "/api/job":
                return self._send(200, app.engine.job((q.get("id") or [""])[0], with_log=True) or {})
            if u.path == "/api/settings":
                return self._send(200, {"settings": settings_mod.load(), "defaults": settings_mod.DEFAULTS,
                                        "video_formats": {k: v["label"] for k, v in engine_mod.VIDEO_FORMATS.items()},
                                        "edit_formats": [k for k, v in engine_mod.VIDEO_FORMATS.items() if v.get("edit")],
                                        "audio_formats": engine_mod.AUDIO_FORMATS,
                                        "export_exts": {**{"v:" + k: v["ext"] for k, v in engine_mod.VIDEO_FORMATS.items()},
                                                        **{"a:" + k: v[0] for k, v in engine_mod.AUDIO_ENCODERS.items()}},
                                        "cookie_sites": {k: v[0] for k, v in settings_mod.COOKIE_SITES.items()},
                                        "home": str(Path.home()), "platform": "windows" if WINDOWS else "mac"})
            if u.path == "/api/clip":   # the trim window's preview copy and sound picture
                jid = (q.get("id") or [""])[0]
                what = (q.get("what") or [""])[0]
                names = {"video": "preview.mp4", "audio": "preview.m4a", "wave": "wave.png"}
                if not re.fullmatch(r"[0-9a-f]{10}", jid) or what not in names or not app.engine.job(jid):
                    return self._send(404, {"error": "not found"})
                return self._file(engine_mod.TEMP_DIR / jid / names[what])
            if u.path == "/api/edit/list":
                return self._send(200, {"items": app.library.items()})
            if u.path == "/api/edit/state":
                return self._send(200, app.library.state((q.get("sid") or [""])[0]))
            if u.path == "/api/edit/media":   # the Edit tab's playing copy and sound picture
                sid = (q.get("sid") or [""])[0]
                f = app.library.media(sid, (q.get("what") or [""])[0])
                if not f or not app.library.path_of(sid):
                    return self._send(404, {"error": "not found"})
                return self._file(f)
            if u.path == "/api/tools":
                return self._send(200, {"status": tools.status(), "missing": tools.missing(),
                                        "busy": app.tools_busy, "log": app.tool_log[-20:],
                                        "bin": str(tools.BIN_DIR)})
            return self._send(404, {"error": "not found"})

        do_HEAD = do_GET

        # ---- POST ----------------------------------------------------------
        def do_POST(self):
            u = urlparse(self.path)
            if not self._host_ok() or not self._authed({}):
                return self._send(403, {"error": "forbidden"})
            try:
                body = self._body()
            except ValueError:
                return self._send(400, {"error": "bad json"})
            try:
                return self._send(200, self._route(u.path, body))
            except Exception as e:
                return self._send(500, {"error": str(e)})

        def _route(self, path, b):
            s = settings_mod.load()
            if path == "/api/search":
                if tools.missing():
                    raise RuntimeError("Download engine not installed yet - see Tools > Engine.")
                return app.searcher.search(b.get("id") or "x", b.get("query", ""), b.get("source", "youtube"))
            if path == "/api/notify/missing":   # fixed wording: a page can't use this to post its own text
                if s["notify_done"]:
                    n, label = int(b.get("count") or 0), str(b.get("label") or "the list")[:80]
                    engine_mod.notify("Not everything was found", "%d from %s won't download." % (n, label))
                return {"ok": True}
            if path == "/api/search/details":
                return {"details": app.searcher.details(b.get("id") or "x", [u for u in b.get("urls", []) if u][:10],
                                                        b.get("kind", "video"))}
            if path == "/api/update/check":
                return app.updater.check()
            if path == "/api/update/download":
                return app.updater.download()
            if path == "/api/update/skip":
                app.updater.skip(b.get("version", ""))
                return app.updater.snapshot()
            if path == "/api/update/install":
                return app.updater.install(app.engine)
            if path == "/api/search/cancel":
                app.searcher.cancel(b.get("id"))
                return {"ok": True}
            if path == "/api/download":
                return {"ids": app.engine.add(b.get("items", []), b.get("kind", "video"), b.get("quality", ""),
                                              b.get("vformat", ""), b.get("aformat", ""), b.get("folder", ""),
                                              b.get("fps", ""), b.get("clip"))}
            if path == "/api/job/trim":
                return {"ok": app.engine.set_trim(b.get("id"), b.get("start"), b.get("end"))}
            if path == "/api/edit/add":
                return app.library.add(b.get("path"))
            if path == "/api/edit/open":
                return app.library.open(b.get("sid"))
            if path == "/api/edit/remove":
                app.library.remove(b.get("sid"))
                return {"ok": True}
            if path == "/api/edit/export":
                folder = clean_folder(b.get("folder") or s["output_dir"])
                if folder.get("error"):
                    raise RuntimeError(folder["error"])
                if b.get("job"):
                    return {"ok": app.engine.set_trim(b.get("job"), b.get("start"), b.get("end"), b.get("spec") or {}, folder["path"])}
                sid = b.get("sid") or ""
                src = app.library.path_of(sid)
                info = editor_mod.load_info(sid, src) if src else None
                if not info:
                    raise RuntimeError("Open this file in the Edit tab first, so NooNoo can measure it")
                jid = app.engine.add_export(src, sid, info["len"], b.get("start"), b.get("end"), b.get("spec") or {}, folder["path"])
                j = app.engine.jobs.get(jid)
                return {"id": jid, "replaces": bool(j and j.replace)}
            if path == "/api/choose-file":
                return {"path": choose_file(b.get("start") or s["output_dir"])}
            if path == "/api/job/action":
                ids = b.get("ids") or [b.get("id")]
                for jid in ids:
                    app.engine.action(jid, b.get("action"))
                return {"ok": True}
            if path == "/api/jobs/bulk":
                app.engine.bulk(b.get("action"))
                return {"ok": True}
            if path == "/api/settings":
                return {"settings": settings_mod.save(dict(s, **b.get("settings", {})))}
            if path == "/api/settings/reset":
                return {"settings": settings_mod.save({})}
            if path == "/api/tools/install":
                app.install_tools(update=bool(b.get("update")))
                return {"ok": True}
            if path == "/api/open":
                return self._open(b, s)
            if path == "/api/check-folder":
                return clean_folder(b.get("path"))
            if path == "/api/choose-folder":
                return {"path": choose_folder(b.get("start") or s["output_dir"])}
            if path == "/api/window":
                return window_action(app, b.get("action"), b)
            raise RuntimeError("unknown endpoint")

        def _open(self, b, s):
            what, target = b.get("what"), b.get("path") or ""
            if what == "url":
                if not re.match(r"^https?://", target):
                    raise RuntimeError("not a web link")
                _shell_open(target)
            elif what == "folder":
                d = os.path.expanduser(target or s["output_dir"])
                known = {os.path.realpath(x.folder) for x in app.engine.jobs.values() if x.folder}
                known.add(os.path.realpath(os.path.expanduser(s["output_dir"])))
                if target and (d.endswith((".app", ".app/")) or os.path.realpath(d) not in known):
                    raise RuntimeError("Not one of your download folders")
                os.makedirs(d, exist_ok=True)
                _shell_open(d, folder=True)
            elif what in ("file", "reveal"):
                downloaded = {os.path.realpath(f) for f in app.engine.known_files()}
                downloaded |= {os.path.realpath(it["path"]) for it in app.library.items() if it.get("path")}
                if os.path.realpath(target) not in downloaded or not os.path.exists(target):
                    raise RuntimeError("File not found (moved or deleted?)")
                if what == "file":
                    _shell_open(target)
                else:
                    _reveal(target)
            return {"ok": True}

    return Handler


def _shell_open(target, folder=False):
    """Open a web link, folder or file the way the system does (default browser, Finder / Explorer, the
    file's app). Callers check target first: only web links, download folders and downloaded files."""
    if WINDOWS:
        if folder:   # always in Explorer: a folder is never run as a program
            subprocess.Popen(["explorer", os.path.normpath(target)])
        elif re.match(r"^https?://", target) or editor_mod.MEDIA_EXT.search(target):
            os.startfile(target)   # noqa: S606  (checked by the caller)
        else:   # Windows would run a .exe, .bat, .lnk... as a program: show it instead
            _reveal(target)
    else:
        subprocess.Popen(["open", target])


def _reveal(target):
    if WINDOWS:
        subprocess.Popen('explorer /select,"%s"' % os.path.normpath(target).replace('"', ""))
    else:
        subprocess.Popen(["open", "-R", target])


def choose_folder(start):
    start = os.path.expanduser(start)
    while start and not os.path.isdir(start):
        start = os.path.dirname(start)
    if WINDOWS:   # the NooNoo window has its own; in a browser there's the Save to box
        return None
    script = ('POSIX path of (choose folder with prompt "Save downloads to:" default location (POSIX file %s))'
              % json.dumps(start or str(Path.home())))
    out = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
    return out.stdout.strip().rstrip("/") or None


def choose_file(start):
    start = os.path.expanduser(start)
    while start and not os.path.isdir(start):
        start = os.path.dirname(start)
    if WINDOWS:
        return None
    script = ('POSIX path of (choose file with prompt "Add to the Edit tab:" of type {"public.movie", "public.audio"} '
              'default location (POSIX file %s))' % json.dumps(start or str(Path.home())))
    out = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
    return out.stdout.strip() or None


def window_action(app, action, args=None):
    args = args or {}
    w = app.window
    if not w:
        return {"ok": False}
    if action == "minimize":
        w.minimize()
    elif action == "maximize":
        maxed = getattr(app, "_maxed", False)
        try:
            (w.restore if maxed else w.maximize)()
        except AttributeError:
            w.toggle_fullscreen()
        app._maxed = not maxed
    elif action == "resize":
        w.resize(int(args.get("w", 1100)), int(args.get("h", 720)))
    elif action == "close":
        threading.Thread(target=lambda: (time.sleep(0.05), w.destroy()), daemon=True).start()
    return {"ok": True}


def serve(app, port=0):
    httpd = ThreadingHTTPServer(("127.0.0.1", port), make_handler(app))
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, "http://127.0.0.1:%d/?t=%s" % (httpd.server_address[1], TOKEN)
