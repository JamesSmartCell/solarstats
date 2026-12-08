"""Run with: python -m pytest tests/homesolar  (needs aiohttp and pytest only).

Home Assistant is stubbed, so this checks the push logic, not HA wiring.
"""

import asyncio
import importlib
import sys
import time
import types
from pathlib import Path

import aiohttp
import pytest
from aiohttp import web

ROOT = Path(__file__).resolve().parents[2]


class _HAError(Exception):
    pass


class _Image:
    def __init__(self, content_type, content):
        self.content_type = content_type
        self.content = content


def _install_stubs(get_image):
    def mod(name, **attrs):
        m = types.ModuleType(name)
        m.__dict__.update(attrs)
        sys.modules[name] = m
        return m

    session_holder = {}
    mod("homeassistant")
    mod("homeassistant.components")
    mod("homeassistant.components.camera", async_get_image=get_image)
    mod("homeassistant.config_entries", ConfigEntry=object)
    mod("homeassistant.core", HomeAssistant=object)
    mod("homeassistant.exceptions", HomeAssistantError=_HAError)
    mod(
        "homeassistant.helpers.aiohttp_client",
        async_get_clientsession=lambda hass: session_holder["session"],
    )
    mod("homeassistant.helpers")
    mod(
        "homeassistant.helpers.event",
        async_track_time_interval=lambda hass, cb, delta: (lambda: None),
    )
    for name in list(sys.modules):
        if name.startswith("homesolar"):
            del sys.modules[name]
    pkg = types.ModuleType("homesolar")
    pkg.__path__ = [str(ROOT / "custom_components" / "homesolar")]
    sys.modules["homesolar"] = pkg
    return importlib.import_module("homesolar.camera"), session_holder


class _Entry:
    def __init__(self, base, camera="camera.aqara"):
        self.data = {"base_url": base, "slug": "home", "secret": "s3cret"}
        self.options = {"camera_entity": camera} if camera else {}


@pytest.fixture
def server():
    async def make(next_value=5, status=200):
        seen = []

        async def handler(request):
            seen.append(
                (request.headers.get("Authorization"), request.content_type, await request.read())
            )
            return web.json_response({"ok": True, "next": next_value}, status=status)

        app = web.Application()
        app.router.add_post("/api/ingest/home/camera", handler)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        return runner, f"http://127.0.0.1:{port}", seen

    return make


def _run(coro):
    return asyncio.run(coro)


JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64


def test_posts_frame_with_bearer_and_obeys_server_interval(server):
    async def go():
        runner, base, seen = await server(next_value=7)
        calls = []

        async def get_image(hass, entity_id, timeout=10, width=None, height=None):
            calls.append((entity_id, width))
            return _Image("image/jpeg", JPEG)

        camera, holder = _install_stubs(get_image)
        async with aiohttp.ClientSession() as session:
            holder["session"] = session
            pusher = camera.CameraPusher(object(), _Entry(base))
            before = time.monotonic()
            await pusher._async_tick(None)
            assert seen == [("Bearer s3cret", "image/jpeg", JPEG)]
            assert calls == [("camera.aqara", 1280)]
            assert 6 <= pusher._next_at - before <= 9
            # too soon: the next tick must not fetch or post again
            await pusher._async_tick(None)
            assert len(seen) == 1
        await runner.cleanup()

    _run(go())


def test_no_camera_configured_does_nothing(server):
    async def go():
        runner, base, seen = await server()

        async def get_image(*a, **k):
            raise AssertionError("must not be called")

        camera, holder = _install_stubs(get_image)
        async with aiohttp.ClientSession() as session:
            holder["session"] = session
            pusher = camera.CameraPusher(object(), _Entry(base, camera=None))
            pusher.async_start()
            await pusher._async_tick(None)
            assert seen == []
        await runner.cleanup()

    _run(go())


def test_camera_errors_back_off_and_do_not_raise(server):
    async def go():
        runner, base, seen = await server()

        async def get_image(*a, **k):
            raise _HAError("Unable to get image")

        camera, holder = _install_stubs(get_image)
        async with aiohttp.ClientSession() as session:
            holder["session"] = session
            pusher = camera.CameraPusher(object(), _Entry(base))
            before = time.monotonic()
            await pusher._async_tick(None)
            assert seen == []
            assert pusher._next_at - before >= 29
        await runner.cleanup()

    _run(go())


def test_rejects_non_image_and_server_errors(server):
    async def go():
        runner, base, seen = await server(status=401)
        state = {"type": "text/html"}

        async def get_image(*a, **k):
            return _Image(state["type"], JPEG)

        camera, holder = _install_stubs(get_image)
        async with aiohttp.ClientSession() as session:
            holder["session"] = session
            pusher = camera.CameraPusher(object(), _Entry(base))
            await pusher._async_tick(None)
            assert seen == []  # not an image: never uploaded
            pusher._next_at = 0
            state["type"] = "image/jpeg"
            await pusher._async_tick(None)
            assert len(seen) == 1  # uploaded, server said 401
            assert pusher._failing is True
            assert pusher._next_at > time.monotonic() + 25
        await runner.cleanup()

    _run(go())


def test_clamp_interval():
    camera, _ = _install_stubs(lambda *a, **k: None)
    assert camera.clamp_interval(0, 60) == 2
    assert camera.clamp_interval(99999, 60) == 300
    assert camera.clamp_interval("x", 60) == 60
    assert camera.clamp_interval(None, 60) == 60
    assert camera.clamp_interval(5, 60) == 5
