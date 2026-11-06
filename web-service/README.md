# Verbo Web Search Service

Isolated native Windows web search service for Verbo, powered by pinned official SearXNG execution inside a minimal FastAPI host.

## Overview

- **Port / Host**: `127.0.0.1:8766` only (refuses non-loopback bindings).
- **Supported Python**: Python 3.14 (64-bit on Windows).
- **Pinned SearXNG revision**: `81371861f67226091d1c4df2e3908a11d3b54eb9` (official `searxng/searxng` repository).
- **Engines supported**: `duckduckgo`, `brave`, `bing`, `google`, `wikipedia`, `github`.
- **Categories**: `general`, `it`, `science`, `news`. Note that category support is constrained to what these 6 engines declare; when querying `it`, only `github` supports it, while `science` and `news` are skipped with `unsupported_category`.
- **Token ownership**: The Verbo supervisor writes `%LOCALAPPDATA%/Verbo/web-token` (or `~/.verbo/web-token`) and passes `VERBO_WEB_TOKEN`. The Python service never invents a competing token.
- **Database / Cache isolation**: Development defaults to `web-service/.runtime/`; the packaged helper defaults to `%LOCALAPPDATA%/Verbo/web-runtime`, separate from Verbo's database. `VERBO_WEB_RUNTIME_DIR` can override either location.
- **Packaging scope**: Windows builds include a frozen helper outside ASAR, with its own Python runtime and pinned SearXNG modules. Local venv and mutable runtime files are excluded. Users do not need Python or Git. See [Windows release runtimes](../docs/release-runtime.md) for preparation, acceptance and distribution gates.

## License & Upstream Notices

SearXNG is licensed under the GNU Affero General Public License v3.0 (AGPL-3.0-or-later).
This service interacts with SearXNG solely via internal imported module execution in an isolated helper process.

## Setup & Running

### 1. Dedicated Virtual Environment

```powershell
python -m venv web-service\.venv
.\web-service\.venv\Scripts\python.exe -m pip install -r web-service\requirements-bootstrap.txt
.\web-service\.venv\Scripts\python.exe -m pip install --no-build-isolation -r web-service\requirements-dev.txt
```

### 2. Standalone Start

```powershell
$env:VERBO_WEB_HOST = "127.0.0.1"
$env:VERBO_WEB_PORT = "8766"
$env:VERBO_WEB_TOKEN = "test-token-at-least-16-characters-long"
.\web-service\.venv\Scripts\python.exe -m web_service
```

Or from the repository root:

```powershell
node scripts/web-start.mjs
```

### 3. Running Isolated Tests

```powershell
node scripts/web-test.mjs
```

Or with live network opt-in:

```powershell
$env:VERBO_WEB_LIVE = "1"
node scripts/web-test.mjs
```

## API Endpoints

All endpoints require a matching `Authorization: Bearer <token>` header and reject requests containing an `Origin` header.

### `GET /v1/health`

Returns service readiness, available engines and the service-process `instanceId` (a fresh unpredictable id per process; search responses repeat it so clients can detect a restarted or replaced service).

```json
{
  "identity": "verbo-web",
  "apiVersion": "1",
  "instanceId": "0123456789abcdef0123456789abcdef",
  "ready": true,
  "engines": ["duckduckgo", "brave", "bing", "google", "wikipedia", "github"]
}
```

### `POST /v1/search`

Searches using the requested engines.
Payload:

```json
{
  "query": "search terms",
  "engines": ["duckduckgo", "brave", "bing"],
  "category": "general",
  "pageno": 1,
  "timeoutMs": 8000
}
```

Response:

```json
{
  "instanceId": "0123456789abcdef0123456789abcdef",
  "results": [
    {
      "title": "Page Title",
      "url": "https://example.com",
      "snippet": "Snippet content...",
      "engine": "duckduckgo"
    }
  ],
  "unresponsiveEngines": []
}
```
