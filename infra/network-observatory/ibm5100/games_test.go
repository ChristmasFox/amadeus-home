package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestGameCatalogAndPipe(t *testing.T) {
	if gameID(0, "tslgame.exe") != 0 || gameID(364, "TsLGamE.ExE") != 1 || gameID(364, "CS2.EXE") != 2 {
		t.Fatal("unexpected catalog match")
	}
	for _, file := range []string{"", "private.exe", "tslgame.exe.bak", "nottslgame.exe", "c:\\tslgame.exe", "chrome.exe"} {
		if gameID(364, file) != 0 {
			t.Fatal("must be unknown", file)
		}
	}
	for id, game := range games {
		for _, name := range game.Files {
			pkt := desktopSample{PID: 53761, Game: gameID(53761, name), Data: values{"adlx_state": 1}}
			payload, err := json.Marshal(pkt)
			got, ok := parseDesktop(payload)
			if err != nil || !ok || got.Game != id || strings.Contains(string(payload), name) || strings.Contains(string(payload), game.Title) {
				t.Fatal(id, got, err)
			}
		}
	}
	for _, bad := range []string{
		`{"PID":8,"Game":65535,"Data":{"adlx_state":1}}`,
		`{"PID":8,"Game":"tslgame.exe","Data":{"adlx_state":1}}`,
		`{"PID":8,"Game":1.5,"Data":{"adlx_state":1}}`,
		`{"PID":0,"Game":1,"Data":{"adlx_state":1}}`,
		`{"PID":8,"Data":{"game_id":1,"adlx_state":1}}`,
	} {
		if _, ok := parseDesktop([]byte(bad)); ok {
			t.Fatal("accepted invalid desktop data", bad)
		}
	}
}

func TestLastFramesIsolation(t *testing.T) {
	var last lastFrames
	now := time.Unix(1800000000, 0)
	observe := func(seconds int, session, pid uint32, id uint16, v values) values {
		last.annotate(now.Add(time.Duration(seconds)*time.Second), localInput{
			online: session != 0, pid: pid, game: id, session: session, data: v,
		})
		return v
	}
	idle := func(sec int) values { return observe(sec, 7, 0, 0, values{}) }
	active := func(sec int) values {
		return observe(sec, 7, 42424, 1, values{"present_state": 2, "present_fps": 150, "adlx_fps": 145,
			"present_low_fps": 80, "present_frame_time_ms": 6.67, "present_frame_p99_ms": 11.25})
	}
	if len(idle(0)) != 0 {
		t.Fatal("fabricated previous game")
	}
	if v := active(1); v["game_id"] != 1 || v["paused_fps"] != 0 {
		t.Fatal(v)
	}
	observe(2, 7, 42424, 1, values{"adlx_fps": 55})
	if v := idle(75); v["paused_fps"] != 150 || v["paused_game_id"] != 1 || v["paused_age_seconds"] != 74 ||
		v["paused_low_fps"] != 80 || v["paused_frame_p99_ms"] != 11.25 || v["paused_source"] != 1 || len(v) != 7 {
		t.Fatal(v)
	}
	if v := idle(3701); v["paused_age_seconds"] != 3700 {
		t.Fatal(v)
	}
	if v := observe(3702, 7, 10761, 2, values{"present_state": 1}); v["game_id"] != 2 || len(v) != 2 || len(idle(3703)) != 0 {
		t.Fatal("new foreground mixed with prior game", v)
	}
	observe(3704, 7, 10761, 2, values{"present_state": 1, "adlx_fps": 89})
	if v := idle(3705); v["paused_source"] != 2 || v["paused_game_id"] != 2 || v["paused_fps"] != 89 || len(v) != 4 {
		t.Fatal(v)
	}
	observe(3706, 7, 10761, 0, values{"present_state": 2, "present_fps": 95})
	if v := idle(3707); v["paused_game_id"] != 0 || v["paused_fps"] != 95 || len(v) != 4 {
		t.Fatal("unidentified process", v)
	}
	active(3708)
	if v := observe(3709, 8, 0, 0, values{}); len(v) != 0 {
		t.Fatal("console session changed", v)
	}
	active(3710)
	observe(3711, 0, 0, 0, values{})
	if v := idle(3712); len(v) != 0 {
		t.Fatal("desktop disconnected", v)
	}
}
