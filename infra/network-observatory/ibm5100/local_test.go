package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

func TestDesktopBoundary(t *testing.T) {
	raw := []byte("{\"PID\":1152,\"Data\":{\"adlx_state\":1,\"adlx_fps\":210,\"adlx_gpu_fan_rpm\":0}}")
	p, ok := parseDesktop(raw)
	if !ok || p.PID != 1152 || p.Data["adlx_fps"] != 210 {
		t.Fatal(p)
	}
	idle, ok := parseDesktop(bytes.ReplaceAll(raw, []byte("1152"), []byte("0")))
	if _, leaked := idle.Data["adlx_fps"]; !ok || leaked {
		t.Fatal(idle)
	}
	for _, v := range []string{"{\"PID\":4,\"Data\":{\"adlx_state\":1}}", "{\"Data\":{\"adlx_state\":6.2}}", "{\"Data\":{\"adlx_state\":1,\"name\":42}}", "{\"Data\":{\"adlx_state\":1,\"adlx_fps\":99999}}", "{\"Data\":{\"adlx_state\":1,\"desktop_cpu_percent\":-1}}", "{}"} {
		if _, ok := parseDesktop([]byte(v)); ok {
			t.Fatal(v)
		}
	}
	thermal, ok := parseThermal([]byte("2 56.750 0.234 12000000\r\n"))
	if !ok || thermal["thermal_cpu_temperature_celsius"] != 56.75 {
		t.Fatal(thermal)
	}
	for _, v := range []string{"1 56 0 12", "2 0 0 12", "3 NaN 0 12", "2 67 +Inf 12", "bad", "2 70 3 42 extra", "2 44 4 -4"} {
		if _, ok := parseThermal([]byte(v)); ok {
			t.Fatal(v)
		}
	}
	var c cache
	now := time.Now()
	s := inputs{pid: p.PID, desktop: sample{now, p.Data}, thermal: sample{now, thermal}}
	current := s.read(now)
	if current.pid != 1152 || !current.online {
		t.Fatal(current)
	}
	current.data["present_state"], current.data["present_fps"] = 2, 153
	c.publish("frames", now, current.data)
	data := c.snapshot(now)
	if strings.Contains(data, "source=") || strings.Contains(data, "1152") || !strings.Contains(data, "adlx_fps 210\n") || !strings.Contains(data, "thermal_cpu_temperature_celsius 56.75\n") {
		t.Fatal(data)
	}
	at := now.Add(7 * time.Second)
	current = s.read(at)
	if current.pid != 0 || current.online {
		t.Fatal(current)
	}
	c.publish("frames", at, current.data)
	data = c.snapshot(at)
	if strings.Contains(data, "adlx_") || strings.Contains(data, "thermal_cpu_") || !strings.Contains(data, "thermal_state 0\n") {
		t.Fatal(data)
	}
}

func TestRejectTamperedComponents(t *testing.T) {
	for _, name := range []string{"../escape.dll", "..\\escape.dll", "file.dll:bad", "unknown.exe", "LibreHardwareMonitorLib.dll"} {
		var b bytes.Buffer
		z := zip.NewWriter(&b)
		for _, item := range []string{rustExe, pmExe, driverExe, cpuExe, cpuExe + ".config", "LibreHardwareMonitorLib.dll", name} {
			if _, err := z.Create(item); err != nil {
				t.Fatal(err)
			}
		}
		z.Close()
		if _, err := componentFiles(b.Bytes(), fmt.Sprintf("%x", sha256.Sum256(b.Bytes()))); err == nil {
			t.Fatalf("accepted %s", name)
		}
	}
	if _, err := componentFiles([]byte("bad"), ""); err == nil {
		t.Fatal("tampered archive")
	}
}

func TestBuiltComponents(t *testing.T) {
	file := os.Getenv("ANO_COMPONENT_SAMPLE")
	if file == "" {
		t.Skip("provide local test archive")
	}
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	files, err := componentFiles(b, fmt.Sprintf("%x", sha256.Sum256(b)))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err = extractComponents(dir, files); err != nil {
		t.Fatal(err)
	}
	for f, want := range map[string]string{pmExe: pmSHA, driverExe: driverSHA} {
		blob, err := os.ReadFile(dir + "/" + f)
		if err != nil || fmt.Sprintf("%x", sha256.Sum256(blob)) != want {
			t.Fatal(f, err)
		}
	}
}
