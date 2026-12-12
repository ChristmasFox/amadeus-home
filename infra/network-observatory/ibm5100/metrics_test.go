package main

import (
	"bytes"
	"fmt"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestGPU(t *testing.T) {
	m := engines(values{
		"pid_10_luid_0x00000000_0x0000001a_phys_0_eng_0_engtype_3D":   31,
		"pid_12_luid_0x00000000_0x0000001a_phys_0_eng_0_engtype_3D":   54,
		"pid_11_luid_0x00000000_0x0000001a_phys_0_eng_1_engtype_Copy": 41,
		"pid_88_luid_0x00000000_0x0000001b_phys_0_eng_1_engtype_3D":   106,
		"bad": 456,
	})
	if len(m) != 2 || m[26] != 85 || m[27] != 100 {
		t.Fatal(m)
	}
}
func TestNetworkWindow(t *testing.T) {
	var w pingWindow
	var v values
	for _, ms := range []float64{0, 2, 1, -1, 500} {
		v = w.record("gateway", ms, ms >= 0)
	}
	if v["probe_loss_percent{target=\"gateway\"}"] != 20 || v["probe_jitter_ms{target=\"gateway\"}"] != 1.5 {
		t.Fatal(v)
	}
	for i := 0; i < 30; i++ {
		v = w.record("gateway", 0, false)
	}
	if _, ok := v["probe_rtt_ms{target=\"gateway\"}"]; ok || v["probe_loss_percent{target=\"gateway\"}"] != 100 {
		t.Fatal(v)
	}
}
func TestSensors(t *testing.T) {
	now := time.Now()
	data := ",/amdcpu/0/temperature/1,/gpu-amd/0/temperature/1,/gpu-amd/0/temperature/2,/gpu-amd/0/load/0,/board/temperature/0\r\nTime,\"Core (Tctl/Tdie)\",\"GPU Core\",\"GPU Hot Spot\",\"GPU Core\",\"CPU Package\"\r\n"
	line := fmt.Sprintf("%s,58.25,71,80.5,76,110\r\n", now.Format("01/02/2006 15:04:05"))
	data += strings.Repeat(line, 3000) + "incomplete"
	f := bytes.NewReader([]byte(data))
	v := sensorData(f, f.Size(), now)
	if v["cpu_temperature_celsius"] != 58.25 || v["sensor_gpu_celsius"] != 71 || v["gpu_hotspot_celsius"] != 80.5 || v["sensor_gpu_busy_percent"] != 76 {
		t.Fatal(v)
	}
	if sensorData(f, f.Size(), now.Add(11*time.Second)) != nil {
		t.Error("stale log exposed")
	}
	if sensorData(bytes.NewReader([]byte("bad")), 3, now) != nil {
		t.Error("invalid log exposed")
	}
}
func TestServe(t *testing.T) {
	var c cache
	c.publish("hardware", time.Now(), values{"cpu_busy_percent": 45.3})
	c.publish("sensors", time.Now().Add(-time.Minute), values{"cpu_temperature_celsius": 75})
	allow := netip.AddrFrom4([4]byte{10, 0, 0, 2})
	h := handler(&c, allow)
	for _, tc := range []struct {
		ip   string
		url  string
		code int
	}{
		{allow.String(), "/metrics", 200}, {allow.Next().String(), "/metrics", 403}, {allow.String(), "/", 404}, {allow.String(), "/metrics?x=y", 404}, {netip.IPv6Loopback().String(), "/metrics", 200},
	} {
		req := httptest.NewRequest("GET", tc.url, nil)
		req.RemoteAddr = netip.AddrPortFrom(netip.MustParseAddr(tc.ip), 5555).String()
		req.Header.Set("X-Forwarded-For", allow.String())
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.code || strings.Contains(w.Body.String(), "temperature") || strings.Contains(w.Body.String(), "cpu_busy_percent 45.3") != (tc.code == 200) {
			t.Fatal(w.Code, tc, w.Body)
		}
	}
}

func TestChooseAMD(t *testing.T) {
	now := time.Now()
	data := ",/gpu-amd/0/smalldata/2,/gpu-amd/0/temperature/0,/gpu-amd/1/smalldata/2,/gpu-amd/1/temperature/7,/gpu-amd/1/fan/0\nTime,GPU Memory Total,GPU Core,GPU Memory Total,GPU Hot Spot,GPU Fan\n"
	data += now.Format("01/02/2006 15:04:05") + ",512,42,16384,78,1050\n"
	v := sensorData(strings.NewReader(data), int64(len(data)), now)
	if _, ok := v["sensor_gpu_celsius"]; ok || v["gpu_hotspot_celsius"] != 78 || v["sensor_gpu_memory_total_bytes"] != (16<<30) || v["sensor_gpu_fan_rpm"] != 1050 {
		t.Fatal(v)
	}
}
