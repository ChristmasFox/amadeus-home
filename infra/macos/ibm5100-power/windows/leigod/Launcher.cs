using System;
using System.Diagnostics;
using System.IO;

// Task Scheduler starts this GUI binary. The Link engine receives its inputs via
// the same environment and stdin contract as the collector, without a console.
static class Launcher {
    static int Main() {
        try {
            var dir = AppDomain.CurrentDomain.BaseDirectory;
            var request = File.ReadAllLines(Path.Combine(dir, "request"));
            var shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            var info = new ProcessStartInfo(shell, "-NoProfile -NonInteractive -Mta -File control.ps1") {
                WorkingDirectory = dir, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            info.EnvironmentVariables["AMADEUS_BOOST_EXE"] = request[0];
            info.EnvironmentVariables["AMADEUS_BOOST_APP"] = request[1];
            info.EnvironmentVariables["AMADEUS_BOOST_MODE"] = request[2];
            info.EnvironmentVariables["AMADEUS_BOOST_RESULTS"] = request[3];
            using (var proc = Process.Start(info)) {
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                using (var source = File.OpenRead(Path.Combine(dir, "Window.cs")))
                    source.CopyTo(proc.StandardInput.BaseStream);
                proc.StandardInput.Close();
                if (proc.WaitForExit(32000)) return proc.ExitCode;
                proc.Kill();
                proc.WaitForExit(1000);
            }
        } catch (Exception) { }
        return 1;
    }
}
