import asyncio
import base64
import io
import json
from unittest.mock import AsyncMock

import pytest
from PIL import Image

from voxemw.avatar.images import InvalidPhoto, save_reference_image
from voxemw.avatar.soulx_server import AvatarServer
from voxemw.gateway.orchestrator import Session


def test_normalizes_photo_and_applies_exif_orientation(tmp_path):
    source = Image.new("RGB", (40, 24), "teal")
    exif = source.getexif()
    exif[274] = 6
    with io.BytesIO() as raw:
        source.save(raw, "JPEG", exif=exif)
        encoded = base64.b64encode(raw.getvalue()).decode("ascii")

    target = tmp_path / "reference.jpg"
    save_reference_image(encoded, target)
    with Image.open(target) as normalized:
        assert normalized.size == (24, 40)
        assert 274 not in normalized.getexif()


@pytest.mark.parametrize(("size", "region"), [
    ((160, 90), (0, 112, 512, 400)),
    ((90, 160), (112, 0, 400, 512)),
])
def test_avatar_reference_keeps_the_uploaded_aspect_ratio(tmp_path, size, region):
    with io.BytesIO() as raw:
        Image.new("RGB", size, "teal").save(raw, "PNG")
        encoded = base64.b64encode(raw.getvalue()).decode("ascii")

    target = tmp_path / "reference.jpg"
    assert save_reference_image(encoded, target, frame_size=(512, 512)) == region
    with Image.open(target) as reference:
        assert reference.size == (512, 512)
        cropped = reference.crop(region)
        assert cropped.width * size[1] == cropped.height * size[0]


@pytest.mark.parametrize("encoded", ["invalid!", "bm90IGEgcGhvdG8=", ""])
def test_rejects_invalid_photo_without_writing_file(tmp_path, encoded):
    target = tmp_path / "reference.jpg"
    with pytest.raises(InvalidPhoto):
        save_reference_image(encoded, target)
    assert not target.exists()


def test_renderer_sends_preview_after_confirming_photo_change():
    async def scenario():
        engine = AsyncMock()
        engine.change_image.return_value = b"preview jpeg"
        server = AvatarServer(engine)
        socket = AsyncMock()
        server.client = socket

        await server._set_image(socket, "uploaded photo")

        assert json.loads(socket.send.await_args_list[0].args[0]) == {"type": "image_changed", "ok": True}
        assert socket.send.await_args_list[1].args[0] == b"preview jpeg"
        assert server._frames_enabled

    asyncio.run(scenario())


def test_renderer_blocks_previous_photo_while_new_client_gets_default():
    class Engine:
        fps = 25
        chunk_seconds = 0.96
        custom_image = True
        frame_generation = 6

        async def change_image(self, encoded):
            assert encoded is None
            resetting.set()
            await allow_reset.wait()
            self.custom_image = False
            self.frame_generation += 1

    class Socket:
        remote_address = None

        def __init__(self):
            self.send = AsyncMock()
            self.close = AsyncMock()

        async def __aiter__(self):
            await close_browser.wait()
            for _ in ():
                yield _

    async def scenario():
        nonlocal resetting, allow_reset, close_browser
        resetting = asyncio.Event()
        allow_reset = asyncio.Event()
        close_browser = asyncio.Event()
        server = AvatarServer(Engine())
        previous, current = Socket(), Socket()
        server.client = previous
        server._frames_enabled = True

        task = asyncio.create_task(server.handler(current))
        await asyncio.wait_for(resetting.wait(), 1)
        previous.close.assert_awaited_once()
        await server._send_frame(current, b"previous user's photo", 6)
        current.send.assert_not_awaited()

        allow_reset.set()
        await asyncio.sleep(0)
        await server._send_frame(current, b"stale frame", 6)
        await server._send_frame(current, b"default photo", 7)
        close_browser.set()
        await task
        assert json.loads(current.send.await_args_list[0].args[0])["image_switch"]
        assert [call.args[0] for call in current.send.await_args_list[1:]] == [b"default photo"]

    resetting = allow_reset = close_browser = None
    asyncio.run(scenario())


def test_renderer_reconnect_restores_only_last_successful_photo():
    async def scenario():
        browser = AsyncMock()
        session = Session(browser, "", {}, "")
        session._avatar_ws = AsyncMock()
        await session._avatar_control({"type": "ready", "image_switch": True})
        await session._request_avatar_photo("accepted")
        await session._avatar_control({"type": "image_changed", "ok": True})
        await session._request_avatar_photo("invalid")
        await session._avatar_control({"type": "image_changed", "ok": False, "message": "照片无效"})
        assert json.loads(browser.send_str.await_args.args[0])["error"] == "照片无效"
        await session._avatar_control({"type": "ready", "image_switch": True})
        assert json.loads(session._avatar_ws.send.await_args.args[0])["image"] == "accepted"

    asyncio.run(scenario())
