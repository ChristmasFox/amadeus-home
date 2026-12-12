package main

import (
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var processMemory = kernel.NewProc("K32GetProcessMemoryInfo")

type overhead struct {
	cpuTime uint64
	when    time.Time
	start   time.Time
}

func fileTicks(f windows.Filetime) uint64 {
	return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime)
}

func (p *overhead) measure(out values) {
	out["collector_build"] = buildNumber
	out["collector_uptime_seconds"] = float64(time.Since(p.start) / time.Second)
	p.process(windows.CurrentProcess(), "collector", out)
}

func (p *overhead) process(proc windows.Handle, prefix string, out values) {
	now := time.Now()

	var creation, exit, sys, user windows.Filetime
	if windows.GetProcessTimes(proc, &creation, &exit, &sys, &user) == nil {
		total := fileTicks(sys) + fileTicks(user)
		if elapsed := now.Sub(p.when); !p.when.IsZero() && elapsed > 0 && elapsed <= 5*time.Second && total >= p.cpuTime {
			out[prefix+"_cpu_percent"] = min(100, 100*float64(total-p.cpuTime)/1e7/elapsed.Seconds()/float64(runtime.NumCPU()))
		}
		p.cpuTime, p.when = total, now
	}
	// Native PROCESS_MEMORY_COUNTERS, including the two DWORDs at the start.
	var m struct {
		size, faults     uint32
		peak, workingSet uintptr
		quota            [6]uintptr
	}
	m.size = uint32(unsafe.Sizeof(m))
	if ok, _, _ := processMemory.Call(uintptr(proc), uintptr(unsafe.Pointer(&m)), uintptr(m.size)); ok != 0 {
		out[prefix+"_working_set_bytes"] = float64(m.workingSet)
	}
}
