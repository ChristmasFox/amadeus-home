package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAMDSession(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 1, 2, 18, 4, 0, 0, time.Local)
	hardware := "\ufeffTIME STAMP,GPU HOTSPOT TEMP,GPU FAN,CPU TEMPERATURE,CPU POWER\nN/A,12,99,12,345\n2026-01-02 18:03:59.900,69,0,54,45.2\r\npartial"
	frames := "TIME STAMP,PROCESS,FPS,AVG FRAME TIME,99th% FPS,MICRO STUTTER\r\n2026-01-02 18:03:59.801,private.exe,144,6.94,116,0.12\r\n"
	for name, s := range map[string]string{"Hardware.20260102-180400.CSV": hardware, "FPS.Latency.20260102-180400.CSV": frames} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(s), 0600); err != nil {
			t.Fatal(err)
		}
	}
	out := values{}
	mergeAMD(dir, now, out)
	if rpm, ok := out["amd_gpu_fan_rpm"]; !ok || rpm != 0 || out["amd_gpu_hotspot_celsius"] != 69 || out["amd_cpu_temperature_celsius"] != 54 || out["amd_fps"] != 144 || out["amd_frame_time_ms"] != 6.94 || out["amd_fps_99"] != 116 || out["amd_log_state"] != 4 {
		t.Fatal(out)
	}
	var c cache
	c.publish("sensors", now, out)
	if strings.Contains(c.snapshot(now), "private") {
		t.Fatal("process name exposed")
	}
	out = values{}
	mergeAMD(dir, now.Add(12*time.Second), out)
	if out["amd_log_state"] != 3 || len(out) != 2 {
		t.Fatalf("expired readings: %v", out)
	}
}

func TestAMDInvalid(t *testing.T) {
	for _, s := range []string{
		"TIME STAMP,FPS\nN/A,122\n",
		"TIME STAMP,FPS\n2026-01-01 00:00:00.001,0\n",
		"TIME STAMP,CPU TEMPERATURE\n2026-01-01 00:00:00.001,NaN\n",
		"TIME STAMP,FPS\n2026-01-01 00:00:00.001,155",
		"TIME STAMP,PROCESS\n2026-01-01 00:00:00,private.exe\n",
	} {
		got, _ := parseAMD(strings.NewReader(s), int64(len(s)), time.UTC)
		if len(got) > 0 {
			t.Fatal(got)
		}
	}
}

func TestAMDLocalSample(t *testing.T) {
	path := os.Getenv("ANO_AMD_SAMPLE")
	if path == "" {
		t.Skip("no local sample")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	got, stamp := parseAMD(bytes.NewReader(b), int64(len(b)), time.Local)
	if len(got) == 0 || stamp.IsZero() {
		t.Fatal("missing readings")
	}
	t.Log("Parsed fields", len(got), "latest row", stamp.Format("15:04:05.000"))
	for _, key := range []string{"amd_cpu_temperature_celsius", "amd_gpu_hotspot_celsius", "amd_gpu_fan_rpm", "amd_gpu_memory_temperature_celsius", "amd_fps"} {
		if n, ok := got[key]; ok {
			t.Log(key, n)
		}
	}
}
