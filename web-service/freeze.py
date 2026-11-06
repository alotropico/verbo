import sys

sys.dont_write_bytecode = True

# SearXNG supports version_frozen for distributions without Git. Populate that
# module from the copied, pinned installation metadata before importing SearXNG.
if getattr(sys, "frozen", False):
    import importlib.metadata
    import json
    import re
    from types import ModuleType

    package = importlib.metadata.distribution("searxng")
    source = json.loads(package.read_text("direct_url.json") or "{}")
    match = re.fullmatch(
        r"https://github.com/searxng/searxng/archive/([0-9a-f]{40})\.zip",
        source.get("url", ""),
    )
    if match is None:
        raise SystemExit("Frozen SearXNG must come from the pinned official archive.")
    frozen_version = ModuleType("searx.version_frozen")
    frozen_version.VERSION_STRING = package.version
    frozen_version.VERSION_TAG = package.version
    frozen_version.DOCKER_TAG = package.version.replace("+", "-")
    frozen_version.GIT_URL = "https://github.com/searxng/searxng"
    frozen_version.GIT_BRANCH = match.group(1)
    sys.modules[frozen_version.__name__] = frozen_version

from web_service.__main__ import main  # noqa: E402

if __name__ == "__main__":
    main()
