package main

import (
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const buildNumber = 302

// Check what the installed service actually exports. An open TCP port, an
// existing registry value or a running SCM entry alone does not prove a sensor.
type localStatus map[string]float64

func readStatus(url string) localStatus {
	client := http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(url)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32769))
	if err != nil || len(raw) > 32768 || len(raw) == 0 || raw[len(raw)-1] != '\n' {
		return nil
	}
	s := localStatus{}
	for _, row := range strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n") {
		key, number, ok := strings.Cut(row, " ")
		if !ok || !strings.HasPrefix(key, "ibm5100_") {
			return nil
		}
		key = strings.TrimPrefix(key, "ibm5100_")
		n, err := strconv.ParseFloat(number, 64)
		if _, seen := s[key]; seen || err != nil || n < 0 || math.IsInf(n, 0) || math.IsNaN(n) {
			return nil
		}
		s[key] = n
	}
	return s
}

func (s localStatus) hardwareOK() bool {
	cpu, cpuOK := s["cpu_busy_percent"]
	return cpuOK && cpu <= 100 && s["memory_used_bytes"] > 0
}

func (s localStatus) ready(driverInstalled bool) bool {
	_, adlx := s["adlx_state"]
	_, frames := s["present_state"]
	thermal := s["thermal_state"]
	return s.hardwareOK() && s["collector_build"] == buildNumber && s["desktop_connected"] == 1 &&
		frames && adlx && s["adlx_state"] != 6 && thermal != 0 && !(thermal == 1 && driverInstalled)
}

func (s localStatus) state(name string, names ...string) string {
	v, ok := s[name]
	if !ok || v < 0 || v >= float64(len(names)) || math.Trunc(v) != v {
		return "暂无状态"
	}
	return names[int(v)]
}

func (s localStatus) report(driverInstalled bool) string {
	if !s.hardwareOK() {
		return "主服务未返回有效的 CPU 和内存读数。"
	}
	if s["collector_build"] != buildNumber {
		return "主服务有数据，版本与当前安装包不一致。"
	}
	rows := []string{"主服务　CPU 和内存自检通过"}
	if temp := s["gpu_temperature_celsius"]; temp > 0 && temp <= 150 {
		rows = append(rows, fmt.Sprintf("GPU 核心　%.1f °C", temp))
	} else {
		rows = append(rows, "GPU 核心　暂无温度读数")
	}
	thermal := s.state("thermal_state", "未连接", "等待安装 PawnIO", "正在读取", "未找到支持的温度传感器", "读取失败，稍后自动重试")
	if s["thermal_state"] == 1 && driverInstalled {
		thermal = "已检测到驱动，等待服务识别"
	}
	if temp := s["thermal_cpu_temperature_celsius"]; s["thermal_state"] == 2 && temp > 0 && temp <= 150 {
		thermal = fmt.Sprintf("%.1f °C", temp)
	}
	rows = append(rows, "CPU 温度服务　"+thermal)
	if s["desktop_connected"] != 1 {
		return strings.Join(append(rows, "登录助手　未连接。请检查当前账号的启动项。"), "\n")
	}
	adlx := s.state("adlx_state", "未发现", "已连接", "版本不支持", "初始化失败", "未找到显卡", "接口不可用", "等待驱动")
	if n := s["adlx_result"]; n > 0 && n <= 32 {
		adlx += fmt.Sprintf("（返回码 %.0f）", n)
	}
	frames := s.state("present_state", "无前台游戏", "正在获取画面", "采集中", "启动失败，自动重试", "组件校验失败", "未登录")
	if fps := s["present_fps"]; s["present_state"] == 2 && fps > 0 && fps <= 10000 {
		frames = fmt.Sprintf("%.1f FPS", fps)
	}
	if fps := s["paused_fps"]; s["present_state"] == 0 && fps > 0 {
		frames = fmt.Sprintf("已暂停，上次 %.1f FPS（%.0f 秒前）", fps, s["paused_age_seconds"])
	}
	for _, key := range []string{"game_id", "paused_game_id"} {
		if id, ok := s[key]; ok {
			name := "未识别"
			if item, known := games[uint16(id)]; known {
				name = item.Title
			}
			frames = name + "　" + frames
			break
		}
	}
	return strings.Join(append(rows, "登录助手　在线", "AMD ADLX　"+adlx, "PresentMon　"+frames), "\n")
}
