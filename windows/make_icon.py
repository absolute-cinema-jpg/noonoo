"""Makes windows/NooNoo.ico from the PNGs build_app.sh renders (build/NooNoo.iconset), with the
standard library only. Small sizes are stored as bitmaps (what every part of Windows reads), large ones
as PNG. Run on a Mac after ./build_app.sh:  python3 windows/make_icon.py"""
import struct
import sys
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ICONSET = ROOT / "build" / "NooNoo.iconset"
OUT = ROOT / "windows" / "NooNoo.ico"
SIZES = [(16, "icon_16x16.png", False), (32, "icon_32x32.png", False), (48, None, False),
         (64, "icon_32x32@2x.png", False), (128, "icon_128x128.png", True), (256, "icon_256x256.png", True)]


def read_png(path):
    """8-bit RGBA, not interlaced (what sips writes) -> (width, height, rows of RGBA bytes)."""
    data = path.read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise SystemExit("%s isn't a PNG" % path)
    pos, idat, w, h = 8, b"", None, None
    while pos < len(data):
        n, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        if kind == b"IHDR":
            w, h, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", body)
            if (depth, ctype, interlace) != (8, 6, 0):
                raise SystemExit("%s: only 8-bit RGBA PNGs are supported" % path)
        elif kind == b"IDAT":
            idat += body
        pos += 12 + n
    raw, stride, rows, prev = zlib.decompress(idat), w * 4, [], bytearray(w * 4)
    for y in range(h):
        f, line = raw[y * (stride + 1)], bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - 4] if i >= 4 else 0
            b = prev[i]
            c = prev[i - 4] if i >= 4 else 0
            if f == 1:
                line[i] = (line[i] + a) & 255
            elif f == 2:
                line[i] = (line[i] + b) & 255
            elif f == 3:
                line[i] = (line[i] + (a + b) // 2) & 255
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append(bytes(line))
        prev = line
    return w, h, rows


def scale(src, size):
    """Box filter down to size x size (for the 48px icon Windows likes, which macOS doesn't make)."""
    w, h, rows = src
    out = []
    for y in range(size):
        y0, y1 = y * h // size, (y + 1) * h // size
        line = bytearray()
        for x in range(size):
            x0, x1 = x * w // size, (x + 1) * w // size
            acc, n = [0, 0, 0, 0], 0
            for yy in range(y0, y1):
                r = rows[yy]
                for xx in range(x0, x1):
                    a = r[xx * 4 + 3]
                    acc[0] += r[xx * 4] * a
                    acc[1] += r[xx * 4 + 1] * a
                    acc[2] += r[xx * 4 + 2] * a
                    acc[3] += a
                    n += 1
            alpha = acc[3]
            line += bytes([acc[0] // alpha if alpha else 0, acc[1] // alpha if alpha else 0,
                           acc[2] // alpha if alpha else 0, alpha // n])
        out.append(bytes(line))
    return size, size, out


def dib(img):
    """An icon bitmap: 32-bit BGRA bottom-up, doubled height, then an all-clear AND mask."""
    w, h, rows = img
    header = struct.pack("<IiiHHIIiiII", 40, w, h * 2, 1, 32, 0, 0, 0, 0, 0, 0)
    pixels = b"".join(bytes(b for i in range(0, len(r), 4) for b in (r[i + 2], r[i + 1], r[i], r[i + 3]))
                      for r in reversed(rows))
    mask = b"\x00" * (((w + 31) // 32) * 4 * h)
    return header + pixels + mask


def main():
    if not ICONSET.is_dir():
        raise SystemExit("Run ./build_app.sh first: it renders %s" % ICONSET)
    big = read_png(ICONSET / "icon_256x256.png")
    images = []
    for size, name, as_png in SIZES:
        if as_png:
            images.append((size, (ICONSET / name).read_bytes()))
        else:
            images.append((size, dib(read_png(ICONSET / name) if name else scale(big, size))))
    head = struct.pack("<HHH", 0, 1, len(images))
    offset, entries = 6 + 16 * len(images), b""
    for size, blob in images:
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(blob), offset)
        offset += len(blob)
    OUT.write_bytes(head + entries + b"".join(blob for _, blob in images))
    print("Wrote %s (%s)" % (OUT, ", ".join("%dpx" % s for s, _ in images)))


if __name__ == "__main__":
    sys.exit(main())
