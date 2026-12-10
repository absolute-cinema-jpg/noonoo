"""Fetches and updates the external binaries NooNoo drives: yt-dlp, ffmpeg, ffprobe and deno.

Everything lives in NooNoo's data folder (~/Library/Application Support/NooNoo/bin on a Mac,
%LOCALAPPDATA%\\NooNoo\\bin on Windows) so the program folder stays code-only. Downloads go through
curl (built into macOS and Windows, and uses the system's trust store), and each one must pass
verify.py before it can replace anything. A failed check keeps the existing copy.
"""
import json
import os
import platform
import re
import shutil
import subprocess
import tempfile
import threading
import time
import weakref
import zipfile
from pathlib import Path

from . import verify

WINDOWS = os.name == "nt"

if WINDOWS:
    DATA_DIR = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "NooNoo"
else:
    DATA_DIR = Path.home() / "Library" / "Application Support" / "NooNoo"
BIN_DIR = DATA_DIR / "bin"

_ARM = platform.machine() == "arm64"
_FFMPEG_BASE = "https://ffmpeg.martin-riedl.de/redirect/latest/macos/%s/release/" % ("arm64" if _ARM else "amd64")

if WINDOWS:
    # 64-bit Intel/AMD builds everywhere: Windows on ARM runs them too.
    SOURCES = {
        "yt-dlp": (None, "yt-dlp_win/"),
        "deno": ("https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip",
                 "deno.exe"),
        # FFmpeg-Builds' newest release branch (not its daily snapshot of FFmpeg's development code);
        # one zip holds both ffmpeg and ffprobe.
        "ffmpeg": (None, "ffmpeg.exe"),
        "ffprobe": (None, "ffprobe.exe"),
    }
else:
    SOURCES = {
        # The "onedir" zip build: the single-file build unpacks itself (and gets re-scanned by macOS)
        # on every launch, ~13s per call; the unpacked one starts in ~0.3s.
        "yt-dlp": (None, "yt-dlp_macos/"),  # resolved to one release, so the file and its signature match
        "deno": ("https://github.com/denoland/deno/releases/latest/download/deno-%s-apple-darwin.zip"
                 % ("aarch64" if _ARM else "x86_64"), "deno"),
        "ffmpeg": (_FFMPEG_BASE + "ffmpeg.zip", "ffmpeg"),
        # ffprobe has no "latest" redirect; it is resolved next to wherever ffmpeg.zip redirects to.
        "ffprobe": (None, "ffprobe"),
    }

YTDLP_LATEST = "https://github.com/yt-dlp/yt-dlp/releases/latest"
YTDLP_RELEASE = "https://github.com/yt-dlp/yt-dlp/releases/download/%s/"
YTDLP_ARCHIVE = "yt-dlp_win.zip" if WINDOWS else "yt-dlp_macos.zip"
YTDLP_SUMS = "SHA2-256SUMS"
YTDLP_POINTER = "yt-dlp.dir"     # Windows: which unpacked yt-dlp folder is current (macOS uses a wrapper script)

FFMPEG_RELEASES = "https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/tags/latest"
FFMPEG_ASSET = re.compile(r"ffmpeg-n(\d+)\.(\d+)-latest-win64-gpl-\1\.\2\.zip")

VERSION_ARGS = {
    "yt-dlp": ["--version"],
    "deno": ["--version"],
    "ffmpeg": ["-hide_banner", "-version"],
    "ffprobe": ["-hide_banner", "-version"],
}


def path(name):
    if not WINDOWS:
        return BIN_DIR / name
    if name == "yt-dlp":   # the .exe inside the unpacked folder the pointer names
        try:
            rel = (BIN_DIR / YTDLP_POINTER).read_text(encoding="utf-8").strip()
        except OSError:
            rel = ""
        if rel and ".." not in rel:
            return BIN_DIR / rel
        return BIN_DIR / "yt-dlp.exe"
    return BIN_DIR / (name + ".exe")


