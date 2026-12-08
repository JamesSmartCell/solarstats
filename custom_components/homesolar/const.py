"""Constants for the Home Solar HACS integration."""

DOMAIN = "homesolar"
DEFAULT_BASE_URL = "https://homesolar.percolate.one"
POLL_INTERVAL_SECONDS = 15
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
BOARD_DOMAINS = {"switch", "light", "sensor", "binary_sensor"}
CLICKABLE_DOMAINS = {"switch", "light"}

# Camera snapshot pushed to /api/ingest/<slug>/camera
CONF_CAMERA_ENTITY = "camera_entity"
CAMERA_TICK_SECONDS = 5
CAMERA_BACKOFF_SECONDS = 30
CAMERA_MAX_WIDTH = 1280
CAMERA_MAX_BYTES = 3 * 1024 * 1024
CAMERA_IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}
