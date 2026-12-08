"""Push a still image from a Home Assistant camera to Home Solar."""

from __future__ import annotations

import logging
import time
from datetime import timedelta

import aiohttp
from homeassistant.components.camera import async_get_image
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.event import async_track_time_interval

from .const import (
    CAMERA_BACKOFF_SECONDS,
    CAMERA_IMAGE_TYPES,
    CAMERA_MAX_BYTES,
    CAMERA_MAX_WIDTH,
    CAMERA_TICK_SECONDS,
    CONF_CAMERA_ENTITY,
)

_LOGGER = logging.getLogger(__name__)


def clamp_interval(value, default: float) -> float:
    """The server suggests how long to wait; keep it within sane bounds."""
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return default
    return min(max(seconds, 2.0), 300.0)


class CameraPusher:
    """Fetch the configured camera's current image and POST it to Home Solar.

    The server answers every frame with how long to wait before the next one:
    quick while a dashboard is open, slow otherwise, so an idle camera costs
    about one small image a minute.
    """

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        self._unsub = None
        self._busy = False
        self._next_at = 0.0
        self._failing = False

    @property
    def entity_id(self) -> str | None:
        value = self.entry.options.get(CONF_CAMERA_ENTITY)
        return str(value) if value else None

    def async_start(self) -> None:
        if not self.entity_id:
            return
        self._unsub = async_track_time_interval(
            self.hass, self._async_tick, timedelta(seconds=CAMERA_TICK_SECONDS)
        )
        self.hass.async_create_task(self._async_tick(None))

    def async_stop(self) -> None:
        if self._unsub:
            self._unsub()
            self._unsub = None

    async def _async_tick(self, _now) -> None:
        entity_id = self.entity_id
        if not entity_id or self._busy or time.monotonic() < self._next_at:
            return
        self._busy = True
        try:
            await self._push(entity_id)
        finally:
            self._busy = False

    def _fail(self, message: str, *args) -> None:
        # Warn once per outage, then stay quiet until it recovers.
        if not self._failing:
            _LOGGER.warning(message, *args)
        else:
            _LOGGER.debug(message, *args)
        self._failing = True
        self._next_at = time.monotonic() + CAMERA_BACKOFF_SECONDS

    async def _push(self, entity_id: str) -> None:
        try:
            image = await async_get_image(
                self.hass, entity_id, timeout=10, width=CAMERA_MAX_WIDTH
            )
        except (HomeAssistantError, TimeoutError) as err:
            self._fail("Home Solar could not read camera %s: %s", entity_id, err)
            return
        content_type = str(image.content_type or "").split(";")[0].strip().lower()
        content = image.content
        if content_type not in CAMERA_IMAGE_TYPES or not content:
            self._fail("Home Solar skipped camera %s: unsupported image (%s)", entity_id, content_type)
            return
        if len(content) > CAMERA_MAX_BYTES:
            self._fail("Home Solar skipped camera %s: image is %d bytes", entity_id, len(content))
            return

        data = self.entry.data
        url = f"{str(data['base_url']).rstrip('/')}/api/ingest/{data['slug']}/camera"
        session = async_get_clientsession(self.hass)
        try:
            async with session.post(
                url,
                data=content,
                headers={
                    "Authorization": f"Bearer {data['secret']}",
                    "Content-Type": content_type,
                },
                timeout=aiohttp.ClientTimeout(total=20),
            ) as resp:
                if resp.status >= 400:
                    body = (await resp.text())[:200]
                    self._fail("Home Solar camera upload HTTP %s %s", resp.status, body)
                    return
                payload = await resp.json(content_type=None)
        except (aiohttp.ClientError, TimeoutError) as err:
            self._fail("Home Solar camera upload failed: %s", err)
            return

        if self._failing:
            _LOGGER.info("Home Solar camera upload recovered")
        self._failing = False
        wait = clamp_interval((payload or {}).get("next"), 60.0)
        self._next_at = time.monotonic() + wait