def quiet_children():
    """Windows: NooNoo.exe runs the engine without a console, so every tool it started (yt-dlp, ffmpeg,
    curl...) would open a console window of its own. Start them all with none.

    They also get an empty stdin instead of the engine's own. The engine's stdin is the pipe NooNoo.exe
    closes to stop it, and a thread is always waiting to read it; a tool handed that same pipe can freeze
    as it starts (yt-dlp did: Search never finished)."""
    if not WINDOWS or getattr(subprocess.Popen, "_noonoo_quiet", False):
        return
    plain_init = subprocess.Popen.__init__

    def init(self, *args, **kwargs):
        if _closing.is_set() and not kwargs.pop("_while_closing", False):
            raise OSError("NooNoo is closing")
        kwargs.pop("_while_closing", None)
        if not kwargs.get("creationflags"):
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        if len(args) < 4 and kwargs.get("stdin") is None:   # Popen(args, bufsize, executable, stdin, ...)
            kwargs["stdin"] = subprocess.DEVNULL
        plain_init(self, *args, **kwargs)
        _children.add(self)
    subprocess.Popen.__init__ = init
    subprocess.Popen._noonoo_quiet = True


_children = weakref.WeakSet()    # Windows: every process the engine started (see quiet_children)
_closing = threading.Event()


def stop_children():
    """Windows: as the engine shuts down, stop everything it started that's still running. Engine.shutdown
    pauses the downloads first; this catches the rest (a tool update's download, a search, an update check),
    which otherwise carried on without NooNoo and kept its folder in use. Nothing new starts after this.
    (The app only ends the engine's whole tree itself if the engine takes too long to exit.)"""
    if not getattr(subprocess.Popen, "_noonoo_quiet", False):
        return
    _closing.set()
    for p in list(_children):
        if p.poll() is None:
            try:   # the tool and whatever it started, as engine._kill does
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True, timeout=10,
                               _while_closing=True)
            except (OSError, subprocess.TimeoutExpired):
                pass


def secure_data_dir():
    """Download history, settings and the tools themselves are for this account only. (On Windows
    the folder is in the account's own AppData, which only that account and administrators can open.)"""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not WINDOWS:
        DATA_DIR.chmod(0o700)


def missing():
    return [n for n in SOURCES if not os.access(path(n), os.X_OK)]


def env():
    """Environment for child processes: our bin dir first so yt-dlp finds deno/ffmpeg itself."""
    e = dict(os.environ)
    e["PATH"] = str(BIN_DIR) + os.pathsep + e.get("PATH", "")
    e["PYTHONUNBUFFERED"] = "1"
    # Our static ffmpeg has no certificate store of its own, so it can't open https:// links (yt-dlp
    # hands it some, e.g. for downloading part of a video) without being pointed at the Mac's.
    if "SSL_CERT_FILE" not in e and os.path.exists("/etc/ssl/cert.pem"):
        e["SSL_CERT_FILE"] = "/etc/ssl/cert.pem"
    return e


def version(name):
    p = path(name)
    if not p.exists():
        return None
    try:
        out = subprocess.run([str(p)] + VERSION_ARGS[name], capture_output=True, text=True, timeout=30).stdout
        first = out.strip().splitlines()[0] if out.strip() else ""
        if name.startswith("ff"):  # "ffmpeg version 9.0.2 Copyright ..." -> "9.0.2"
            parts = first.split()
            return (parts[2] if len(parts) > 2 else first).split("-http")[0]
        if name == "deno":  # "deno 2.9.8 (stable, ...)" -> "2.9.8"
            return first.split()[1] if len(first.split()) > 1 else first
        return first
    except Exception:
        return None


def status():
    return {n: version(n) for n in SOURCES}


# HTTPS only, including every redirect.
_CURL_EXE = (os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "curl.exe") if WINDOWS
             else "/usr/bin/curl")
_CURL = [_CURL_EXE, "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--tlsv1.2", "--retry", "3"]


def _curl(url, dest):
    subprocess.run(_CURL + ["-o", str(dest), url], check=True)


def _resolve(url):
    # a 1-byte GET follows redirects more reliably than HEAD on some mirrors
    out = subprocess.run(_CURL + ["-r", "0-0", "-o", os.devnull, "-w", "%{url_effective}", url],
                         capture_output=True, text=True, check=True)
    return out.stdout.strip()


def _ytdlp_release():
    """Base URL of the latest yt-dlp release, by its tag."""
    effective = _resolve(YTDLP_LATEST)
    tag = effective.rstrip("/").rsplit("/tag/", 1)[-1]
    if "/tag/" not in effective or not re.fullmatch(r"[0-9A-Za-z._-]+", tag):
        raise verify.VerificationError("couldn't find the latest yt-dlp release")
    return YTDLP_RELEASE % tag


