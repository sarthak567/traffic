"""Object storage: local folder served at /media, or Supabase Storage over its REST API.

Both backends share one interface. Keys are POSIX-style relative paths such as
`annotated/sess_0123456789.mp4`; every save returns the public URL of the object.
"""
from __future__ import annotations

import logging
import shutil
from collections.abc import Iterable
from functools import lru_cache
from pathlib import Path, PurePosixPath
from typing import Protocol

import httpx

from ..config import get_settings

log = logging.getLogger(__name__)

LOCAL_URL_PREFIX = "/media/"


def _clean_key(key: str) -> str:
    path = PurePosixPath(key.replace("\\", "/"))
    if path.is_absolute() or ".." in path.parts or not path.parts:
        raise ValueError(f"Invalid storage key: {key!r}")
    return path.as_posix()


class Storage(Protocol):
    kind: str

    def url_for(self, key: str) -> str: ...
    def staging_path(self, key: str) -> Path: ...
    def save_bytes(self, key: str, data: bytes, content_type: str) -> str: ...
    def save_file(self, key: str, src: Path, content_type: str) -> str: ...
    def delete(self, keys: Iterable[str]) -> None: ...
    def key_from_url(self, url: str | None) -> str | None: ...


class LocalStorage:
    kind = "local"

    def __init__(self, root: Path) -> None:
        self.root = root

    def path_for(self, key: str) -> Path:
        return self.root / _clean_key(key)

    def url_for(self, key: str) -> str:
        return LOCAL_URL_PREFIX + _clean_key(key)

    def staging_path(self, key: str) -> Path:
        """Uploads are written straight to their final location."""
        path = self.path_for(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def save_bytes(self, key: str, data: bytes, content_type: str) -> str:
        path = self.staging_path(key)
        path.write_bytes(data)
        return self.url_for(key)

    def save_file(self, key: str, src: Path, content_type: str) -> str:
        dst = self.staging_path(key)
        if src.resolve() != dst.resolve():
            shutil.move(str(src), dst)
        return self.url_for(key)

    def delete(self, keys: Iterable[str]) -> None:
        root = self.root.resolve()
        for key in keys:
            path = self.path_for(key)
            try:
                if path.is_dir():
                    shutil.rmtree(path)
                else:
                    path.unlink(missing_ok=True)
                # Remove now-empty parent folders below the storage root (e.g. videos/<session_id>/).
                parent = path.parent
                while parent.resolve() != root and parent.exists() and not any(parent.iterdir()):
                    parent.rmdir()
                    parent = parent.parent
            except OSError as exc:  # e.g. a video still open on Windows; keep deleting the others
                log.warning("Could not delete %s: %s", path, exc)

    def key_from_url(self, url: str | None) -> str | None:
        if url and url.startswith(LOCAL_URL_PREFIX):
            return url[len(LOCAL_URL_PREFIX):]
        return None


class SupabaseStorage:
    kind = "supabase"

    def __init__(self, base_url: str, service_key: str, bucket: str, work_dir: Path) -> None:
        if not base_url or not service_key:
            raise ValueError("STORAGE_BACKEND=supabase requires SUPABASE_URL and SUPABASE_SERVICE_KEY")
        self.base_url = base_url.rstrip("/")
        self.bucket = bucket
        self.work_dir = work_dir
        self._auth = {"Authorization": f"Bearer {service_key}", "apikey": service_key}

    def url_for(self, key: str) -> str:
        return f"{self.base_url}/storage/v1/object/public/{self.bucket}/{_clean_key(key)}"

    def staging_path(self, key: str) -> Path:
        """Uploads are staged locally (the worker needs a file to read) and pushed by save_file."""
        path = self.work_dir / "staging" / _clean_key(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def _upload(self, key: str, content: bytes | object, content_type: str) -> str:
        response = httpx.post(
            f"{self.base_url}/storage/v1/object/{self.bucket}/{_clean_key(key)}",
            content=content,  # type: ignore[arg-type]
            headers={**self._auth, "x-upsert": "true", "Content-Type": content_type},
            timeout=httpx.Timeout(600.0, connect=20.0),
        )
        if response.status_code >= 400:
            raise RuntimeError(f"Supabase upload of {key} failed ({response.status_code}): {response.text[:300]}")
        return self.url_for(key)

    def save_bytes(self, key: str, data: bytes, content_type: str) -> str:
        return self._upload(key, data, content_type)

    def save_file(self, key: str, src: Path, content_type: str) -> str:
        with src.open("rb") as fh:  # httpx streams file objects in chunks
            return self._upload(key, fh, content_type)

    def delete(self, keys: Iterable[str]) -> None:
        prefixes = [_clean_key(k) for k in keys]
        if not prefixes:
            return
        response = httpx.request(
            "DELETE",
            f"{self.base_url}/storage/v1/object/{self.bucket}",
            json={"prefixes": prefixes},
            headers=self._auth,
            timeout=60.0,
        )
        if response.status_code >= 400:
            raise RuntimeError(f"Supabase delete failed ({response.status_code}): {response.text[:300]}")

    def key_from_url(self, url: str | None) -> str | None:
        prefix = f"{self.base_url}/storage/v1/object/public/{self.bucket}/"
        if url and url.startswith(prefix):
            return url[len(prefix):]
        return None


@lru_cache
def get_storage() -> Storage:
    settings = get_settings()
    if settings.storage_backend == "supabase":
        return SupabaseStorage(
            settings.supabase_url, settings.supabase_service_key, settings.supabase_bucket, settings.work_dir
        )
    return LocalStorage(settings.storage_dir)
