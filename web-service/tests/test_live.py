from __future__ import annotations

import os
import json
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

from web_service.models import ALLOWED_ENGINES

IS_LIVE = os.environ.get("VERBO_WEB_LIVE") == "1"


@pytest.mark.skipif(not IS_LIVE, reason="Live network search test requires VERBO_WEB_LIVE=1")
def test_live_imported_searxng_search(tmp_path: Path) -> None:
    # SearXNG engine/data caches are process-global, just as in the production helper.
    # A separate service process keeps live initialization from pinning later fixtures to this runtime.
    probe = textwrap.dedent("""
        import json
        import sys
        from pathlib import Path
        from web_service.config import Settings
        from web_service.searx_adapter import SearxAdapter
        settings = Settings("127.0.0.1", 8766, "test-live-search-token-16-chars", Path(sys.argv[1]))
        settings.ensure_searxng_config()
        adapter = SearxAdapter()
        adapter.initialize()
        assert adapter.is_ready, adapter.detail
        results, failures = adapter.search(
            query="python programming language", engines=["wikipedia", "brave", "bing"],
            category="general", pageno=1, timeout_ms=10000,
        )
        print("VERBO_LIVE_RESULT=" + json.dumps({
            "results": [item.model_dump() for item in results],
            "failures": [item.model_dump() for item in failures],
        }))
    """)
    completed = subprocess.run(
        [sys.executable, "-c", probe, str(tmp_path / "runtime")],
        capture_output=True, text=True, timeout=60, check=False,
    )
    assert completed.returncode == 0, completed.stderr
    output = next(line for line in completed.stdout.splitlines() if line.startswith("VERBO_LIVE_RESULT="))
    observed = json.loads(output.removeprefix("VERBO_LIVE_RESULT="))
    results, failures = observed["results"], observed["failures"]

    # Must return at least one organic live result
    assert len(results) > 0
    first = results[0]
    assert first["title"]
    assert first["url"].startswith("http://") or first["url"].startswith("https://")
    assert first["engine"] in ALLOWED_ENGINES

    # Partial failures must be visible as structured EngineFailure items
    assert isinstance(failures, list)
    for f in failures:
        assert f["engine"] in ALLOWED_ENGINES
        assert len(f["error"]) <= 200
