"""Image warmup: lock scope and cache eviction."""
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from sale_monitor.services.product_images import ImageService


@pytest.fixture
def service(tmp_path):
    return ImageService(user_agent="test", timeout=5, data_dir=str(tmp_path))


def product(url, enabled=True):
    return SimpleNamespace(url=url, enabled=enabled, name=url)


class TestWarmupLockScope:
    """The lock guards the stamp, never the fetches.

    It used to wrap the whole sweep, so a second process blocked for the
    full duration instead of seeing a fresh stamp and skipping.
    """

    def test_lock_is_not_held_during_fetches(self, service):
        held_during_fetch = []

        def fetch(*a, **kw):
            # If the sweep still holds the warmup lock, this second claim
            # would block instead of returning promptly.
            done = threading.Event()

            def probe():
                service._claim_warmup()
                done.set()

            t = threading.Thread(target=probe, daemon=True)
            t.start()
            held_during_fetch.append(not done.wait(timeout=2))
            return None

        with patch.object(service, "ensure_cached_file", side_effect=fetch):
            service.warmup_once([product("https://x/1")])

        assert held_during_fetch == [False], "warmup held the lock across a fetch"

    def test_second_caller_skips_inside_the_interval(self, service, monkeypatch):
        monkeypatch.setenv("IMAGE_WARMUP_INTERVAL_MIN", "360")
        assert service._claim_warmup() is True
        assert service._claim_warmup() is False, "two sweeps claimed the same slot"

    def test_claim_allowed_once_the_interval_passes(self, service, monkeypatch):
        monkeypatch.setenv("IMAGE_WARMUP_INTERVAL_MIN", "60")
        assert service._claim_warmup() is True
        stamp = service.images_dir / ".last_warmup"
        old = (datetime.now(timezone.utc) - timedelta(minutes=61)).isoformat()
        stamp.write_text(old)
        assert service._claim_warmup() is True

    def test_stamp_is_written_before_the_work(self, service):
        """A crash mid-sweep costs one interval; stamping afterwards would
        let every piled-up caller start a duplicate sweep."""
        stamped = []

        def fetch(*a, **kw):
            stamped.append((service.images_dir / ".last_warmup").exists())
            raise RuntimeError("boom")

        with patch.object(service, "ensure_cached_file", side_effect=fetch):
            service.warmup_once([product("https://x/1")])
        assert stamped == [True]


class TestCacheEviction:
    def test_orphans_older_than_the_grace_window_are_removed(self, service):
        service.images_dir.mkdir(parents=True, exist_ok=True)
        keep = service.images_dir / "keep.jpg"
        orphan = service.images_dir / "orphan.jpg"
        recent = service.images_dir / "recent.jpg"
        for f in (keep, orphan, recent):
            f.write_bytes(b"x")
        old = time.time() - 30 * 86400
        os.utime(keep, (old, old))
        os.utime(orphan, (old, old))

        removed = service.prune_cache({"keep.jpg"}, max_age_days=7)

        assert removed == 1
        assert keep.exists(), "a referenced image was deleted"
        assert recent.exists(), "an image inside the grace window was deleted"
        assert not orphan.exists()

    def test_a_product_that_failed_this_sweep_keeps_its_image(self, service):
        """Grace window protects images whose page didn't load today."""
        service.images_dir.mkdir(parents=True, exist_ok=True)
        img = service.images_dir / "recent.jpg"
        img.write_bytes(b"x")
        assert service.prune_cache(set(), max_age_days=7) == 0
        assert img.exists()

    def test_dotfiles_and_other_types_are_left_alone(self, service):
        service.images_dir.mkdir(parents=True, exist_ok=True)
        stamp = service.images_dir / ".last_warmup"
        lock = service.images_dir / "warmup.lock"
        stamp.write_text("x")
        lock.write_bytes(b"")
        old = time.time() - 30 * 86400
        os.utime(stamp, (old, old))
        os.utime(lock, (old, old))
        service.prune_cache(set(), max_age_days=7)
        assert stamp.exists() and lock.exists()

    def test_warmup_prunes_what_it_no_longer_references(self, service):
        service.images_dir.mkdir(parents=True, exist_ok=True)
        stale = service.images_dir / "stale.jpg"
        stale.write_bytes(b"x")
        old = time.time() - 30 * 86400
        os.utime(stale, (old, old))
        current = service.images_dir / "current.jpg"
        current.write_bytes(b"x")

        with patch.object(service, "ensure_cached_file", return_value=current):
            service.warmup_once([product("https://x/1")])

        assert current.exists()
        assert not stale.exists()

    def test_missing_directory_is_not_an_error(self, service):
        assert service.prune_cache(set()) == 0
