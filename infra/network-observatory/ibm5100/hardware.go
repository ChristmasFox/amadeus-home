package main

import (
	"bytes"
	"encoding/json"
	"io"
)

var hardwareLimits = map[string]float64{
	"cpu_busy_percent": 100, "cpu_busiest_percent": 100,
	"memory_total_bytes": 1 << 46, "memory_used_bytes": 1 << 46, "memory_available_bytes": 1 << 46,
	"gpu_busy_percent": 100, "gpu_memory_used_bytes": 1 << 42, "gpu_memory_total_bytes": 1 << 42,
	"gpu_temperature_celsius": 150, "gpu_fan_rpm": 30000, "gpu_power_watts": 3000,
}

func parseHardware(line []byte) (values, bool) {
	decoder := json.NewDecoder(bytes.NewReader(line))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return nil, false
	}
	data := values{}
	for decoder.More() {
		token, err := decoder.Token()
		key, ok := token.(string)
		limit, known := hardwareLimits[key]
		_, seen := data[key]
		if err != nil || !ok || !known || seen {
			return nil, false
		}
		token, err = decoder.Token()
		n, ok := token.(float64)
		if err != nil || !ok || !inRange(n, limit) {
			return nil, false
		}
		data[key] = n
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim('}') {
		return nil, false
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, false
	}
	_, hasCPU := data["cpu_busy_percent"]
	available, hasAvailable := data["memory_available_bytes"]
	used, hasUsed := data["memory_used_bytes"]
	if !hasCPU || !hasAvailable || !hasUsed || used == 0 || available+used != data["memory_total_bytes"] {
		return nil, false
	}
	return data, true
}
