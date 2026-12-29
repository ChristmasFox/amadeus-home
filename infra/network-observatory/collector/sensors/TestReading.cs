using System;
using System.Globalization;

internal static class TestReading
{
    private static void Check(Reading reading, string expected)
    {
        if (reading.ToString() != expected) throw new Exception(reading.ToString());
    }

    private static void Main()
    {
        CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("fr-FR");
        var amd = new Reading();
        amd.Temperature("Core (Tctl)", 49);
        amd.Temperature("Core (Tctl/Tdie)", 50.5f);
        amd.CpuPower("Package", 20.5f);
        amd.Gpu(512, 12);
        amd.Gpu(12288, 105);
        Check(amd, "50.500 20.500 105.000\n");

        var desktop = new Reading();
        var packed = amd.Pack(int.MaxValue - 500);
        desktop.Merge(packed, int.MinValue + 6000);
        Check(desktop, "0.000 0.000 0.000\n");
        desktop.Gpu(12288, 52);
        desktop.Merge(packed, int.MinValue + 100);
        Check(desktop, "50.500 20.500 52.000\n");
        desktop.Merge(0, 0);
        Check(desktop, "50.500 20.500 52.000\n");

        var intel = new Reading();
        intel.Temperature("CPU Package", 54);
        intel.CpuPower("CPU Package", 45);
        intel.CpuPower("CPU Cores", 18);
        intel.Gpu(8192, 111);
        Check(intel, "54.000 45.000 111.000\n");
        intel.Gpu(8192, 112);
        Check(intel, "54.000 45.000 0.000\n");

        var missing = new Reading();
        missing.Temperature("CPU Package", float.NaN);
        missing.CpuPower("Package", float.PositiveInfinity);
        missing.Gpu(512, 50);
        missing.Gpu(16384, 0);
        Check(missing, "0.000 0.000 0.000\n");
    }
}
