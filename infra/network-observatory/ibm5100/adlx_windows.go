package main

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// AMD's public x64 C ABI. These slots are common to ADLX 1.4, 1.5 and
// 2.0 (SDK/Include/ISystem.h and IPerformanceMonitoring.h). Never load a
// third-party copy from the install directory or use tuning interfaces.
var (
	adlxDLL         = windows.NewLazySystemDLL("amdadlx64.dll")
	queryVersion    = adlxDLL.NewProc("ADLXQueryFullVersion")
	initializeADLX2 = adlxDLL.NewProc("ADLXInitialize2")
	initializeADLX  = adlxDLL.NewProc("ADLXInitialize")
	terminateADLX   = adlxDLL.NewProc("ADLXTerminate")
)

const (
	releaseSlot          = 1
	systemGPUs           = 1
	systemMonitoring     = 9
	listBegin            = 5
	listEnd              = 6
	listGPU              = 11
	deviceType           = 5
	deviceVRAM           = 11
	performanceGPU       = 18
	performanceFPS       = 20
	performanceSupported = 21
	gpuMemoryTemp        = 15
	gpuHotspot           = 8
	gpuBoardPower        = 10
	gpuFan               = 11
	supportsFan          = 10
	fpsTime              = 3
	fpsValue             = 4
	orphan               = 11
)

type adlxInterface struct{ methods *[23]uintptr }

func (p *adlxInterface) direct(slot int) uint32 {
	r, _, _ := syscall.SyscallN(p.methods[slot], uintptr(unsafe.Pointer(p)))
	return uint32(r)
}
func (p *adlxInterface) release() {
	if p != nil {
		p.direct(releaseSlot)
	}
}

func adlxRead[T any](p *adlxInterface, slot int) (T, uint32) {
	var out T
	r, _, _ := syscall.SyscallN(p.methods[slot], uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&out)))
	return out, uint32(r)
}
func adlxForGPU(p *adlxInterface, slot int, gpu *adlxInterface) (*adlxInterface, uint32) {
	var out *adlxInterface
	r, _, _ := syscall.SyscallN(p.methods[slot], uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(gpu)), uintptr(unsafe.Pointer(&out)))
	if uint32(r) != 0 {
		return nil, uint32(r)
	}
	return out, 0
}

// IPerformanceMonitoring2.h exposes VRAM junction temperature through
// IADLXGPUMetrics1. Query the extension before using its additional slot.
func memoryTemperature(p *adlxInterface, out values) {
	var ext *adlxInterface
	rc, _, _ := syscall.SyscallN(p.methods[2], uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(utf("IADLXGPUMetrics1"))), uintptr(unsafe.Pointer(&ext)))
	if uint32(rc) != 0 || ext == nil {
		return
	}
	defer ext.release()
	if n, rc := adlxRead[float64](ext, gpuMemoryTemp); rc == 0 && n > 0 && n <= 150 {
		out["adlx_gpu_memory_temperature_celsius"] = n
	}
}

func selectGPU(list *adlxInterface) *adlxInterface {
	var selected *adlxInterface
	var best uint64
	begin, end := list.direct(listBegin), list.direct(listEnd)
	if end > 32 {
		return nil
	}
	for i := begin; i < end; i++ {
		var item *adlxInterface
		r, _, _ := syscall.SyscallN(list.methods[listGPU], uintptr(unsafe.Pointer(list)), uintptr(i), uintptr(unsafe.Pointer(&item)))
		if uint32(r) != 0 || item == nil {
			continue
		}
		size, _ := adlxRead[uint32](item, deviceVRAM)
		kind, _ := adlxRead[uint32](item, deviceType)
		score := uint64(size)
		if kind == 2 {
			score += 1 << 32
		}
		if selected == nil || score > best {
			selected.release()
			selected, best = item, score
		} else {
			item.release()
		}
	}
	return selected
}

type adlxReader struct {
	gpu, monitor            *adlxInterface
	initialized, canReadFan bool
	state                   float64
	result                  uint32
	retry                   time.Time
	lastFPS                 int64
	changed                 time.Time
	failures                int
}

func (a *adlxReader) close() {
	if a.initialized {
		a.gpu.release()
		a.monitor.release()
		terminateADLX.Call()
	}
	*a = adlxReader{}
}