def _fetch_ytdlp(dl, tmp, base=None):
    """Download yt-dlp and prove it against the checksums yt-dlp signed."""
    base = base or _ytdlp_release()
    sums, sig = Path(tmp) / "sums", Path(tmp) / "sums.sig"
    _curl(base + YTDLP_SUMS, sums)
    _curl(base + YTDLP_SUMS + ".sig", sig)
    verify.verify_pgp(sums.read_bytes(), sig.read_bytes())  # before downloading anything large
    _curl(base + YTDLP_ARCHIVE, dl)
    verify.verify_ytdlp(dl, YTDLP_ARCHIVE, sums.read_bytes(), sig.read_bytes())


def _ffmpeg_release(tmp):
    """Windows: the newest release-branch FFmpeg build and the checksums published with it."""
    info = Path(tmp) / "release.json"
    _curl(FFMPEG_RELEASES, info)
    assets = {a.get("name", ""): a.get("browser_download_url", "") for a in json.loads(info.read_text("utf-8")).get("assets", [])}
    builds = sorted((tuple(int(x) for x in m.groups()), n) for n in assets for m in [FFMPEG_ASSET.fullmatch(n)] if m)
    if not builds or not assets.get("checksums.sha256"):
        raise verify.VerificationError("couldn't find the latest FFmpeg build for Windows")
    name = builds[-1][1]
    return name, assets[name], assets["checksums.sha256"]


def _swap_in(new, dest):
    """Put new at dest. A running .exe can't be replaced on Windows, but it can be renamed, so an old
    copy still in use is moved aside (and deleted at the next launch)."""
    if WINDOWS and dest.exists():
        os.replace(dest, dest.with_name("%s.old-%d" % (dest.name, time.time() * 1000)))
    os.replace(new, dest)


def _install_windows(name, log, base=None):
    """Windows: the same tools, proved against the checksums their publishers release them with
    (yt-dlp's are signed with its PGP key, as on a Mac). Returns the tools installed."""
    log("Downloading %s ..." % name)
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="noonoo-") as tmp:
        dl = Path(tmp) / "download"
        if name == "yt-dlp":
            _fetch_ytdlp(dl, tmp, base)
            stamp = int(time.time() * 1000)
            while (BIN_DIR / ("yt-dlp-dist-%d" % stamp)).exists():
                stamp += 1
            dist = BIN_DIR / ("yt-dlp-dist-%d" % stamp)
            staged = Path(tmp) / "dist"
            with zipfile.ZipFile(dl) as z:
                z.extractall(staged)
            exes = sorted(staged.rglob("yt-dlp*.exe"), key=lambda p: len(p.parts))
            if not exes:
                raise verify.VerificationError("there's no yt-dlp.exe in %s" % YTDLP_ARCHIVE)
            rel = exes[0].relative_to(staged)
            shutil.move(str(staged), str(dist))
            pointer = BIN_DIR / (YTDLP_POINTER + ".new")
            pointer.write_text(str(Path(dist.name) / rel), encoding="utf-8")
            os.replace(pointer, BIN_DIR / YTDLP_POINTER)   # never a moment with no yt-dlp
            installed = ["yt-dlp"]
        else:
            if name == "deno":
                url, sums_url = SOURCES["deno"][0], SOURCES["deno"][0] + ".sha256sum"
                filename = url.rsplit("/", 1)[-1]
                members = {"deno": "deno.exe"}
            else:   # ffmpeg and ffprobe come in the same zip
                filename, url, sums_url = _ffmpeg_release(tmp)
                members = {"ffmpeg": "ffmpeg.exe", "ffprobe": "ffprobe.exe"}
            sums = Path(tmp) / "sums"
            _curl(sums_url, sums)
            _curl(url, dl)
            verify.verify_sha256(dl, filename, sums.read_bytes())
            installed = []
            with zipfile.ZipFile(dl) as z:
                for tool, exe in members.items():
                    entry = next(i for i in z.namelist() if i.rstrip("/").split("/")[-1].lower() == exe)
                    new = BIN_DIR / (exe + ".new")
                    with z.open(entry) as src, open(new, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    _swap_in(new, path(tool))
                    installed.append(tool)
    for n in installed:
        log("Installed %s %s" % (n, version(n) or ""))
    return installed


def _install(name, log, base=None):
    if WINDOWS:
        return _install_windows(name, log, base)
    url, member = SOURCES[name]
    if name == "ffprobe":
        url = _resolve(SOURCES["ffmpeg"][0]).rsplit("/", 1)[0] + "/ffprobe.zip"
    log("Downloading %s ..." % name)
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="noonoo-") as tmp:
        dl = Path(tmp) / "download"
        if name == "yt-dlp":
            _fetch_ytdlp(dl, tmp, base)
        else:
            _curl(url, dl)
        if member and member.endswith("/"):  # whole-directory build behind a small wrapper script
            # A new folder each time, so downloads already running keep their copy; old ones go at next launch.
            dist = BIN_DIR / ("%s-dist-%d" % (name, time.time() * 1000))
            staged = Path(tmp) / "dist"
            subprocess.run(["unzip", "-q", str(dl), "-d", str(staged)], check=True)  # keeps exec bits
            shutil.move(str(staged), str(dist))
            wrapper = Path(tmp) / name
            wrapper.write_text('#!/bin/sh\nexec "$(dirname "$0")/%s/%s" "$@"\n' % (dist.name, member.rstrip("/")))
            dl = wrapper
        elif member:
            with zipfile.ZipFile(dl) as z:
                entry = next(i for i in z.namelist() if i.rstrip("/").split("/")[-1] == member)
                with z.open(entry) as src, open(Path(tmp) / member, "wb") as dst:
                    shutil.copyfileobj(src, dst)
            dl = Path(tmp) / member
            verify.verify_team(dl, name)
        dl.chmod(0o755)
        shutil.move(str(dl), str(path(name).with_name(name + ".new")))
        os.replace(path(name).with_name(name + ".new"), path(name))   # never a moment with no tool
    # first launch of a new binary is slow while macOS scans it; do it now rather than on the first search
    log("Installed %s %s" % (name, version(name) or ""))
    return [name]


