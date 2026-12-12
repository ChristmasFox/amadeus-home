package main

import (
	"bytes"
	"encoding/csv"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Only numeric columns leave the machine. No process, adapter, path or session identifiers.
type amdField struct {
	metric string
	limit  float64
	zero   bool
}

var amdColumns = map[string]amdField{
	"CPU TEMPERATURE":         {"amd_cpu_temperature_celsius", 150, false},
	"CPU TEMP":                {"amd_cpu_temperature_celsius", 150, false},
	"CPU 温度":                  {"amd_cpu_temperature_celsius", 150, false},
	"GPU HOTSPOT TEMP":        {"amd_gpu_hotspot_celsius", 150, false},
	"GPU HOTSPOT TEMPERATURE": {"amd_gpu_hotspot_celsius", 150, false},
	"GPU 热点温度":                {"amd_gpu_hotspot_celsius", 150, false},
	"GPU FAN":                 {"amd_gpu_fan_rpm", 30000, true},
	"GPU FAN SPEED":           {"amd_gpu_fan_rpm", 30000, true},
	"GPU 风扇":                  {"amd_gpu_fan_rpm", 30000, true},
	"GPU MEM TEMP":            {"amd_gpu_memory_temperature_celsius", 150, false},
	"GPU BRD PWR":             {"amd_gpu_board_watts", 2000, false},
	"CPU POWER":               {"amd_cpu_power_watts", 1500, false},
	"FPS":                     {"amd_fps", 5000, false},
	"FRAME RATE":              {"amd_fps", 5000, false},
	"帧率":                      {"amd_fps", 5000, false},
	"99TH% FPS":               {"amd_fps_99", 5000, false},
	"AVG FRAME TIME":          {"amd_frame_time_ms", 60000, false},
	"FRAME TIME":              {"amd_frame_time_ms", 60000, false},
	"平均帧时间":                   {"amd_frame_time_ms", 60000, false},
	"MICRO STUTTER":           {"amd_micro_stutter_percent", 100, true},
}

func parseAMD(f io.ReaderAt, length int64, loc *time.Location) (values, time.Time) {
	const limit = 32768
	first, err := csv.NewReader(io.NewSectionReader(f, 0, limit)).Read()
	if err != nil || len(first) < 2 || len(first) > 128 {
		return nil, time.Time{}
	}
	var stamp = -1
	for i, k := range first {
		first[i] = strings.TrimSpace(strings.ToUpper(strings.TrimPrefix(k, "\ufeff")))
		switch first[i] {
		case "TIME STAMP", "TIMESTAMP", "时间戳":
			stamp = i
		}
	}
	if stamp < 0 {
		return nil, time.Time{}
	}
	tail, err := io.ReadAll(io.NewSectionReader(f, max(0, length-limit), limit))
	if err != nil {
		return nil, time.Time{}
	}
	end := bytes.LastIndexByte(tail, '\n')
	for attempt := 0; attempt < 4 && end > 0; attempt++ {
		start := bytes.LastIndexByte(tail[:end], '\n') + 1
		row, err := csv.NewReader(bytes.NewReader(tail[start:end])).Read()
		end = start - 1
		if err != nil || len(row) != len(first) {
			continue
		}
		t, err := time.ParseInLocation("2006-01-02 15:04:05", strings.TrimSpace(row[stamp]), loc)
		if err != nil {
			continue
		} // Includes the driver's N/A session summary.
		data := values{}
		for i, name := range first {
			field, ok := amdColumns[name]
			if !ok {
				continue
			}
			n, err := strconv.ParseFloat(strings.TrimSpace(row[i]), 64)
			if err == nil && n >= 0 && n <= field.limit && (n > 0 || field.zero) {
				data[field.metric] = n
			}
		}
		if len(data) > 0 {
			return data, t
		}
	}
	return nil, time.Time{}
}

func mergeAMD(dir string, now time.Time, out values) {
	out["amd_log_state"] = 0
	if !filepath.IsAbs(dir) {
		return
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return
	}
	defer root.Close()
	listing, err := root.Open(".")
	if err != nil {
		return
	}
	defer listing.Close()
	files, err := listing.ReadDir(2048)
	if err != nil && err != io.EOF {
		return
	}
	out["amd_log_state"] = 1
	names := [3]string{}
	for _, f := range files {
		name := strings.ToUpper(f.Name())
		if !f.Type().IsRegular() || !strings.HasSuffix(name, ".CSV") {
			continue
		}
		var group int
		switch {
		case strings.HasPrefix(name, "HARDWARE."):
			group = 0
		case strings.HasPrefix(name, "FPS.LATENCY."):
			group = 1
		case strings.HasPrefix(name, "PERFORMANCEMETRICSLOG"):
			group = 2
		default:
			continue
		}
		if name > strings.ToUpper(names[group]) {
			names[group] = f.Name()
		}
	}
	var newest time.Time
	for _, name := range names {
		if name == "" {
			continue
		}
		if out["amd_log_state"] == 1 {
			out["amd_log_state"] = 2
		}
		f, err := root.Open(name)
		if err != nil {
			continue
		}
		stat, err := f.Stat()
		if err != nil || !stat.Mode().IsRegular() {
			f.Close()
			continue
		}
		data, t := parseAMD(f, stat.Size(), now.Location())
		f.Close()
		if t.IsZero() || t.After(now.Add(2*time.Second)) {
			continue
		}
		if t.After(newest) {
			newest = t
		}
		if now.Sub(t) > 10*time.Second {
			if out["amd_log_state"] != 4 {
				out["amd_log_state"] = 3
			}
			continue
		}
		out["amd_log_state"] = 4
		for k, v := range data {
			out[k] = v
		}
	}
	if !newest.IsZero() {
		out["amd_log_timestamp_seconds"] = float64(newest.Unix())
	}
}
