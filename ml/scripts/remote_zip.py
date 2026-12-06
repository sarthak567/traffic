"""Seekable read-only file over HTTP Range requests, so zipfile can read
individual members of a huge remote zip without downloading all of it."""
import io
import time
import urllib.request


def resolve(url: str) -> str:
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "traffic-ai/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.geturl()


class HTTPRangeFile(io.RawIOBase):
    def __init__(self, url: str, size: int | None = None, block: int = 1 << 20):
        self.url = url
        self.pos = 0
        self.block = block
        self._cache: dict[int, bytes] = {}
        if size is None:
            req = urllib.request.Request(url, headers={"Range": "bytes=0-0", "User-Agent": "traffic-ai/1.0"})
            with urllib.request.urlopen(req, timeout=60) as r:
                size = int(r.headers["Content-Range"].split("/")[-1])
        self.size = size

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, off, whence=0):
        if whence == 0:
            self.pos = off
        elif whence == 1:
            self.pos += off
        else:
            self.pos = self.size + off
        return self.pos

    def fetch(self, start: int, end: int) -> bytes:
        """Inclusive byte range, with retries."""
        for attempt in range(6):
            try:
                req = urllib.request.Request(
                    self.url, headers={"Range": f"bytes={start}-{end}", "User-Agent": "traffic-ai/1.0"})
                with urllib.request.urlopen(req, timeout=120) as r:
                    return r.read()
            except Exception:
                if attempt == 5:
                    raise
                time.sleep(2 + attempt * 3)
        return b""

    def read(self, n=-1):
        if n is None or n < 0:
            n = self.size - self.pos
        n = min(n, self.size - self.pos)
        if n <= 0:
            return b""
        out = bytearray()
        while n > 0:
            b = self.pos // self.block
            if b not in self._cache:
                if len(self._cache) > 64:
                    self._cache.clear()
                s = b * self.block
                self._cache[b] = self.fetch(s, min(s + self.block, self.size) - 1)
            data = self._cache[b]
            off = self.pos - b * self.block
            chunk = data[off:off + n]
            out += chunk
            self.pos += len(chunk)
            n -= len(chunk)
        return bytes(out)

    def readinto(self, b):
        d = self.read(len(b))
        b[:len(d)] = d
        return len(d)
