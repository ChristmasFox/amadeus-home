using System;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Threading;
using LibreHardwareMonitor.Hardware;

internal sealed class CpuFeed : ServiceBase
{
    private const string Name = @"Global\AmadeusCollector.Cpu.v1";
    private readonly ManualResetEvent stop = new ManualResetEvent(false);
    private Thread worker;

    internal CpuFeed() { ServiceName = "AmadeusCollectorCpu"; AutoLog = false; }

    protected override void OnStart(string[] args)
    {
        worker = new Thread(() =>
        {
            try { Publish(stop); }
            catch (Exception) { ExitCode = 1; Stop(); }
        }) { IsBackground = true };
        worker.Start();
    }

    protected override void OnStop()
    {
        stop.Set();
        if (worker != Thread.CurrentThread) worker?.Join(5000);
    }

    private static MemoryMappedFileSecurity Access()
    {
        var acl = new MemoryMappedFileSecurity();
        foreach (var sid in new[] { WellKnownSidType.LocalSystemSid, WellKnownSidType.BuiltinAdministratorsSid })
            acl.AddAccessRule(new AccessRule<MemoryMappedFileRights>(new SecurityIdentifier(sid, null),
                MemoryMappedFileRights.FullControl, AccessControlType.Allow));
        acl.AddAccessRule(new AccessRule<MemoryMappedFileRights>(
            new SecurityIdentifier(WellKnownSidType.InteractiveSid, null),
            MemoryMappedFileRights.Read, AccessControlType.Allow));
        return acl;
    }

    internal static void Publish(WaitHandle quit)
    {
        using (var file = MemoryMappedFile.CreateNew(Name, 8, MemoryMappedFileAccess.ReadWrite,
            MemoryMappedFileOptions.None, Access(), HandleInheritability.None))
        using (var view = file.CreateViewAccessor())
        {
            var cpu = new Computer { IsCpuEnabled = true };
            try
            {
                cpu.Open();
                do
                {
                    var reading = AmadeusSensors.Sample(cpu);
                    view.Write(0, reading.Pack(Environment.TickCount));
                } while (!quit.WaitOne(2000));
            }
            finally { cpu.Close(); }
        }
    }

    internal static void Read(Reading reading)
    {
        try
        {
            using (var file = MemoryMappedFile.OpenExisting(Name, MemoryMappedFileRights.Read))
            using (var view = file.CreateViewAccessor(0, 8, MemoryMappedFileAccess.Read))
                reading.Merge(view.ReadInt64(0), Environment.TickCount);
        }
        catch (FileNotFoundException) { }
        catch (UnauthorizedAccessException) { }
        catch (IOException) { }
    }
}
