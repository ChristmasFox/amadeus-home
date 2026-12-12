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

// Optional LibreHardwareMonitor 0.9.6 CSV. Only the two headers and the
// newest complete record are needed, even after a long session.
func sensorData(f io.ReaderAt, length int64, now time.Time) values {
	const maxBlock = 65536
	header := csv.NewReader(io.NewSectionReader(f, 0, maxBlock))
	header.LazyQuotes = true
	ids, err := header.Read()
	if err != nil {
		return nil
	}
	names, err := header.Read()
	if err != nil || len(names) != len(ids) {
		return nil
	}
	tail, err := io.ReadAll(io.NewSectionReader(f, max(0, length-maxBlock), maxBlock))
	if err != nil {
		return nil
	}
	last := bytes.LastIndexByte(tail, '\n')
	if last < 0 {
		return nil
	}
	data := tail[bytes.LastIndexByte(tail[:last], '\n')+1 : last]
	row, err := csv.NewReader(bytes.NewReader(data)).Read()
	if err != nil || len(row) != len(ids) {
		return nil
	}
	// The official logger uses the invariant-culture general date/time format.
	t, err := time.ParseInLocation("01/02/2006 15:04:05", row[0], now.Location())
	if err != nil || now.Sub(t) > 10*time.Second || now.Sub(t) < -2*time.Second {
		return nil
	}
	out := values{}
	adapters := map[string]values{}
	var keys []string
	for i, id := range ids {
		n, err := strconv.ParseFloat(row[i], 64)
		if err != nil || !(n >= 0 && n <= 1048576) {
			continue
		}
		temp := strings.Contains(id, "/temperature/") && n > 0 && n <= 150
		if strings.Contains(id, "cpu/") && temp {
			switch names[i] {
			case "CPU Package", "Core (Tctl/Tdie)", "Core (Tdie)", "CPU Die (average)":
				out["cpu_temperature_celsius"] = n
			case "Core (Tctl)":
				if _, ok := out["cpu_temperature_celsius"]; !ok {
					out["cpu_temperature_celsius"] = n
				}
			}
		}
		if !strings.HasPrefix(id, "/gpu-amd/") {
			continue
		}
		gpu, _, ok := strings.Cut(strings.TrimPrefix(id, "/gpu-amd/"), "/")
		if !ok || gpu == "" {
			continue
		}
		if adapters[gpu] == nil {
			adapters[gpu] = values{}
			keys = append(keys, gpu)
		}
		v := adapters[gpu]
		switch {
		case temp && names[i] == "GPU Hot Spot":
			v["gpu_hotspot_celsius"] = n
		case temp && names[i] == "GPU Core":
			v["sensor_gpu_celsius"] = n
		case strings.Contains(id, "/load/") && names[i] == "GPU Core" && n <= 100:
			v["sensor_gpu_busy_percent"] = n
		case strings.Contains(id, "/fan/") && names[i] == "GPU Fan" && n < 30000:
			v["sensor_gpu_fan_rpm"] = n
		case strings.Contains(id, "/smalldata/") && names[i] == "GPU Memory Total" && n > 0:
			v["sensor_gpu_memory_total_bytes"] = n * 1048576
		case strings.Contains(id, "/smalldata/") && names[i] == "GPU Memory Used":
			v["sensor_gpu_memory_used_bytes"] = n * 1048576
		}
	}
	// Never combine the hotspot of one adapter with a different GPU's core.
	var selected values
	for _, key := range keys {
		v := adapters[key]
		if len(v) > 0 && (selected == nil || v["sensor_gpu_memory_total_bytes"] > selected["sensor_gpu_memory_total_bytes"]) {
			selected = v
		}
	}
	for k, v := range selected {
		out[k] = v
	}
	return out
}

func latestSensors(dir string, now time.Time) values {
	paths, _ := filepath.Glob(filepath.Join(dir, "LibreHardwareMonitorLog-*.csv"))
	var latest string
	var mtime time.Time
	for _, path := range paths {
		fi, err := os.Lstat(path)
		if err == nil && fi.Mode().IsRegular() && fi.ModTime().After(mtime) {
			mtime, latest = fi.ModTime(), path
		}
	}
	if latest == "" || now.Sub(mtime) > 10*time.Second {
		return nil
	}
	f, err := os.Open(latest)
	if err != nil {
		return nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil
	}
	return sensorData(f, info.Size(), now)
}
