package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"strings"
	"testing"
)

func TestRustHardwareBoundary(t *testing.T) {
	const baseline = `{"cpu_busy_percent":0.0,"memory_total_bytes":3000,"memory_used_bytes":1200,"memory_available_bytes":1800}`
	if _, ok := parseHardware([]byte(baseline)); !ok {
		t.Fatal("missing optional sensors must not block a sample")
	}
	sample := strings.TrimSuffix(baseline, "}") + `,"cpu_busiest_percent":93.5,"gpu_busy_percent":68,"gpu_temperature_celsius":35,"gpu_fan_rpm":1200,"gpu_memory_used_bytes":128,"gpu_memory_total_bytes":1024,"gpu_power_watts":60}`
	values, ok := parseHardware([]byte(sample))
	if !ok || values["gpu_busy_percent"] != 68 || values["gpu_power_watts"] != 60 {
		t.Fatal(values)
	}
	for _, extra := range []string{`"cpu_busy_percent":60`, `"gpu_fan_rpm":null`, `"gpu_fan_rpm":"400"`, `"network_send_bps":9`, `"game_id":1`, `"gpu_temperature_celsius":201`, `"collector_build":302`, `"gpu_busy_percent":101`, `"cpu_busiest_percent":-1`, `"gpu_power_watts":1e999`, `"path":1`} {
		if _, ok := parseHardware([]byte(strings.TrimSuffix(baseline, "}") + "," + extra + "}")); ok {
			t.Fatal(extra)
		}
	}
	for _, bad := range []string{baseline + "{}", baseline[:len(baseline)-1], "null", "[]", "{}", strings.Replace(baseline, "1800", "2000", 1), strings.Replace(baseline, `"cpu_busy_percent":0.0,`, "", 1)} {
		if _, ok := parseHardware([]byte(bad)); ok {
			t.Fatal(bad)
		}
	}
}

func TestThermalPower(t *testing.T) {
	for _, watts := range []string{"NaN", "-0.1", "1001", "+Inf", "42 5"} {
		if _, ok := parseThermal([]byte("2 54 0.2 1000 " + watts)); ok {
			t.Fatal(watts)
		}
	}
	data, ok := parseThermal([]byte("2 54 0.2 1000 48.5\n"))
	if !ok || data["cpu_power_watts"] != 48.5 || data["thermal_cpu_temperature_celsius"] != 54 {
		t.Fatal(data)
	}
	missing, ok := parseThermal([]byte("2 54 0.2 1000 0.000\n"))
	if _, present := missing["cpu_power_watts"]; !ok || present {
		t.Fatal(missing)
	}
}

func TestRustRequiredInNewBundle(t *testing.T) {
	for _, withRust := range []bool{false, true} {
		var b bytes.Buffer
		z := zip.NewWriter(&b)
		files := []string{pmExe, driverExe, cpuExe, cpuExe + ".config", "LibreHardwareMonitorLib.dll"}
		if withRust {
			files = append(files, rustExe)
		}
		for _, name := range files {
			if _, err := z.Create(name); err != nil {
				t.Fatal(err)
			}
		}
		if err := z.Close(); err != nil {
			t.Fatal(err)
		}
		_, err := componentFiles(b.Bytes(), fmt.Sprintf("%x", sha256.Sum256(b.Bytes())))
		if (err == nil) != withRust {
			t.Fatal(withRust, err)
		}
	}
}
