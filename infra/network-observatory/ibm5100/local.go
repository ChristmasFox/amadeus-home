package main

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"
)

// No client-supplied field name or label is copied into the exporter.
type desktopSample struct {
	PID  uint32
	Game uint16
	Data values
}

func inRange(n, limit float64) bool {
	return n >= 0 && n <= limit && !math.IsNaN(n)
}

func parseDesktop(raw []byte) (desktopSample, bool) {
	var pkt desktopSample
	if len(raw) > 1024 || json.Unmarshal(raw, &pkt) != nil || pkt.Data == nil || pkt.PID > 0 && pkt.PID < 8 {
		return desktopSample{}, false
	}
	if _, ok := pkt.Data["adlx_state"]; !ok {
		return desktopSample{}, false
	}
	if _, known := games[pkt.Game]; pkt.Game != 0 && (!known || pkt.PID == 0) {
		return desktopSample{}, false
	}
	for key, v := range pkt.Data {
		switch key {
		case "adlx_state":
			if !inRange(v, 6) || math.Trunc(v) != v {
				return desktopSample{}, false
			}
		case "desktop_cpu_percent":
			if !inRange(v, 100) {
				return desktopSample{}, false
			}
		case "desktop_working_set_bytes":
			if !inRange(v, 1<<40) {
				return desktopSample{}, false
			}
		case "adlx_result":
			if !inRange(v, 32) || math.Trunc(v) != v {
				return desktopSample{}, false
			}
		case "adlx_gpu_hotspot_celsius", "adlx_gpu_memory_temperature_celsius":
			if !inRange(v, 150) || v == 0 {
				return desktopSample{}, false
			}
		case "adlx_gpu_board_watts":
			if !inRange(v, 2000) || v == 0 {
				return desktopSample{}, false
			}
		case "adlx_gpu_fan_rpm":
			if !inRange(v, 30000) {
				return desktopSample{}, false
			}
		case "adlx_fps":
			if !inRange(v, 5000) || v == 0 {
				return desktopSample{}, false
			}
		default:
			return desktopSample{}, false
		}
	}
	if pkt.PID == 0 {
		delete(pkt.Data, "adlx_fps")
	}
	return pkt, true
}

func parseThermal(raw []byte) (values, bool) {
	fields := strings.Fields(string(raw))
	if len(fields) != 4 && len(fields) != 5 {
		return nil, false
	}
	state, a := strconv.Atoi(fields[0])
	t, b := strconv.ParseFloat(fields[1], 64)
	cpu, c := strconv.ParseFloat(fields[2], 64)
	bytes, d := strconv.ParseUint(fields[3], 10, 40)
	if a != nil || b != nil || c != nil || d != nil || state < 1 || state > 4 ||
		!inRange(cpu, 100) || !inRange(t, 150) || (state == 2) != (t > 0) {
		return nil, false
	}
	v := values{"thermal_state": float64(state), "thermal_cpu_percent": cpu, "thermal_working_set_bytes": float64(bytes)}
	if len(fields) == 5 {
		watts, err := strconv.ParseFloat(fields[4], 64)
		if err != nil || !inRange(watts, 1000) {
			return nil, false
		}
		if watts > 0 {
			v["cpu_power_watts"] = watts
		}
	}
	if state == 2 {
		v["thermal_cpu_temperature_celsius"] = t
	}
	return v, true
}

type inputs struct {
	sync.Mutex
	desktop, thermal sample
	pid, session     uint32
	game             uint16
}

type localInput struct {
	pid, session uint32
	game         uint16
	online       bool
	data         values
}

// One snapshot for the foreground identity, driver readings and frame
// collector. The caller publishes all of them together under one lock.
func (s *inputs) read(now time.Time) localInput {
	s.Lock()
	defer s.Unlock()
	v := values{"desktop_connected": 0, "thermal_state": 0, "present_state": 5}
	input := localInput{data: v, online: now.Sub(s.desktop.time) < 3500*time.Millisecond}
	if input.online {
		input.pid, input.game, input.session = s.pid, s.game, s.session
		v["desktop_connected"] = 1
		v["present_state"] = 0
		if s.pid != 0 {
			v["present_state"] = 1
		}
		for k, n := range s.desktop.data {
			v[k] = n
		}
	}
	if now.Sub(s.thermal.time) < 6*time.Second {
		for k, n := range s.thermal.data {
			v[k] = n
		}
	}
	return input
}
