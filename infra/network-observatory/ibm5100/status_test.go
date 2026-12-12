package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestStatusFromLocalService(t *testing.T) {
	raw := "ibm5100_cpu_busy_percent 0\nibm5100_memory_used_bytes 100\nibm5100_gpu_temperature_celsius 51\n"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v2" {
			fmt.Fprint(w, raw)
			return
		}
		fmt.Fprint(w, raw, "ibm5100_collector_build ", buildNumber, "\nibm5100_thermal_state 1\nibm5100_desktop_connected 1\nibm5100_present_state 0\nibm5100_adlx_state 3\nibm5100_adlx_result 8\n")
	}))
	defer server.Close()
	v2 := readStatus(server.URL + "/v2")
	if !v2.hardwareOK() || v2.ready(false) || !strings.Contains(v2.report(false), "版本") {
		t.Fatal(v2)
	}
	s := readStatus(server.URL + "/v3")
	if !s.ready(false) || s.ready(true) {
		t.Fatal(s)
	}
	for _, msg := range []string{"等待安装 PawnIO", "无前台游戏", "51.0 °C", "返回码 8", "登录助手　在线"} {
		if !strings.Contains(s.report(false), msg) {
			t.Error(msg, s)
		}
	}
	s["thermal_state"] = 2
	s["thermal_cpu_temperature_celsius"] = 63.75
	s["adlx_state"] = 1
	delete(s, "adlx_result")
	s["present_state"] = 2
	s["present_fps"] = 154
	if !s.ready(true) || !strings.Contains(s.report(true), "63.8 °C") || !strings.Contains(s.report(true), "154.0 FPS") {
		t.Fatal(s)
	}
	s["present_state"], s["paused_game_id"], s["paused_fps"], s["paused_age_seconds"] = 0, 1, 142, 27
	if msg := s.report(true); !strings.Contains(msg, "PUBG · 绝地求生") || !strings.Contains(msg, "已暂停，上次 142.0 FPS（27 秒前）") || strings.Contains(msg, "154.0 FPS") {
		t.Fatal(msg)
	}
	s["desktop_connected"] = 0
	if s.ready(true) || strings.Contains(s.report(true), "154.0 FPS") || !strings.Contains(s.report(true), "未连接") {
		t.Fatal(s)
	}
}

func TestRejectInvalidStatus(t *testing.T) {
	var followed atomic.Bool
	unexpected := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { followed.Store(true) }))
	defer unexpected.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect":
			http.Redirect(w, r, unexpected.URL, http.StatusTemporaryRedirect)
		case "/error":
			http.Error(w, "not ready", http.StatusServiceUnavailable)
		case "/duplicate":
			fmt.Fprint(w, "ibm5100_cpu_busy_percent 2\nibm5100_cpu_busy_percent 4\n")
		case "/oversize":
			fmt.Fprint(w, strings.Repeat("ibm5100_metric 1\n", 2200))
		case "/garbage":
			fmt.Fprint(w, "ibm5100_cpu_busy_percent NaN\n")
		case "/wrong":
			fmt.Fprint(w, "other_cpu_busy_percent 3\n")
		}
	}))
	defer server.Close()
	for _, path := range []string{"/redirect", "/error", "/duplicate", "/oversize", "/garbage", "/wrong"} {
		if readStatus(server.URL+path) != nil {
			t.Fatal(path)
		}
	}
	if followed.Load() {
		t.Fatal("followed status redirect")
	}
}
