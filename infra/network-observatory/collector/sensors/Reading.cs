using System;
using System.Globalization;

internal sealed class Reading
{
    private static readonly string[] TemperatureNames =
        { "CPU Package", "Core (Tctl/Tdie)", "Core (Tdie)", "CPU Die (average)", "Core (Tctl)" };
    private int rank = TemperatureNames.Length;
    private float temperature;
    private float cpuPower;
    private float gpuPower;
    private float capacity = -1;

    internal void Temperature(string name, float value)
    {
        int i = Array.IndexOf(TemperatureNames, name);
        if (i >= 0 && i < rank && value > 0 && value <= 150)
        {
            temperature = value;
            rank = i;
        }
    }

    internal void CpuPower(string name, float value)
    {
        if ((name == "Package" || name == "CPU Package") && value > 0 && value <= 1000)
            cpuPower = value;
    }

    internal void Gpu(float dedicatedMiB, float watts)
    {
        if (dedicatedMiB > capacity)
        {
            capacity = dedicatedMiB;
            gpuPower = watts > 0 && watts <= 2000 ? watts : 0;
        }
        else if (dedicatedMiB == capacity)
        {
            // No way to correlate tied adapters to a WDDM LUID.
            gpuPower = 0;
        }
    }

    public override string ToString() => string.Format(CultureInfo.InvariantCulture,
        "{0:F3} {1:F3} {2:F3}\n", temperature, cpuPower, gpuPower);
}
