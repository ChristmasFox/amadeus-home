"""Build a private, per-user Windows x64 collector package and verify its payload."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
TARGET = "x86_64-pc-windows-gnu"
APP = "amadeus-collector.exe"
PM = "PresentMon-2.6.1-x64.exe"
PRESENTMON = {
    "PresentMon.exe": (
        "https://github.com/GameTechDev/PresentMon/releases/download/v2.6.1/" + PM,
        "809c339627136cb618b1c702a330045614d90bed42a9a4c74f0d817d8142845a",
    ),
    "licenses/PresentMon.txt": (
        "https://raw.githubusercontent.com/GameTechDev/PresentMon/v2.6.1/LICENSE.txt",
        "4c949341b1893c8c6ad82f7fb4eedf622cd1fd9c22a9af8f19b2dac19d1947b6",
    ),
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def endpoint(host):
    if len(host) > 253 or not re.fullmatch(
        r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}", host
    ):
        raise ValueError("Set AMADEUS_COLLECTOR_HOST to the HTTPS hostname only")


def presentmon(payload):
    for name, (url, expected) in PRESENTMON.items():
        file = payload / name
        subprocess.run(["curl", "-fsSL", "--proto", "=https", "--max-time", "120",
                        "--retry", "2", "-o", file, url], check=True)
        if digest(file) != expected:
            raise ValueError(f"PresentMon digest mismatch for {name}")


def check_gui(exe):
    data = exe.read_bytes()
    offset, = struct.unpack_from("<I", data, 60)
    if (data[:2] != b"MZ" or data[offset:offset + 6] != b"PE\0\0\x64\x86"
            or struct.unpack_from("<H", data, offset + 24 + 68)[0] != 2):
        raise ValueError(f"Expected an x64 Windows GUI program: {exe.name}")


def licenses(meta, dest):
    dest.mkdir()
    sysroot = Path(subprocess.check_output(["rustc", "--print", "sysroot"], text=True).strip())
    rust = sysroot / "share/doc/rust"
    shutil.copyfile(rust / "COPYRIGHT-library.html", dest / "Rust.html")
    shutil.copytree(rust / "licenses", dest / "licenses")
    nsis = Path(shutil.which("makensis")).resolve().parents[1] / "share/nsis/COPYING"
    shutil.copyfile(nsis, dest / "NSIS.txt")
    for package in meta["packages"]:
        if package["source"] is None:
            continue
        crate = Path(package["manifest_path"]).parent
        files = [f for f in crate.iterdir() if f.is_file() and
                 f.name.lower().startswith(("license", "copying"))]
        if not files:
            raise ValueError(f"Missing license for {crate.name}")
        for f in files:
            shutil.copyfile(f, dest / f"{crate.name}-{f.name}.txt")


def package(stage, version):
    shutil.copyfile(ROOT / "installer/setup.nsi", stage / "setup.nsi")
    options = ["-DLOCAL_TEST"] if os.environ["AMADEUS_COLLECTOR_HOST"].endswith(".invalid") else []
    subprocess.run(["makensis", "-WX", "-V2", f"-DVERSION={version}", *options, "setup.nsi"],
                   cwd=stage, check=True)
    exe = stage / "AmadeusCollector.exe"
    subprocess.run(["7z", "x", "-overify", exe], cwd=stage, check=True, stdout=subprocess.DEVNULL)
    payload = stage / "payload"
    for f in payload.rglob("*"):
        if f.is_file() and digest(f) != digest(stage / "verify/$INSTDIR.next" / f.relative_to(payload)):
            raise ValueError(f"Installer verification failed: {f.name}")
    return exe


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    endpoint(os.getenv("AMADEUS_COLLECTOR_HOST", ""))
    out = args.output.expanduser().resolve()
    if out.suffix.lower() != ".exe" or out.exists() or out.is_relative_to(ROOT.parents[2]):
        parser.error("Choose a new .exe outside the repository")
    subprocess.run(["cargo", "build", "--release", "--locked", "--target", TARGET],
                   cwd=ROOT, check=True)
    meta = json.loads(subprocess.check_output(["cargo", "metadata", "--locked",
                                              "--format-version", "1"], cwd=ROOT))
    version = next(p["version"] for p in meta["packages"] if p["id"] == meta["resolve"]["root"])
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        parser.error("Installer requires a numeric three-part version")
    with tempfile.TemporaryDirectory() as td:
        stage = Path(td)
        payload = stage / "payload"
        payload.mkdir()
        shutil.copyfile(Path(meta["target_directory"]) / TARGET / "release" / APP, payload / APP)
        check_gui(payload / APP)
        licenses(meta, payload / "licenses")
        presentmon(payload)
        sensors = payload / "sensors"
        subprocess.run([ROOT / "sensors/build.sh", sensors], check=True, cwd=ROOT)
        check_gui(sensors / "AmadeusSensors.exe")
        exe = package(stage, version)
        with out.open("xb") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(exe.read_bytes())
        print(f"SHA256 {digest(out)}  {out}")


if __name__ == "__main__":
    main()
