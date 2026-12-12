using System;
using System.Diagnostics;
using System.Globalization;
using System.IO.Pipes;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using Microsoft.Win32;
using LibreHardwareMonitor.Hardware;

internal sealed class CpuSensors : ServiceBase
{
    private readonly ManualResetEvent stop = new ManualResetEvent(false);
    private Thread worker;

    private CpuSensors()
    {
        ServiceName = "AmadeusCpuSensors";
        AutoLog = false;
        CanShutdown = true;
    }

    private static void Main()
    {
        ServiceBase.Run(new CpuSensors());
    }

    protected override void OnStart(string[] args)
    {
        worker = new Thread(Collect) { IsBackground = true };
        worker.Start();
    }

    protected override void OnStop()
    {
        stop.Set();
        worker?.Join(4000);
    }

    protected override void OnShutdown() => OnStop();

    private static bool HasDriver()
    {
        using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PawnIO"))
        {
            return Version.TryParse(k?.GetValue("DisplayVersion") as string, out _);
        }
    }

    private static float? Temperature(Computer computer)
    {
        var fields = new[] { "CPU Package", "Core (Tctl/Tdie)", "Core (Tdie)", "CPU Die (average)", "Core (Tctl)" };
        int rank = fields.Length;
        float? best = null;
        foreach (var cpu in computer.Hardware)
        {
            if (cpu.HardwareType != HardwareType.Cpu) continue;
            cpu.Update();
            foreach (var item in cpu.Sensors)
            {
                if (item.SensorType != SensorType.Temperature) continue;
                int i = Array.IndexOf(fields, item.Name);
                float? v = item.Value;
                if (i >= 0 && i < rank && v > 0 && v <= 150)
                {
                    best = v;
                    rank = i;
                }
            }
        }
        return best;
    }

    // No input or commands. Never give a pipe server a usable SYSTEM token.
    private static void Publish(int state, float? value, double cpu, long bytes)
    {
        using (var pipe = new NamedPipeClientStream(".", "AmadeusGameMetrics.Thermal.v3",
            PipeDirection.Out, PipeOptions.None, TokenImpersonationLevel.Anonymous))
        {
            pipe.Connect(600);
            var record = string.Format(CultureInfo.InvariantCulture, "{0} {1:F3} {2:F6} {3}\n",
                state, value ?? 0f, cpu, bytes);
            byte[] data = Encoding.ASCII.GetBytes(record);
            pipe.Write(data, 0, data.Length);
        }
    }

    private void Collect()
    {
        Computer computer = null;
        var clock = Stopwatch.StartNew();
        double last = 0;
        double ticks = 0;
        var retryAt = TimeSpan.Zero;
        int state = 0, misses = 0;
        try
        {
            using (var process = Process.GetCurrentProcess())
            {
                while (!stop.WaitOne(0))
                {
                    float? value = null;
                    try
                    {
                        if (computer != null || clock.Elapsed >= retryAt)
                        {
                            if (!HasDriver()) state = 1;
                            else
                            {
                                if (computer == null)
                                {
                                    computer = new Computer { IsCpuEnabled = true };
                                    computer.Open();
                                }
                                value = Temperature(computer);
                                state = value.HasValue ? 2 : 3;
                            }
                        }
                    }
                    catch (Exception) { state = 4; }
                    if (state == 2) misses = 0;
                    else if (clock.Elapsed >= retryAt && (state != 3 || ++misses >= 4))
                    {
                        try { computer?.Close(); } catch (Exception) { }
                        computer = null;
                        misses = 0;
                        retryAt = clock.Elapsed + TimeSpan.FromSeconds(state == 1 ? 10 : 30);
                    }
                    try
                    {
                        process.Refresh();
                        double seconds = clock.Elapsed.TotalSeconds;
                        double used = process.TotalProcessorTime.TotalSeconds;
                        double percent = last > 0 && seconds > last
                            ? (used - ticks) * 100 / (seconds - last) / Environment.ProcessorCount : 0;
                        ticks = used;
                        last = seconds;
                        Publish(state, value, Math.Max(0, Math.Min(100, percent)), process.WorkingSet64);
                    }
                    catch (Exception) { } // Main service starting or restarting.
                    stop.WaitOne(2000);
                }
            }
        }
        finally
        {
            try { computer?.Close(); } catch (Exception) { }
        }
    }
}
