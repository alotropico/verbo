"""Real HTTP host for the web service with a controlled search adapter.

Used by Node integration tests to exercise the actual FastAPI app over loopback.
Behaviour is selected with VERBO_FIXTURE_RESULTS / VERBO_FIXTURE_FAILURES (JSON);
VERBO_FIXTURE_LOG, when set, receives one JSON line per adapter search call.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import uvicorn  # noqa: E402

from tests.conftest import FakeSearchAdapter  # noqa: E402
from web_service.app import create_app  # noqa: E402
from web_service.config import load_settings  # noqa: E402
from web_service.models import EngineFailure, OrganicResult  # noqa: E402


class LoggingAdapter(FakeSearchAdapter):
    def __init__(self, log_path: str | None) -> None:
        super().__init__()
        self._log_path = log_path

    def search(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        result = super().search(*args, **kwargs)
        if self._log_path:
            with open(self._log_path, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(self.search_calls[-1]) + "\n")
        return result


def main() -> None:
    settings = load_settings()
    adapter = LoggingAdapter(os.environ.get("VERBO_FIXTURE_LOG"))
    results = os.environ.get("VERBO_FIXTURE_RESULTS")
    if results is not None:
        adapter.mock_results = [OrganicResult(**item) for item in json.loads(results)]
    failures = os.environ.get("VERBO_FIXTURE_FAILURES")
    if failures is not None:
        adapter.mock_failures = [EngineFailure(**item) for item in json.loads(failures)]
    app = create_app(settings, adapter)
    uvicorn.run(app, host=settings.host, port=settings.port, access_log=False, log_level="warning", workers=1)


if __name__ == "__main__":
    main()
