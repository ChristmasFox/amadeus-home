"""Build and test the .NET Framework helper on the arm64 macOS build host."""
import argparse
import hashlib
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
IBM = runpy.run_path(str(HERE.parents[1] / "scripts/package-ibm5100.py"))
NUGET = "https://api.nuget.org/v3-flatcontainer/"
LHM = "https://raw.githubusercontent.com/LibreHardwareMonitor/LibreHardwareMonitor/v0.9.6/"
SOURCES = {
    "LibreHardwareMonitor.zip": (
        "https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases/download/v0.9.6/LibreHardwareMonitor.zip",
        IBM["LHM_SHA"]),
    "LHM-LICENSE.txt": (LHM + "LICENSE", IBM["INPUTS"]["LHM-LICENSE.txt"]),
    "THIRD-PARTY-NOTICES.txt": (
        LHM + "THIRD-PARTY-NOTICES.txt", "a60d5ee62f4d700caff38566f42874d554b8b530437c72804fb28b958cfbda9b"),
    "hidsharp.nupkg": (NUGET + "hidsharp/2.6.4/hidsharp.2.6.4.nupkg",
                       "cf55d4b4d7b42dc1d8496b7b592ba00d1ecd48a70bc07bd8dabd3e9976d108e7"),
    "dotnet-LICENSE.txt": ("https://raw.githubusercontent.com/dotnet/runtime/v8.0.0/LICENSE.TXT",
                           "cfc21f5e8bd655ae997eec916138b707b1d290b83272c02a95c9f821b8c87310"),
    "runtime.tgz": ("https://builds.dotnet.microsoft.com/dotnet/Runtime/8.0.34/dotnet-runtime-8.0.34-osx-arm64.tar.gz",
                    "7f0eef5544daafc6e7674f86b2ac5291f59f1a060e5540c74be5f7fe8e766542"
                    "97e8164e6cdc98e0c7a6bb76d9577578ec5452667077515380e5d45d9214d9d1"),
}
for ident, ver in (("microsoft.net.compilers.toolset", "4.12.0"),
                   ("microsoft.netframework.referenceassemblies.net48", "1.0.3")):
    SOURCES[ident + ".zip"] = (NUGET + f"{ident}/{ver}/{ident}.{ver}.nupkg", IBM["INPUTS"][ident + ".zip"])


def fetch(cache):
    cache.mkdir(parents=True, exist_ok=True)
    for name, (url, expected) in SOURCES.items():
        path = cache / name
        digest = hashlib.sha512 if len(expected) == 128 else hashlib.sha256
        if path.is_file() and digest(path.read_bytes()).hexdigest() == expected:
            continue
        with tempfile.NamedTemporaryFile(dir=cache, delete=False) as tmp:
            new = Path(tmp.name)
        try:
            subprocess.run(["curl", "--proto", "=https", "--retry", "2", "-fsSL", url, "-o", new], check=True)
            if digest(new.read_bytes()).hexdigest() != expected:
                raise ValueError("Digest mismatch for " + name)
            new.replace(path)
        finally:
            new.unlink(missing_ok=True)


def build(stage, cache, output):
    subprocess.run(["tar", "-xzf", cache / "runtime.tgz", "-C", stage], check=True)
    for name in ("microsoft.net.compilers.toolset.zip", "microsoft.netframework.referenceassemblies.net48.zip"):
        with zipfile.ZipFile(cache / name) as archive:
            archive.extractall(stage)
    refs = stage / "build/.NETFramework/v4.8"
    compiler = [stage / "dotnet", stage / "tasks/netcore/bincore/csc.dll",
                "/noconfig", "/nostdlib+", "/nologo", "/warnaserror+", "/optimize+", "/deterministic+",
                *["/r:" + str(refs / (n + ".dll")) for n in ("mscorlib", "System", "System.Core")]]
    subprocess.run([*compiler, "/out:Test.dll", HERE / "Reading.cs", HERE / "TestReading.cs"],
                   cwd=stage, check=True)
    (stage / "Test.runtimeconfig.json").write_text(
        '{"runtimeOptions":{"framework":{"name":"Microsoft.NETCore.App","version":"8.0.0"}}}')
    subprocess.run([stage / "dotnet", stage / "Test.dll"], cwd=stage, check=True)

    package = stage / "sensors"
    package.mkdir()
    for name in ("THIRD-PARTY-NOTICES.txt", "LHM-LICENSE.txt", "dotnet-LICENSE.txt"):
        shutil.copyfile(cache / name, package / name)
    shutil.copyfile(HERE / "NOTICE.txt", package / "NOTICE.txt")
    with zipfile.ZipFile(cache / "hidsharp.nupkg") as archive:
        (package / "HidSharp-LICENSE.txt").write_bytes(archive.read("LICENSE.txt"))
    with zipfile.ZipFile(cache / "LibreHardwareMonitor.zip") as archive:
        for name in IBM["THERMAL_DLLS"]:
            (package / name).write_bytes(archive.read(name))
        (package / "AmadeusSensors.exe.config").write_bytes(archive.read("LibreHardwareMonitor.exe.config"))
    subprocess.run([*compiler, "/target:winexe", "/platform:x64", "/out:AmadeusSensors.exe",
                    "/r:LibreHardwareMonitorLib.dll", "/r:" + str(refs / "System.ServiceProcess.dll"),
                    HERE / "CpuFeed.cs", HERE / "Reading.cs", HERE / "AmadeusSensors.cs"],
                   cwd=package, check=True)
    shutil.copytree(package, output, dirs_exist_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    cache = Path(os.environ.get("AMADEUS_SENSOR_CACHE", Path.home() / ".cache/amadeus/sensors")).resolve()
    fetch(cache)
    with tempfile.TemporaryDirectory() as directory:
        build(Path(directory), cache, args.output)
