package main

import (
	"math"
	"testing"
	"time"
)

func TestPresentMon(t *testing.T) {
	var p pmParser
	header := "Application,ProcessID,SwapChainAddress,Runtime,SyncInterval,PresentFlags,Dropped,TimeInSeconds,msInPresentAPI,msBetweenPresents"
	if _, _, ok := p.parse(header, 42); ok || !p.ready {
		t.Fatal("header")
	}
	for _, invalid := range []string{"game,43,0x12,DXGI,0,0,0,1,1,8", "game,42,0x12,DXGI,0,0,0,1,1,NaN", "game,42,0x12,DXGI,0,0,0,1,1,0", "bad"} {
		if _, _, ok := p.parse(invalid, 42); ok {
			t.Fatal(invalid)
		}
	}
	id, ms, ok := p.parse("game,42,0x12,DXGI,0,0,0,1,1,8", 42)
	if !ok || id != 18 || ms != 8 {
		t.Fatal(id, ms, ok)
	}
	var window frameWindow
	now := time.Now()
	for i := 0; i < 99; i++ {
		window.push(id, ms, now.Add(time.Duration(i-100)*8*time.Millisecond))
	}
	window.push(id, 50, now)
	for i := 0; i < 10; i++ {
		window.push(3, 4, now)
	}
	v := window.result(now)
	if math.Abs(v["present_fps"]-100000.0/842) > 0.001 || v["present_low_fps"] != 20 || v["present_frame_p99_ms"] != 8 {
		t.Fatal(v)
	}
	if len(window.result(now.Add(3*time.Second))) > 0 {
		t.Fatal("stale FPS")
	}
	window.result(now.Add(11 * time.Second))
	if len(window.chains) != 0 {
		t.Fatal("chain leak")
	}
}
func TestGameSelection(t *testing.T) {
	if isGameWindow("Explorer.exe", true, true) || isGameWindow("chrome.exe", true, false) || isGameWindow("notepad.exe", false, false) || !isGameWindow("TslGame.exe", false, false) || !isGameWindow("OtherGame.exe", true, false) || !isGameWindow("Windowed.exe", false, true) {
		t.Fatal("selection")
	}
}