def ensure(log=print, names=None):
    """Install any missing tools. Returns the list of names that failed."""
    failed, done = [], set()
    for n in names or missing():
        if n in done:   # came with another one (Windows: ffprobe is in ffmpeg's zip)
            continue
        try:
            done.update(_install(n, log) or [n])
        except Exception as e:  # keep going; the UI reports what is missing
            log("Failed to install %s: %s" % (n, e))
            failed.append(n)
    return failed


def prune_old_builds():
    """Remove yt-dlp folders the wrapper no longer points at, and (Windows) tools replaced while they
    were running. Only safe before anything runs them."""
    if WINDOWS:
        for old in BIN_DIR.glob("*.old-*"):
            try:
                old.unlink()
            except OSError:
                pass
        try:
            current = Path((BIN_DIR / YTDLP_POINTER).read_text(encoding="utf-8").strip()).parts[0]
        except (OSError, IndexError):
            return
    else:
        try:
            current = re.search(r'/([^/"]+)/[^/"]+" "\$@"', path("yt-dlp").read_text()).group(1)
        except (OSError, AttributeError):
            return
    for d in BIN_DIR.glob("yt-dlp-dist*"):
        if d.is_dir() and d.name != current:
            shutil.rmtree(d, ignore_errors=True)


def update_ytdlp(log=print):
    """Install the newest yt-dlp release if this isn't it. Returns the version installed, or None."""
    base = _ytdlp_release()
    latest = base.rstrip("/").rsplit("/", 1)[-1]
    if version("yt-dlp") == latest:
        return None
    _install("yt-dlp", log, base)
    return latest


def update(log=print):
    """Reinstall every tool from its latest release (extractors change constantly)."""
    before = status()
    failed = ensure(log, list(SOURCES))
    after = status()
    for n in SOURCES:
        if n in failed:
            continue
        log("%s: %s" % (n, "up to date (%s)" % after[n] if before[n] == after[n] else "%s -> %s" % (before[n], after[n])))
    return failed


if __name__ == "__main__":
    bad = ensure()
    print(status())
    raise SystemExit(1 if bad else 0)
