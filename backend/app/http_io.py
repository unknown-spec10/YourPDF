"""One place that turns task output into an HTTP file response.

Every router used to carry its own copy of this, and the copies drifted: the PDF and Office
routers streamed while the image router returned a length-delimited ``Response``, which is
capped at 32 MiB by the host and silently failed large downloads. One implementation, one
media-type table, no drift.

Keep the response streamed: a rasterised ZIP or converted deck is routinely larger than the
upload that produced it, and only a chunked body escapes that cap.
"""

from __future__ import annotations

import os
import re
from collections.abc import AsyncIterator
from urllib.parse import quote

import anyio
from fastapi.responses import Response, StreamingResponse
from starlette.background import BackgroundTask

from app.tasks.common import FileArtifact, cleanup_paths

STREAM_CHUNK_SIZE = 256 * 1024

# Union of every extension a task can produce. Keep it exhaustive: `test_architecture.py`
# asserts each router's outputs are covered here rather than falling back to octet-stream.
MEDIA_TYPES: dict[str, str] = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".svg": "image/svg+xml",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".zip": "application/zip",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}

DEFAULT_MEDIA_TYPE = "application/octet-stream"


def media_type_for(filename: str) -> str:
    return MEDIA_TYPES.get(os.path.splitext(filename.lower())[1], DEFAULT_MEDIA_TYPE)


async def _iter_bytes(data: bytes, chunk_size: int = STREAM_CHUNK_SIZE) -> AsyncIterator[bytes]:
    if not data:
        return
    view = memoryview(data)
    for offset in range(0, len(data), chunk_size):
        yield bytes(view[offset : offset + chunk_size])


async def _iter_file(
    path: str, cleanup_targets: tuple[str, ...], chunk_size: int = STREAM_CHUNK_SIZE
) -> AsyncIterator[bytes]:
    try:
        async with await anyio.open_file(path, "rb") as handle:
            while True:
                chunk = await handle.read(chunk_size)
                if not chunk:
                    break
                yield chunk
    finally:
        with anyio.CancelScope(shield=True):
            await anyio.to_thread.run_sync(cleanup_paths, *cleanup_targets)


class _GuaranteedBackgroundStreamingResponse(StreamingResponse):
    """StreamingResponse whose background task runs even on client disconnect.

    Starlette converts an OSError from send into ClientDisconnect and skips the
    background task on that path — exactly the disconnect-before-first-chunk
    case where the ``_iter_file`` generator's ``finally`` also never runs (its
    frame was never entered). Temp artifacts would leak until the next
    startup prune. Take ownership of the background task and always run it
    exactly once, in a finally.
    """

    async def __call__(self, scope, receive, send) -> None:  # type: ignore[override]
        background = self.background
        self.background = None
        try:
            await super().__call__(scope, receive, send)
        finally:
            if background is not None:
                await background()


def file_response(
    data: bytes | FileArtifact | tuple[bytes | FileArtifact, str],
    download_name: str | None = None,
    headers: dict | None = None,
) -> Response:
    """Stream ``data`` (or a file-backed ``FileArtifact``) back as an attachment.

    ``StreamingResponse`` is deliberate: it sends the body chunked, and the host's 32 MiB
    length-delimited response cap does not apply to a chunked body. Do not "simplify" this
    back to ``Response(content=data)``.
    """
    if isinstance(data, tuple):
        payload, tuple_name = data
        return file_response(payload, download_name or tuple_name, headers=headers)

    if isinstance(data, FileArtifact):
        resolved_name = download_name or data.download_name
    else:
        if download_name is None:
            raise ValueError("download_name is required when streaming raw bytes.")
        resolved_name = download_name

    # RFC 5987: a non-ASCII stem needs an ASCII fallback plus a percent-encoded UTF-8 name.
    # Raw Latin-1 bytes in a header are not portable and browsers may garble the saved file.
    ascii_name = re.sub(r"[^\x20-\x7e]", "_", resolved_name).replace('"', "")
    if ascii_name == resolved_name:
        disposition = f'attachment; filename="{resolved_name}"'
    else:
        disposition = (
            f"attachment; filename*=UTF-8''{quote(resolved_name, safe='')}; "
            f'filename="{ascii_name}"'
        )
    response_headers = {"Content-Disposition": disposition}
    if headers:
        response_headers.update(headers)

    if isinstance(data, FileArtifact):
        targets = data.cleanup_paths or (data.path,)
        return _GuaranteedBackgroundStreamingResponse(
            _iter_file(data.path, targets),
            media_type=media_type_for(resolved_name),
            headers=response_headers,
            background=BackgroundTask(cleanup_paths, *targets),
        )

    return StreamingResponse(
        _iter_bytes(data),
        media_type=media_type_for(resolved_name),
        headers=response_headers,
    )
