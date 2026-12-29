package main

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

var kernel = windows.NewLazySystemDLL("kernel32.dll")
var rustSHA string

func streamHardware(ctx context.Context, c *cache, self *overhead) {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	file := filepath.Join(filepath.Dir(exe), componentDir, rustExe)
	if sum, err := fileHash(file); err != nil || fmt.Sprintf("%x", sum) != rustSHA {
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	cmd := exec.CommandContext(ctx, file, "--ibm-stream")
	cmd.Dir = filepath.Dir(file)
	cmd.SysProcAttr = &windows.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW, HideWindow: true}
	pipe, job, proc, err := startWorker(cmd)
	if err != nil {
		cancel()
		return
	}
	defer windows.CloseHandle(proc)
	defer windows.CloseHandle(job)
	defer cmd.Wait()
	defer cancel()
	defer pipe.Close()
	watchdog := time.AfterFunc(8*time.Second, cancel)
	defer watchdog.Stop()
	scan := bufio.NewScanner(pipe)
	scan.Buffer(make([]byte, 2048), 2048)
	var child overhead
	for scan.Scan() {
		data, ok := parseHardware(scan.Bytes())
		if !ok {
			return
		}
		watchdog.Reset(8 * time.Second)
		self.measure(data)
		usage := values{}
		child.process(proc, "collector", usage)
		for key, n := range usage {
			data[key] += n
		}
		c.publish("hardware", time.Now(), data)
	}
}

func hardware(ctx context.Context, c *cache) {
	self := overhead{start: time.Now()}
	for ctx.Err() == nil {
		streamHardware(ctx, c, &self)
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
}
