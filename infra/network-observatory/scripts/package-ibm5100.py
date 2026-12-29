#!/usr/bin/env python3
"""Build a private, single-EXE Windows installer, keeping binaries outside Git."""
import argparse
import json
import runpy
import hashlib
import ipaddress
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "ibm5100"
PM = "PresentMon-2.6.1-x64.exe"
CPU = "AmadeusCpuSensors.exe"
DRIVER = "PawnIO_setup.exe"
LHM_SHA = "086d9f1b5a99e643edc2cfaaac16051685b551e4c5ac0b32a57c58c0e529c001"
# Managed dependencies of the x64 CPU worker and LibreHardwareMonitorLib
# for .NET Framework. UI, charting, task scheduling and JSON are unused.
THERMAL_DLLS = (
    "LibreHardwareMonitorLib.dll", "HidSharp.dll", "BlackSharp.Core.dll",
    "DiskInfoToolkit.dll", "RAMSPDToolkit-NDD.dll", "System.Buffers.dll",
    "System.Memory.dll", "System.Numerics.Vectors.dll",
    "System.Runtime.CompilerServices.Unsafe.dll",
)
INPUTS = {
    PM: "809c339627136cb618b1c702a330045614d90bed42a9a4c74f0d817d8142845a",
    DRIVER: "a3a46226c5e2824f4cdd42be0eecbabfc672c86f7889710f5ab1e6ad385b47a0",
    "LICENSE.txt": "4c949341b1893c8c6ad82f7fb4eedf622cd1fd9c22a9af8f19b2dac19d1947b6",
    "LHM-LICENSE.txt": "1f256ecad192880510e84ad60474eab7589218784b9a50bc7ceee34c2b91f1d5",
    "PawnIO-COPYING.txt": "8177f97513213526df2cf6184d8ff986c675afb514d4e68a404010521b880643",
    "microsoft.net.compilers.toolset.zip": "fe24ef31a6ffcb7c49383d2fd362763dee291ad9b9d98cc0c19ef80203b99ebc",
    "microsoft.netframework.referenceassemblies.net48.zip":
        "8a7e348538e7eb91351696911689f49e3d4f63f8bab517432bbe159b8b1104a2",
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def component_bundle(stage, args, rust):
    source = stage / "thermal"
    source.mkdir()
    for item in ("microsoft.net.compilers.toolset.zip", "microsoft.netframework.referenceassemblies.net48.zip"):
        with zipfile.ZipFile(args.tools / item) as package:
            package.extractall(stage / Path(item).stem)
    with zipfile.ZipFile(args.lhm) as lib:
        for name in THERMAL_DLLS:
            (source / name).write_bytes(lib.read(name))
        (source / (CPU + ".config")).write_bytes(lib.read("LibreHardwareMonitor.exe.config"))
    csc = stage / "microsoft.net.compilers.toolset/tasks/netcore/bincore/csc.dll"
    refs = stage / "microsoft.netframework.referenceassemblies.net48/build/.NETFramework/v4.8"
    flags = ["/r:" + str(refs / (n + ".dll")) for n in ("mscorlib", "System", "System.Core", "System.ServiceProcess")]
    subprocess.run([args.tools / "runtime/dotnet", csc, "/noconfig", "/nostdlib+", "/nologo", "/warnaserror+",
                    "/target:winexe", "/platform:x64", "/deterministic+", "/optimize+", "/out:" + CPU,
                    *flags, "/r:LibreHardwareMonitorLib.dll", SRC / "thermal/CpuSensors.cs"], cwd=source, check=True)
    for name in (PM, DRIVER):
        shutil.copyfile(args.tools / name, source / name)
    shutil.copyfile(rust, source / "amadeus-collector.exe")
    bundle = stage / "components.stub"
    with zipfile.ZipFile(bundle, "w") as z:
        for f in sorted(source.iterdir()):
            z.writestr(zipfile.ZipInfo(f.name, (2026, 1, 1, 0, 0, 0)), f.read_bytes(),
                       compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(bundle) as z:
        if z.testzip() or not z.read(CPU).startswith(b"MZ"):
            raise ValueError("Component verification failed")
        for f in (PM, DRIVER):
            if hashlib.sha256(z.read(f)).hexdigest() != INPUTS[f]:
                raise ValueError(f"Component mismatch: {f}")
    return bundle


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--observer", required=True, type=ipaddress.IPv4Address)
    parser.add_argument("--reference", required=True, type=ipaddress.IPv4Address)
    parser.add_argument("--tools", required=True, type=lambda p: Path(p).resolve())
    parser.add_argument("--lhm", required=True, type=Path, help="Original LibreHardwareMonitor.zip v0.9.6")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    out = args.output.expanduser().resolve()
    if out.is_relative_to(ROOT.parents[1]) or out.exists() or out.suffix != ".zip":
        parser.error("Choose a new .zip file outside the repository")
    if not any(args.observer in ipaddress.IPv4Network((n, mask)) for n, mask in
               ((10 << 24, 8), ((172 << 24) + (16 << 16), 12), ((192 << 24) + (168 << 16), 16))):
        parser.error("Use the LAN address of the observer")
    if not args.reference.is_global or args.reference.is_multicast:
        parser.error("Use a public ICMP reference")
    if digest(args.lhm) != LHM_SHA:
        parser.error("Unexpected LibreHardwareMonitor.zip SHA-256")
    for name, expected in INPUTS.items():
        if digest(args.tools / name) != expected:
            parser.error(f"Unexpected SHA-256 for {name}")
    env = dict(os.environ, GOOS="windows", GOARCH="amd64", CGO_ENABLED="0", GOWORK="off")
    licenses = {"Go.txt": Path(subprocess.check_output(["go", "env", "GOROOT"], cwd=SRC, text=True).strip()) / "LICENSE"}
    if not licenses["Go.txt"].is_file() and licenses["Go.txt"].parent.name == "libexec":
        licenses["Go.txt"] = licenses["Go.txt"].parent.parent / "LICENSE"
    for name, module in (("x-sys", "golang.org/x/sys"), ("go-winio", "github.com/Microsoft/go-winio")):
        root = subprocess.check_output(["go", "list", "-m", "-f", "{{.Dir}}", module], cwd=SRC, text=True).strip()
        licenses[name + ".txt"] = Path(root) / "LICENSE"
    licenses["PresentMon.txt"] = args.tools / "LICENSE.txt"
    licenses["LibreHardwareMonitor.txt"] = args.tools / "LHM-LICENSE.txt"
    licenses["PawnIO.txt"] = args.tools / "PawnIO-COPYING.txt"
    with tempfile.TemporaryDirectory() as td:
        stage = Path(td)
        for f in [*SRC.glob("*.go"), SRC / "go.mod", SRC / "go.sum", SRC / "games.json"]:
            shutil.copyfile(f, stage / f.name)
        collector = ROOT / "collector"
        target = "x86_64-pc-windows-gnu"
        rust_env = os.environ.copy()
        rust_env.pop("AMADEUS_COLLECTOR_HOST", None)
        subprocess.run(["cargo", "build", "--locked", "--release", "--target", target,
                        "--target-dir", str(stage / "target")], cwd=collector, env=rust_env, check=True)
        rust = stage / "target" / target / "release" / "amadeus-collector.exe"
        metadata = json.loads(subprocess.check_output(["cargo", "metadata", "--locked", "--format-version", "1"],
                                                       cwd=collector))
        notices = stage / "rust-notices"
        runpy.run_path(str(collector / "installer/build.py"))["licenses"](metadata, notices)
        for notice in notices.rglob("*"):
            if notice.is_file():
                licenses["Rust/" + notice.relative_to(notices).as_posix()] = notice
        bundle = component_bundle(stage, args, rust)
        exe = stage / "IBM-5100-Setup.exe"
        flags = (f"-s -w -H=windowsgui -X main.observer={args.observer} -X main.reference={args.reference}"
                 f" -X main.componentsSHA={digest(bundle)} -X main.rustSHA={digest(rust)}")
        subprocess.run(["go", "build", "-mod=readonly", "-buildvcs=false", "-trimpath",
                        "-ldflags", flags, "-o", str(exe), "."], env=env, cwd=stage, check=True)
        image = exe.read_bytes()
        if digest(rust).encode() not in image or not image.startswith(b"MZ") or bundle.read_bytes() not in image or digest(bundle).encode() not in image:
            raise ValueError("Missing embedded bundle")
        readme = (SRC / "install.txt").read_text(encoding="utf-8")
        readme = readme.replace("{observer}", str(args.observer)).replace("{reference}", str(args.reference))
        readme += f"\nIBM-5100-Setup.exe  SHA-256\n{digest(exe)}\n"
        with out.open("xb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                archive.write(exe, exe.name)
                archive.writestr("README.txt", readme.replace("\n", "\r\n").encode("utf-8-sig"))
                for filename, path in licenses.items():
                    archive.write(path, "Licenses/" + filename)
        with zipfile.ZipFile(out) as archive:
            if archive.testzip() or hashlib.sha256(archive.read(exe.name)).hexdigest() != digest(exe):
                raise SystemExit("Archive verification failed")
        print("EXE", digest(exe))
    print("ZIP", digest(out), out)


if __name__ == "__main__":
    main()
