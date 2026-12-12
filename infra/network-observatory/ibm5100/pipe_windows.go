package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

const desktopPipe = "\\\\.\\pipe\\AmadeusGameMetrics.Desktop.v3"
const thermalPipe = "\\\\.\\pipe\\AmadeusGameMetrics.Thermal.v3"
const serviceACL = "D:P(A;;GA;;;LS)(A;;GA;;;SY)"

// Interactive users can write data and read attributes, but cannot create
// a second server instance (FILE_APPEND_DATA on a pipe).
const consoleACL = serviceACL + "(A;;0x12008B;;;IU)"

var clientSession = kernel.NewProc("GetNamedPipeClientSessionId")

func (s *inputs) receive(conn net.Conn, desktop bool) {
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(1200 * time.Millisecond))
	raw, err := bufio.NewReader(io.LimitReader(conn, 1024)).ReadBytes('\n')
	if err != nil {
		return
	}
	if desktop {
		h, ok := conn.(interface{ Fd() uintptr })
		if !ok {
			return
		}
		var session uint32
		okCode, _, _ := clientSession.Call(h.Fd(), uintptr(unsafe.Pointer(&session)))
		if okCode == 0 || session == 0 || session == 0xffffffff || session != windows.WTSGetActiveConsoleSessionId() {
			return
		}
		pkt, ok := parseDesktop(raw)
		if !ok {
			return
		}
		if pkt.PID != 0 {
			var target uint32
			// Protected games can deny cross-account process queries. Only the
			// local interactive session can supply a numeric ETW filter.
			if windows.ProcessIdToSessionId(pkt.PID, &target) == nil && target != session {
				pkt.PID, pkt.Game = 0, 0
				delete(pkt.Data, "adlx_fps")
			}
		}
		s.Lock()
		s.desktop = sample{time.Now(), pkt.Data}
		s.pid, s.game, s.session = pkt.PID, pkt.Game, session
		s.Unlock()
	} else if v, ok := parseThermal(raw); ok {
		s.Lock()
		s.thermal = sample{time.Now(), v}
		s.Unlock()
	}
}

func (s *inputs) listen(ctx context.Context, desktop bool) {
	name, acl := thermalPipe, serviceACL
	if desktop {
		name, acl = desktopPipe, consoleACL
	}
	for ctx.Err() == nil {
		listener, err := winio.ListenPipe(name, &winio.PipeConfig{SecurityDescriptor: acl, InputBufferSize: 2048, OutputBufferSize: 2048})
		if err == nil {
			stop := context.AfterFunc(ctx, func() { listener.Close() })
			for {
				conn, err := listener.Accept()
				if err != nil {
					break
				}
				s.receive(conn, desktop)
			}
			if stop() {
				listener.Close()
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(4 * time.Second):
		}
	}
}
