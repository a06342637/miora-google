"""Generate the extension's code-native vector mark as four PNG sizes."""
from math import hypot
from pathlib import Path
import struct
import zlib

OUT = Path(__file__).resolve().parents[1] / 'extension' / 'icons'
STROKE = [(7.0, 21.5), (7.0, 10.5), (9.0, 8.8), (15.0, 15.0), (21.0, 8.8), (23.0, 10.5), (23.0, 21.5)]


def distance(x, y, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    t = max(0, min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy)))
    return hypot(x - a[0] - t * dx, y - a[1] - t * dy)


def sample(x, y):
    if hypot(max(abs(x - 16) - 8.0, 0), max(abs(y - 16) - 8.0, 0)) > 7.0:
        return 0, 0, 0, 0
    if any(distance(x, y, a, b) <= 1.35 for a, b in zip(STROKE, STROKE[1:])):
        return 255, 255, 255, 255
    if hypot(x - 26.3, y - 23.3) <= 1.3:
        return 199, 174, 255, 255
    light = max(0, min(1, (x + 32 - y) / 64))
    return round(74 + 39 * light), round(32 + 22 * light), round(169 + 53 * light), 255


def chunk(name, data):
    return struct.pack('!I', len(data)) + name + data + struct.pack('!I', zlib.crc32(name + data))


def write(size):
    rows = bytearray()
    for y in range(size):
        rows.append(0)
        for x in range(size):
            pixels = [sample(32 * (x + (i + .5) / 3) / size, 32 * (y + (j + .5) / 3) / size)
                      for i in range(3) for j in range(3)]
            visible = [p for p in pixels if p[3]]
            if not visible:
                rows.extend((0, 0, 0, 0))
            else:
                rows.extend(round(sum(p[c] for p in visible) / len(visible)) for c in range(3))
                rows.append(round(255 * len(visible) / 9))
    data = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!IIBBBBB', size, size, 8, 6, 0, 0, 0))
    data += chunk(b'IDAT', zlib.compress(rows, 9)) + chunk(b'IEND', b'')
    (OUT / f'icon-{size}.png').write_bytes(data)


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    for dimension in (16, 32, 48, 128):
        write(dimension)