func (a *adlxReader) open() float64 {
	if queryVersion.Find() != nil || (initializeADLX2.Find() != nil && initializeADLX.Find() != nil) || terminateADLX.Find() != nil {
		return 0
	}
	var version uint64
	r, _, _ := queryVersion.Call(uintptr(unsafe.Pointer(&version)))
	major, minor := version>>48, (version>>32)&0xffff
	if uint32(r) != 0 || major < 1 || major > 2 || (major == 1 && minor < 4) {
		return 2
	}
	var system *adlxInterface
	if initializeADLX2.Find() == nil {
		var mapping uintptr
		r, _, _ = initializeADLX2.Call(uintptr(version), uintptr(unsafe.Pointer(&system)), uintptr(unsafe.Pointer(&mapping)))
	} else {
		r, _, _ = initializeADLX.Call(uintptr(version), uintptr(unsafe.Pointer(&system)))
	}
	a.result = uint32(r)
	if uint32(r) > 2 || system == nil {
		return 3
	}
	a.initialized = true
	monitor, code := adlxRead[*adlxInterface](system, systemMonitoring)
	a.result = code
	if code != 0 || monitor == nil {
		return 5
	}
	a.monitor = monitor
	list, code := adlxRead[*adlxInterface](system, systemGPUs)
	if code != 0 || list == nil {
		return 4
	}
	defer list.release()
	a.gpu = selectGPU(list)
	if a.gpu == nil {
		return 4
	}
	if support, _ := adlxForGPU(monitor, performanceSupported, a.gpu); support != nil {
		yes, err := adlxRead[uint8](support, supportsFan)
		a.canReadFan = err == 0 && yes != 0
		support.release()
	}
	return 1
}

func (a *adlxReader) reset(state float64, now time.Time) {
	result := a.result
	a.close()
	a.result = result
	a.state = state
	a.retry = now.Add(30 * time.Second)
}
func (a *adlxReader) sample(now time.Time, out values) {
	if !a.initialized && !now.Before(a.retry) {
		state := a.open()
		if state != 1 {
			a.reset(state, now)
		} else {
			a.state = 1
		}
	}
	out["adlx_state"] = a.state
	if a.result > 0 && a.result <= 32 {
		out["adlx_result"] = float64(a.result)
	}
	if !a.initialized {
		return
	}
	metrics, code := adlxForGPU(a.monitor, performanceGPU, a.gpu)
	if metrics != nil {
		a.failures = 0
		memoryTemperature(metrics, out)
		if n, rc := adlxRead[float64](metrics, gpuHotspot); rc == 0 && n > 0 && n <= 150 {
			out["adlx_gpu_hotspot_celsius"] = n
		}
		if n, rc := adlxRead[float64](metrics, gpuBoardPower); rc == 0 && n > 0 && n < 2000 {
			out["adlx_gpu_board_watts"] = n
		}
		if n, rc := adlxRead[int32](metrics, gpuFan); rc == 0 && (n > 0 || (n == 0 && a.canReadFan)) && n < 30000 {
			out["adlx_gpu_fan_rpm"] = float64(n)
		}
		metrics.release()
	} else {
		a.failures++
		if code == orphan || a.failures >= 8 {
			a.reset(3, now)
			out["adlx_state"] = 3
			return
		}
	}
	// AMD exposes an application-agnostic, sampled FPS value. Never infer
	// frame times from it, or keep the last game value indefinitely.
	frames, rc := adlxRead[*adlxInterface](a.monitor, performanceFPS)
	if rc == orphan {
		a.reset(3, now)
		out["adlx_state"] = 3
		return
	}
	if rc != 0 || frames == nil {
		return
	}
	defer frames.release()
	stamp, ts := adlxRead[int64](frames, fpsTime)
	n, code := adlxRead[int32](frames, fpsValue)
	if code != 0 || n <= 0 || n > 5000 {
		return
	}
	if ts == 0 && stamp > 0 {
		if stamp != a.lastFPS {
			a.changed = now
			a.lastFPS = stamp
		}
		if now.Sub(a.changed) > 4*time.Second {
			return
		}
	}
	out["adlx_fps"] = float64(n)
}

func temperatures(ctx context.Context, c *cache) {
	dir := filepath.Join(os.Getenv("ProgramFiles"), "LibreHardwareMonitor")
	amdDir := ""
	if root, err := windows.KnownFolderPath(windows.FOLDERID_PublicDocuments, 0); err == nil && filepath.VolumeName(root) != "" && len(filepath.VolumeName(root)) == 2 {
		amdDir = filepath.Join(root, "IBM-5100")
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		now := time.Now()
		data := latestSensors(dir, now)
		if data == nil {
			data = values{}
		}
		mergeAMD(amdDir, now, data)
		c.publish("sensors", now, data)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
