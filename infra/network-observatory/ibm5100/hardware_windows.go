package main

import (
	"context"
	"math"
	"runtime"
	"sort"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel       = windows.NewLazySystemDLL("kernel32.dll")
	systemTimes  = kernel.NewProc("GetSystemTimes")
	memoryStatus = kernel.NewProc("GlobalMemoryStatusEx")
	pdh          = windows.NewLazySystemDLL("pdh.dll")
	openQuery    = pdh.NewProc("PdhOpenQueryW")
	addCounter   = pdh.NewProc("PdhAddEnglishCounterW")
	collect      = pdh.NewProc("PdhCollectQueryData")
	getArray     = pdh.NewProc("PdhGetFormattedCounterArrayW")
	closeQuery   = pdh.NewProc("PdhCloseQuery")
	gdi          = windows.NewLazySystemDLL("gdi32.dll")
	openAdapter  = gdi.NewProc("D3DKMTOpenAdapterFromLuid")
	adapterInfo  = gdi.NewProc("D3DKMTQueryAdapterInfo")
	closeAdapter = gdi.NewProc("D3DKMTCloseAdapter")
)

type counterSet struct{ handle, core, engine, vram uintptr }

func counters() counterSet {
	var c counterSet
	if result, _, _ := openQuery.Call(0, 0, uintptr(unsafe.Pointer(&c.handle))); result != 0 {
		return c
	}
	// English counters also resolve on localized Windows installations.
	for dest, path := range map[*uintptr]string{
		&c.core:   "\\Processor Information(*)\\% Processor Time",
		&c.engine: "\\GPU Engine(*)\\Utilization Percentage",
		&c.vram:   "\\GPU Adapter Memory(*)\\Dedicated Usage",
	} {
		name, _ := windows.UTF16PtrFromString(path)
		addCounter.Call(c.handle, uintptr(unsafe.Pointer(name)), 0, uintptr(unsafe.Pointer(dest)))
	}
	collect.Call(c.handle)
	return c
}
func (c counterSet) close() {
	if c.handle != 0 {
		closeQuery.Call(c.handle)
	}
}

type counterItem struct {
	Name   *uint16
	Status uint32
	Value  float64
}

func counterArray(counter uintptr) values {
	if counter == 0 {
		return nil
	}
	const double = 0x200
	var size, count uint32
	getArray.Call(counter, double, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)), 0)
	if size == 0 || size > 8<<20 {
		return nil
	}
	buffer := make([]byte, size)
	result, _, _ := getArray.Call(counter, double, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)), uintptr(unsafe.Pointer(&buffer[0])))
	if result != 0 || uint64(count)*uint64(unsafe.Sizeof(counterItem{})) > uint64(len(buffer)) {
		return nil
	}
	out := values{}
	for _, item := range unsafe.Slice((*counterItem)(unsafe.Pointer(&buffer[0])), count) {
		if item.Name != nil && item.Status <= 1 && item.Value >= 0 && !math.IsInf(item.Value, 0) {
			out[windows.UTF16PtrToString(item.Name)] = item.Value
		}
	}
	runtime.KeepAlive(buffer)
	return out
}

// Windows SDK d3dkmthk.h, Win64 ABI. Read-only WDDM sensor queries.
// An unavailable temperature or zero capability stays absent.
type perfData struct {
	Index                                uint32
	MemHz, MaxHz, MaxOC, Bandwidth, PCIe uint64
	Fan, Power, Temperature              uint32
	Override                             uint8
}
type adapterQuery struct {
	Handle, Kind uint32
	Data         unsafe.Pointer
	Size         uint32
}

