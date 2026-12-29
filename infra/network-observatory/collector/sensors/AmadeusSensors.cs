using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using LibreHardwareMonitor.Hardware;
using Microsoft.Win32;

internal static class AmadeusSensors
{
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll")]
    private static extern uint GetFileType(IntPtr handle);
    [DllImport("kernel32.dll")]
    private static extern bool WriteFile(IntPtr handle, byte[] data, int length, out int written, IntPtr overlapped);

    private static bool HasDriver()
    {
        using (var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PawnIO"))
            return Version.TryParse(key?.GetValue("DisplayVersion") as string, out _);
    }

    private static Reading Sample(Computer computer)
    {
        var reading = new Reading();
        foreach (IHardware hardware in computer.Hardware)
        {
            bool cpu = hardware.HardwareType == HardwareType.Cpu;
            if (!cpu && hardware.HardwareType != HardwareType.GpuNvidia && hardware.HardwareType != HardwareType.GpuAmd)
                continue;
            try
            {
                hardware.Update();
                float memory = 0, watts = 0;
                foreach (ISensor sensor in hardware.Sensors)
                {
                    if (!(sensor.Value is float value)) continue;
                    if (cpu)
                    {
                        if (sensor.SensorType == SensorType.Temperature) reading.Temperature(sensor.Name, value);
                        if (sensor.SensorType == SensorType.Power) reading.CpuPower(sensor.Name, value);
                    }
                    else if (sensor.SensorType == SensorType.SmallData && sensor.Name == "GPU Memory Total")
                        memory = value;
                    else if (sensor.SensorType == SensorType.Power && sensor.Name == "GPU Package")
                        watts = value;
                }
                if (!cpu) reading.Gpu(memory, watts);
            }
            catch (Exception)
            {
                // An unavailable sensor must not suppress the other devices.
            }
        }
        return reading;
    }

    private static int Main()
    {
        IntPtr output = GetStdHandle(-11);
        if (GetFileType(output) != 3) return 2;
        try
        {
            var computer = new Computer { IsGpuEnabled = true };
            try
            {
                computer.Open();
                try { computer.IsCpuEnabled = HasDriver(); }
                catch (Exception) { /* GPU-only mode when PawnIO access fails. */ }
                while (true)
                {
                    byte[] record = Encoding.ASCII.GetBytes(Sample(computer).ToString());
                    if (!WriteFile(output, record, record.Length, out int sent, IntPtr.Zero) || sent != record.Length)
                        return 0;
                    Thread.Sleep(2000);
                }
            }
            finally { computer.Close(); }
        }
        catch (Exception) { return 1; }
    }
}
