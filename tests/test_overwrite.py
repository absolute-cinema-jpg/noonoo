"""Edit tab exports save over the original unless given another name or folder."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import _isolate  # noqa: F401  (before noonoo)

from noonoo import engine


def _write(path, data):
    with open(path, "w") as f:
        f.write(data)


def _read(path):
    with open(path) as f:
        return f.read()


class Overwrite(unittest.TestCase):
    def setUp(self):
        self.dir = os.path.realpath(tempfile.mkdtemp())
        self.work = tempfile.mkdtemp()
        self.orig = os.path.join(self.dir, "clip.mp4")
        _write(self.orig, "old")
        self.new = os.path.join(self.work, "out.mp4")
        _write(self.new, "new")

    def test_same_name_replaced(self):
        final = engine._overwrite(self.new, self.orig, "clip.mp4")
        self.assertEqual(final, self.orig)
        self.assertEqual(_read(self.orig), "new")
        self.assertEqual(sorted(os.listdir(self.dir)), ["clip.mp4"])

    def test_other_format_keeps_original(self):
        final = engine._overwrite(self.new, self.orig, "clip.mov")
        self.assertEqual(final, os.path.join(self.dir, "clip.mov"))
        self.assertEqual(_read(self.orig), "old")
        self.assertEqual(sorted(os.listdir(self.dir)), ["clip.mov", "clip.mp4"])

    def test_other_format_name_taken(self):
        other = os.path.join(self.dir, "clip.mov")
        _write(other, "someone else's")
        final = engine._overwrite(self.new, self.orig, "clip.mov")
        self.assertEqual(final, os.path.join(self.dir, "clip (2).mov"))
        self.assertEqual(_read(other), "someone else's")
        self.assertEqual(_read(self.orig), "old")

    def test_extension_case_ignored(self):
        upper = os.path.join(self.dir, "take.MP4")
        _write(upper, "old")
        self.assertEqual(engine._overwrite(self.new, upper, "take.mp4"), upper)
        self.assertEqual(_read(upper), "new")


class Decision(unittest.TestCase):
    """add_export: replace only for the original's own folder and name."""

    def setUp(self):
        self.dir = os.path.realpath(tempfile.mkdtemp())
        self.src = os.path.join(self.dir, "clip.mp4")
        _write(self.src, "x")
        self.eng = engine.Engine.__new__(engine.Engine)
        import threading
        self.eng.lock = threading.RLock()
        self.eng.jobs, self.eng.order = {}, []
        self.eng._changed = lambda: None
        self.eng._pump = lambda: None

    def job(self, folder, name="", **spec):
        spec = dict({"kind": "video", "vformat": "h264", "filename": name}, **spec)
        jid = self.eng.add_export(self.src, "abcdef1234", 10, None, None, spec, folder)
        return self.eng.jobs[jid]

    def test_default_replaces(self):
        j = self.job(self.dir)
        self.assertEqual(j.replace, self.src)
        self.assertEqual(j.filename, "clip")

    def test_same_name_typed_replaces(self):
        self.assertEqual(self.job(self.dir, "clip.mp4").replace, self.src)

    def test_new_name_keeps_original(self):
        j = self.job(self.dir, "clip v2")
        self.assertEqual(j.replace, "")
        self.assertEqual(j.filename, "clip v2")

    def test_other_format_keeps_original(self):
        j = self.job(self.dir, vformat="prores_hq")
        self.assertEqual(j.replace, "")
        self.assertEqual(j.filename, "clip")

    def test_original_sound_format_decided_when_saved(self):
        self.assertEqual(self.job(self.dir, kind="audio", aformat="best").replace, self.src)

    def test_other_folder_keeps_original(self):
        j = self.job(tempfile.mkdtemp())
        self.assertEqual(j.replace, "")
        self.assertEqual(j.filename, "clip")


if __name__ == "__main__":
    unittest.main()
