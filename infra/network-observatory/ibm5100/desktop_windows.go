package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

const stopDesktopEvent = "Local\\AmadeusGameMetrics.Desktop.Stop.v3"

var (
	userDLL           = windows.NewLazySystemDLL("user32.dll")
	foregroundWindow  = userDLL.NewProc("GetForegroundWindow")
	windowPID         = userDLL.NewProc("GetWindowThreadProcessId")
	clientRect        = userDLL.NewProc("GetClientRect")
	monitorFromWindow = userDLL.NewProc("MonitorFromWindow")
	monitorInfo       = userDLL.NewProc("GetMonitorInfoW")
)

func coversMonitor(hwnd uintptr) bool {
	var client windows.Rect
	mon, _, _ := monitorFromWindow.Call(hwnd, 2)
	if mon == 0 {
		return false
	}
	var info struct {
		size         uint32
		screen, work windows.Rect
		flags        uint32
	}
	info.size = uint32(unsafe.Sizeof(info))
	if rc, _, _ := monitorInfo.Call(mon, uintptr(unsafe.Pointer(&info))); rc == 0 {
		return false
	}
	if rc, _, _ := clientRect.Call(hwnd, uintptr(unsafe.Pointer(&client))); rc == 0 {
		return false
	}
	w, h := info.screen.Right-info.screen.Left, info.screen.Bottom-info.screen.Top
	return w > 0 && h > 0 && client.Right >= w-3 && client.Bottom >= h-3
}

// Resolve only the foreground executable name from a process list. No game
// handle, window title, command line, input or memory is requested.
func processName(pid uint32) string {
	handle, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(handle)
	var item windows.ProcessEntry32
	item.Size = uint32(unsafe.Sizeof(item))
	for err = windows.Process32First(handle, &item); err == nil; err = windows.Process32Next(handle, &item) {
		if item.ProcessID == pid {
			return strings.ToLower(windows.UTF16ToString(item.ExeFile[:]))
		}
	}
	return ""
}

func gameRules() map[string]bool {
	rules := map[string]bool{}
	root, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil {
		return rules
	}
	path := filepath.Join(root, serviceName, "games.txt")
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > 16384 {
		return rules
	}
	f, err := os.Open(path)
	if err != nil {
		return rules
	}
	defer f.Close()
	reader := bufio.NewScanner(io.LimitReader(f, 16384))
	for reader.Scan() {
		name := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(reader.Text(), "\ufeff")))
		allow := !strings.HasPrefix(name, "-")
		name = strings.TrimSpace(strings.TrimPrefix(name, "-"))
		if !strings.HasPrefix(name, "#") && filepath.Base(name) == name && strings.HasSuffix(name, ".exe") {
			rules[name] = allow
		}
	}
	return rules
}

type focus struct {
	pid       uint32
	name      string
	refreshed time.Time
	rules     map[string]bool
}

func (f *focus) current(now time.Time) uint32 {
	hwnd, _, _ := foregroundWindow.Call()
	if hwnd == 0 {
		return 0
	}
	var pid uint32
	windowPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid < 8 || pid == uint32(os.Getpid()) {
		return 0
	}
	if pid != f.pid || f.name == "" || now.Sub(f.refreshed) >= 5*time.Second {
		f.pid, f.name, f.refreshed = pid, processName(pid), now
		f.rules = gameRules()
	}
	listed, found := f.rules[f.name]
	if found && !listed {
		return 0
	}
	if !isGameWindow(f.name, coversMonitor(hwnd), listed) {
		return 0
	}
	return pid
}

func sendDesktop(pkt desktopSample) {
	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer cancel()
	conn, err := winio.DialPipeAccess(ctx, desktopPipe, windows.FILE_GENERIC_READ|windows.FILE_WRITE_DATA)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(350 * time.Millisecond))
	if json.NewEncoder(conn).Encode(pkt) == nil {
		var ignored [1]byte
		conn.Read(ignored[:]) // wait for server close, no commands
	}
}

func stopDesktop() {
	event, err := windows.OpenEvent(windows.EVENT_MODIFY_STATE, false, utf(stopDesktopEvent))
	if err == nil {
		windows.SetEvent(event)
		windows.CloseHandle(event)
	}
}

// A slow display driver must not block the foreground or pipe heartbeat.
func desktopADLX(ctx context.Context, data *atomic.Pointer[sample], done chan<- struct{}) {
	defer close(done)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var a adlxReader
	defer a.close()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		v := values{}
		now := time.Now()
		a.sample(now, v)
		data.Store(&sample{now, v})
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func desktop() {
	if windows.GetCurrentProcessToken().IsElevated() {
		return
	}
	event, err := windows.CreateEvent(nil, 1, 0, utf(stopDesktopEvent))
	if event != 0 {
		defer windows.CloseHandle(event)
	}
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) || err != nil {
		return
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	userDLL.NewProc("SetProcessDPIAware").Call()
	var fg focus
	var self overhead
	ctx, cancel := context.WithCancel(context.Background())
	var driver atomic.Pointer[sample]
	done := make(chan struct{})
	go desktopADLX(ctx, &driver, done)
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}()
	for {
		now := time.Now()
		pid := fg.current(now)
		pkt := desktopSample{PID: pid, Game: gameID(pid, fg.name), Data: values{}}
		pkt.Data["adlx_state"] = 6
		if snapshot := driver.Load(); snapshot != nil && now.Sub(snapshot.time) <= 3*time.Second {
			for k, v := range snapshot.data {
				pkt.Data[k] = v
			}
		}
		self.process(windows.CurrentProcess(), "desktop", pkt.Data)
		sendDesktop(pkt)
		wait := max(100*time.Millisecond, time.Second-time.Since(now))
		if rc, _ := windows.WaitForSingleObject(event, uint32(wait/time.Millisecond)); rc != uint32(windows.WAIT_TIMEOUT) {
			return
		}
	}
}