func gpuInfo(id uint64) values {
	out := values{}
	if openAdapter.Find() != nil || adapterInfo.Find() != nil || closeAdapter.Find() != nil {
		return out
	}
	a := struct {
		Luid   uint64
		Handle uint32
	}{Luid: id}
	if code, _, _ := openAdapter.Call(uintptr(unsafe.Pointer(&a))); code != 0 {
		return out
	}
	defer closeAdapter.Call(uintptr(unsafe.Pointer(&a.Handle)))
	query := func(kind uint32, data unsafe.Pointer, size uintptr) bool {
		q := adapterQuery{a.Handle, kind, data, uint32(size)}
		result, _, _ := adapterInfo.Call(uintptr(unsafe.Pointer(&q)))
		runtime.KeepAlive(q)
		return result == 0
	}
	var segment [3]uint64
	if query(3, unsafe.Pointer(&segment), unsafe.Sizeof(segment)) && segment[0] > 0 {
		out["gpu_memory_total_bytes"] = float64(segment[0])
	}
	var p perfData
	if query(62, unsafe.Pointer(&p), unsafe.Sizeof(p)) {
		if p.Temperature > 0 && p.Temperature < 1500 {
			out["gpu_temperature_celsius"] = float64(p.Temperature) / 10
		}
		if p.Fan > 0 && p.Fan < 30000 {
			out["gpu_fan_rpm"] = float64(p.Fan)
		}
	}
	return out
}

func (c counterSet) sample(out values) {
	if c.handle == 0 {
		return
	}
	if result, _, _ := collect.Call(c.handle); result != 0 {
		return
	}
	for name, n := range counterArray(c.core) {
		if !strings.Contains(name, "_") {
			out["cpu_busiest_percent"] = min(100, max(n, out["cpu_busiest_percent"]))
		}
	}
	busy := engines(counterArray(c.engine))
	used := map[uint64]float64{}
	for name, n := range counterArray(c.vram) {
		if id, ok := adapter(name); ok {
			used[id] += n
		}
	}
	var ids []uint64
	for id := range used {
		ids = append(ids, id)
	}
	for id := range busy {
		if _, ok := used[id]; !ok {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	// Keep the same discrete adapter when an integrated GPU becomes busy.
	best := -1.0
	var selected uint64
	var info values
	for _, id := range ids {
		sensors := gpuInfo(id)
		score := sensors["gpu_memory_total_bytes"]
		if score == 0 {
			score = used[id] * 0.000001
		}
		if score > best {
			selected, info, best = id, sensors, score
		}
	}
	if len(ids) > 0 {
		for k, v := range info {
			out[k] = v
		}
		if n, ok := busy[selected]; ok {
			out["gpu_busy_percent"] = n
		}
		if n, ok := used[selected]; ok {
			out["gpu_memory_used_bytes"] = n
		}
	}
}

type ticks struct{ idle, kernel, user uint64 }

func (prev *ticks) sample(out values) {
	var t ticks
	if ok, _, _ := systemTimes.Call(uintptr(unsafe.Pointer(&t.idle)), uintptr(unsafe.Pointer(&t.kernel)), uintptr(unsafe.Pointer(&t.user))); ok != 0 {
		total := (t.kernel - prev.kernel) + (t.user - prev.user)
		idle := t.idle - prev.idle
		if prev.kernel > 0 && total > 0 && idle <= total {
			out["cpu_busy_percent"] = 100 * float64(total-idle) / float64(total)
		}
		*prev = t
	}
	var m struct {
		Length, Load                                                              uint32
		Total, Available, CommitLimit, FreeCommit, Virtual, FreeVirtual, Extended uint64
	}
	m.Length = uint32(unsafe.Sizeof(m))
	if ok, _, _ := memoryStatus.Call(uintptr(unsafe.Pointer(&m))); ok != 0 && m.Total > 0 {
		out["memory_total_bytes"] = float64(m.Total)
		out["memory_used_bytes"] = float64(m.Total - m.Available)
		out["memory_available_bytes"] = float64(m.Available)
	}
}
func hardware(ctx context.Context, c *cache) {
	var prev ticks
	self := overhead{start: time.Now()}
	query := counters()
	defer func() { query.close() }()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	misses := 0
	for {
		vals := values{}
		prev.sample(vals)
		query.sample(vals)
		self.measure(vals)
		c.publish("hardware", time.Now(), vals)
		if _, ok := vals["gpu_busy_percent"]; !ok {
			misses++
		} else {
			misses = 0
		}
		if misses >= 30 {
			query.close()
			query = counters()
			misses = 0
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return
		}
	}
}
