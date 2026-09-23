import os
import sys
from pathlib import Path

# Ensure src/ is on sys.path so `sale_monitor` imports work without PYTHONPATH
PROJECT_ROOT = Path(__file__).resolve().parents[1]
SRC = PROJECT_ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

# Fetches normally go out through curl_cffi impersonating Chrome, which opens
# a real socket and so would sail straight past ``requests_mock``.  Disable
# impersonation for the suite so the HTTP fixtures still intercept; what
# impersonation buys is a TLS fingerprint, which only a live server can judge.
# Must be set before sale_monitor.services.http_safety is first imported.
os.environ.setdefault("HTTP_IMPERSONATE", "")
