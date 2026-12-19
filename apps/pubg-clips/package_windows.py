"""Package the standalone Windows tray without host data, settings, media or caches."""

import argparse
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

FILES = (
    "clips/__init__.py", "clips/capture.py", "clips/capture_obs.py", "clips/capture_queue.py", "clips/startup.py",
    "clips/local_retention.py", "clips/transfer_view.py", "clips/ingest_wire.py", "windows/setup.cmd", "windows/check.cmd", "windows/start.cmd",
    "windows/startup.cmd", "windows/requirements.txt", "windows/README.txt", "docs/ingest.md",
)


def package(output: Path) -> None:
    root = Path(__file__).resolve().parent
    with ZipFile(output, "x") as archive:
        for name in FILES:
            source = root / name
            if source.resolve() != source or not source.is_file():
                raise ValueError("unsafe_package_entry")
            text = source.read_text("utf-8")
            if source.suffix in (".cmd", ".txt"):
                text = text.replace("\n", "\r\n")
            archive.writestr(ZipInfo(name), text.encode(), compress_type=ZIP_DEFLATED)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    package(parser.parse_args().output)
