package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const pmSession = "AmadeusGameMetrics_GameFrames_v3"

var errComponent = errors.New("missing or unexpected component")

type capture struct {
	pid       uint32
	cmd       *exec.Cmd
	job, proc windows.Handle
	done      chan struct{}
	frames    frameWindow
	usage     overhead
}

func pmCommand(ctx context.Context, file string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, file, append([]string{"--session_name", pmSession}, args...)...)
	cmd.Dir = filepath.Dir(file)
	cmd.SysProcAttr = &windows.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW, HideWindow: true}
	return cmd
}

func startWorker(cmd *exec.Cmd) (io.ReadCloser, windows.Handle, windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, 0, 0, err
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		windows.CloseHandle(job)
		return nil, 0, 0, err
	}
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		windows.CloseHandle(job)
		return nil, 0, 0, err
	}
	if err = cmd.Start(); err != nil {
		pipe.Close()
		windows.CloseHandle(job)
		return nil, 0, 0, err
	}
	// This handle refers only to our child, never the game.
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err == nil {
		err = windows.AssignProcessToJobObject(job, handle)
	}
	if err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		pipe.Close()
		if handle != 0 {
			windows.CloseHandle(handle)
		}
		windows.CloseHandle(job)
		return nil, 0, 0, err
	}
	return pipe, job, handle, nil
}

func openCapture(pid uint32) (*capture, error) {
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	file := filepath.Join(filepath.Dir(self), componentDir, pmExe)
	if sum, err := fileHash(file); err != nil || fmt.Sprintf("%x", sum) != pmSHA {
		return nil, errComponent
	}
	cmd := pmCommand(context.Background(), file,
		"--process_id", strconv.FormatUint(uint64(pid), 10),
		"--v1_metrics", "--output_stdout", "--no_console_stats",
		"--no_track_input", "--no_track_gpu", "--no_track_display",
		"--stop_existing_session", "--terminate_on_proc_exit")
	pipe, job, handle, err := startWorker(cmd)
	if err != nil {
		return nil, err
	}
	c := &capture{pid: pid, cmd: cmd, job: job, proc: handle, done: make(chan struct{})}
	go func() {
		defer close(c.done)
		scan := bufio.NewScanner(pipe)
		scan.Buffer(make([]byte, 4096), 16384)
		var p pmParser
		for scan.Scan() {
			if chain, ms, ok := p.parse(strings.ReplaceAll(scan.Text(), "\x00", ""), pid); ok {
				c.frames.push(chain, ms, time.Now())
			}
		}
		if scan.Err() != nil {
			cmd.Process.Kill()
		}
		cmd.Wait()
	}()
	return c, nil
}

func (c *capture) release() {
	windows.CloseHandle(c.proc)
	windows.CloseHandle(c.job)
}

func (c *capture) stop() {
	defer c.release()
	select {
	case <-c.done:
		return
	default:
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	pmCommand(ctx, c.cmd.Path, "--terminate_existing_session").Run()
	select {
	case <-c.done:
	case <-time.After(1200 * time.Millisecond):
		c.cmd.Process.Kill()
		select {
		case <-c.done:
		case <-time.After(time.Second):
		}
	}
}

func collectFrames(ctx context.Context, c *cache, done chan<- struct{}) {
	defer close(done)
	var sources inputs
	go sources.listen(ctx, true)
	go sources.listen(ctx, false)
	var pm *capture
	defer func() {
		if pm != nil {
			pm.stop()
		}
	}()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var previous, previousSession uint32
	var previousGame uint16
	var last lastFrames
	var retry time.Time
	var failure float64
	for {
		now := time.Now()
		input := sources.read(now)
		pid, data := input.pid, input.data
		switched := pid != previous || input.session != previousSession || input.game != previousGame
		if switched {
			// A global driver reading at the focus boundary can still
			// belong to the previous foreground application.
			delete(data, "adlx_fps")
			retry = time.Time{}
			failure = 0
			if pm != nil {
				last.annotate(now, input)
				c.publish("frames", now, data)
				pm.stop()
				pm = nil
				// Stopping can take several seconds. Re-read the desktop
				// before the next publication, never mutate published data.
				previous, previousSession, previousGame = pid, input.session, input.game
				select {
				case <-ctx.Done():
					return
				case <-tick.C:
				}
				continue
			}
		}
		if pm != nil {
			select {
			case <-pm.done:
				pm.release()
				pm = nil
				failure = 3
				retry = now.Add(15 * time.Second)
			default:
			}
		}
		if pid != 0 {
			// A transient focus change must not start an ETW session.
			if pm == nil && !switched && !now.Before(retry) && ctx.Err() == nil {
				var err error
				pm, err = openCapture(pid)
				if err != nil {
					failure = 3
					if errors.Is(err, errComponent) {
						failure = 4
					}
					retry = now.Add(15 * time.Second)
				}
			}
			if pm != nil {
				pm.usage.process(pm.proc, "present", data)
				v := pm.frames.result(time.Now())
				if len(v) > 0 {
					data["present_state"] = 2
					for key, val := range v {
						data[key] = val
					}
				}
			} else if failure != 0 {
				data["present_state"] = failure
			}
		}
		last.annotate(now, input)
		c.publish("frames", now, data)
		previous, previousSession, previousGame = pid, input.session, input.game
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
