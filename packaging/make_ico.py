"""public/icons/streamsnap.ico from the PNG sizes there (PNG-compressed entries: Windows Vista and later).

Run again after changing the PNGs: python packaging/make_ico.py"""
from pathlib import Path
import struct

root = Path(__file__).resolve().parents[1]


def build(sizes=(16, 32, 48, 64, 128, 256)):
    images = [(n, (root / 'public/icons' / f'{n}.png').read_bytes()) for n in sizes]
    head = struct.pack('<HHH', 0, 1, len(images))
    offset = 6 + 16 * len(images)
    entries, data = b'', b''
    for n, png in images:
        # width/height 0 means 256; no palette; 1 plane; 32 bits; size; where the image starts
        entries += struct.pack('<BBBBHHII', n % 256, n % 256, 0, 0, 1, 32, len(png), offset + len(data))
        data += png
    return head + entries + data


if __name__ == '__main__':
    out = root / 'public/icons/streamsnap.ico'
    out.write_bytes(build())
    print(out)
