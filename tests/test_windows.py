"""Windows tool installs: each tool is checked against its publisher's checksum before it's used, a
failed check keeps the working copy, and a tool that's running is moved aside rather than overwritten.
These run on any computer: the downloads are faked and Windows is switched on in tools.py."""
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import _isolate  # noqa: F401  (before noonoo)

from noonoo import tools, verify


def zip_bytes(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


class Sha256(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.file = Path(self.tmp.name) / "a.zip"
        self.file.write_bytes(b"hello")
        self.hash = hashlib.sha256(b"hello").hexdigest()

    def tearDown(self):
        self.tmp.cleanup()

    def test_sha256sum_listing(self):
        verify.verify_sha256(self.file, "a.zip", ("%s *a.zip\n%s  b.zip\n" % (self.hash, "0" * 64)).encode())

    def test_powershell_listing(self):   # deno's .sha256sum files
        listing = "\r\nAlgorithm : SHA256\r\nHash      : %s\r\nPath      : C:\\a\\a.zip\r\n" % self.hash.upper()
        verify.verify_sha256(self.file, "a.zip", listing.encode())

    def test_mismatch_refused(self):
        with self.assertRaises(verify.VerificationError):
            verify.verify_sha256(self.file, "a.zip", ("%s  a.zip\n" % ("0" * 64)).encode())

    def test_unlisted_refused(self):
        with self.assertRaises(verify.VerificationError):
            verify.verify_sha256(self.file, "a.zip", ("%s  other.zip\n" % self.hash).encode())


class WindowsInstall(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bin = Path(self.tmp.name) / "bin"
        self.served = {}     # url -> bytes the fake curl "downloads"
        patches = [mock.patch.object(tools, "WINDOWS", True), mock.patch.object(tools, "BIN_DIR", self.bin),
                   mock.patch.object(tools, "_curl", self.fake_curl), mock.patch.object(tools, "version", lambda n: None)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def fake_curl(self, url, dest):
        if url not in self.served:
            raise OSError("no such download: " + url)
        Path(dest).write_bytes(self.served[url])

    def serve_deno(self, exe=b"deno", listed=None):
        url = "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip"
        data = zip_bytes({"deno.exe": exe})
        self.served[url] = data
        self.served[url + ".sha256sum"] = ("Algorithm : SHA256\r\nHash      : %s\r\n"
                                           % (listed or hashlib.sha256(data).hexdigest().upper())).encode()
        return url

    def windows_sources(self):
        return mock.patch.object(tools, "SOURCES", {
            "yt-dlp": (None, "yt-dlp_win/"),
            "deno": ("https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip", "deno.exe"),
            "ffmpeg": (None, "ffmpeg.exe"), "ffprobe": (None, "ffprobe.exe")})

    def test_paths(self):
        self.assertEqual(tools.path("ffmpeg"), self.bin / "ffmpeg.exe")
        self.assertEqual(tools.path("yt-dlp"), self.bin / "yt-dlp.exe")    # nothing installed yet
        self.bin.mkdir()
        (self.bin / tools.YTDLP_POINTER).write_text(os.path.join("yt-dlp-dist-1", "yt-dlp.exe"))
        self.assertEqual(tools.path("yt-dlp"), self.bin / "yt-dlp-dist-1" / "yt-dlp.exe")
        (self.bin / tools.YTDLP_POINTER).write_text(os.path.join("..", "evil.exe"))
        self.assertEqual(tools.path("yt-dlp"), self.bin / "yt-dlp.exe")

    def test_deno_checked_then_installed(self):
        with self.windows_sources():
            self.serve_deno(b"new deno")
            self.assertEqual(tools.ensure(lambda m: None, ["deno"]), [])
        self.assertEqual((self.bin / "deno.exe").read_bytes(), b"new deno")

    def test_bad_checksum_keeps_the_working_copy(self):
        self.bin.mkdir()
        (self.bin / "deno.exe").write_bytes(b"the working copy")
        with self.windows_sources():
            self.serve_deno(b"evil", listed="0" * 64)
            self.assertEqual(tools.ensure(lambda m: None, ["deno"]), ["deno"])
        self.assertEqual((self.bin / "deno.exe").read_bytes(), b"the working copy")

    def test_running_copy_moved_aside_then_pruned(self):
        self.bin.mkdir()
        (self.bin / "deno.exe").write_bytes(b"old")
        with self.windows_sources():
            self.serve_deno(b"new")
            self.assertEqual(tools.ensure(lambda m: None, ["deno"]), [])
        self.assertEqual((self.bin / "deno.exe").read_bytes(), b"new")
        self.assertEqual(len(list(self.bin.glob("deno.exe.old-*"))), 1)
        tools.prune_old_builds()
        self.assertEqual(list(self.bin.glob("deno.exe.old-*")), [])

    def test_ffmpeg_and_ffprobe_from_one_download(self):
        data = zip_bytes({"ffmpeg-n9.1-latest-win64-gpl-9.1/bin/ffmpeg.exe": b"ffmpeg",
                          "ffmpeg-n9.1-latest-win64-gpl-9.1/bin/ffprobe.exe": b"ffprobe"})
        base = "https://example.invalid/"
        assets = ["ffmpeg-master-latest-win64-gpl.zip", "ffmpeg-n8.1-latest-win64-gpl-8.1.zip",
                  "ffmpeg-n9.1-latest-win64-gpl-9.1.zip", "ffmpeg-n9.1-latest-win64-lgpl-9.1.zip", "checksums.sha256"]
        self.served[tools.FFMPEG_RELEASES] = json.dumps(
            {"assets": [{"name": n, "browser_download_url": base + n} for n in assets]}).encode()
        self.served[base + "ffmpeg-n9.1-latest-win64-gpl-9.1.zip"] = data
        self.served[base + "checksums.sha256"] = ("%s  ffmpeg-n9.1-latest-win64-gpl-9.1.zip\n%s  ffmpeg-n8.1-latest-win64-gpl-8.1.zip\n"
                                                  % (hashlib.sha256(data).hexdigest(), "1" * 64)).encode()
        calls = []
        real = tools._install_windows
        with self.windows_sources(), mock.patch.object(tools, "_install_windows",
                                                       lambda n, log, base=None: calls.append(n) or real(n, log, base)):
            self.assertEqual(tools.ensure(lambda m: None, ["ffmpeg", "ffprobe"]), [])
        self.assertEqual(calls, ["ffmpeg"])        # ffprobe came with it
        self.assertEqual((self.bin / "ffmpeg.exe").read_bytes(), b"ffmpeg")
        self.assertEqual((self.bin / "ffprobe.exe").read_bytes(), b"ffprobe")

    def test_ytdlp_unpacked_and_pointed_at(self):
        archive = zip_bytes({"yt-dlp.exe": b"exe", "_internal/base_library.zip": b"lib"})

        def fake_fetch(dl, tmp, base=None):   # the PGP-signed checksum check is tested in test_security
            Path(dl).write_bytes(archive)
        with self.windows_sources(), mock.patch.object(tools, "_fetch_ytdlp", fake_fetch):
            self.assertEqual(tools.ensure(lambda m: None, ["yt-dlp"]), [])
            first = tools.path("yt-dlp")
            self.assertEqual(first.read_bytes(), b"exe")
            self.assertTrue((first.parent / "_internal" / "base_library.zip").is_file())
            self.assertEqual(tools.ensure(lambda m: None, ["yt-dlp"]), [])   # an update: a new folder
            second = tools.path("yt-dlp")
        self.assertNotEqual(first.parent, second.parent)
        tools.prune_old_builds()                    # at the next launch, the old folder goes
        self.assertFalse(first.parent.exists())
        self.assertTrue(second.is_file())


class QuietChildren(unittest.TestCase):
    """Tools start with no console window and an empty stdin, never the engine's own: NooNoo.exe's pipe,
    which a thread is always reading, froze yt-dlp as it started."""

    def setUp(self):
        self.seen = []
        seen = self.seen

        class FakePopen:
            pids = iter(range(100, 200))

            def __init__(self, *args, **kwargs):
                seen.append(kwargs)
                self.pid, self.returncode = next(FakePopen.pids), None

            def poll(self):
                return self.returncode
        self.FakePopen = FakePopen
        for p in [mock.patch.object(tools, "WINDOWS", True), mock.patch.object(tools.subprocess, "Popen", FakePopen),
                  mock.patch.object(tools.subprocess, "CREATE_NO_WINDOW", 0x08000000, create=True),
                  mock.patch.object(tools, "_children", tools.weakref.WeakSet()),
                  mock.patch.object(tools, "_closing", tools.threading.Event())]:
            p.start()
            self.addCleanup(p.stop)
        tools.quiet_children()

    def test_defaults(self):
        tools.subprocess.Popen(["yt-dlp.exe", "--version"], stdout=tools.subprocess.PIPE)
        self.assertEqual(self.seen[-1]["stdin"], tools.subprocess.DEVNULL)
        self.assertEqual(self.seen[-1]["creationflags"], 0x08000000)

    def test_a_chosen_stdin_is_kept(self):
        tools.subprocess.Popen(["ffmpeg.exe"], stdin=tools.subprocess.PIPE)   # e.g. subprocess.run(input=...)
        self.assertEqual(self.seen[-1]["stdin"], tools.subprocess.PIPE)

    def test_closing_stops_what_is_still_running(self):
        """A tool update's download outlived the app: closing now ends it, and whatever it started."""
        done = tools.subprocess.Popen(["yt-dlp.exe", "--version"])
        done.returncode = 0
        running = tools.subprocess.Popen(["curl.exe", "-o", "ffmpeg.zip"])
        killed = []
        with mock.patch.object(tools.subprocess, "run", lambda cmd, **kw: killed.append(cmd)):
            tools.stop_children()
        self.assertEqual(killed, [["taskkill", "/T", "/F", "/PID", str(running.pid)]])
        with self.assertRaises(OSError):   # and nothing new starts while the engine exits
            tools.subprocess.Popen(["curl.exe", "-o", "deno.zip"])


if __name__ == "__main__":
    unittest.main()
