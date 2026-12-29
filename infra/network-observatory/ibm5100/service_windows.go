package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

// The private target and the reference probe are supplied only at packaging.
var observer, reference string

const serviceName = "AmadeusGameMetrics"
const port = "19182"
const caption = "Amadeus Lab  /  IBM-5100"

type service struct{ host, ref netip.Addr }

func (s service) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending}
	listener, err := net.Listen("tcp4", ":"+port)
	if err != nil {
		return true, 1
	}
	ctx, cancel := context.WithCancel(context.Background())
	c := &cache{}
	finishedFrames := make(chan struct{})
	go collectFrames(ctx, c, finishedFrames)
	finishedHardware := make(chan struct{})
	defer func() { cancel(); <-finishedFrames; <-finishedHardware }()
	go func() { defer close(finishedHardware); hardware(ctx, c) }()
	go network(ctx, c, s.ref)
	go temperatures(ctx, c)
	server := &http.Server{Handler: handler(c, s.host), ReadTimeout: 3 * time.Second, WriteTimeout: 4 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 4096}
	defer server.Close()
	finished := make(chan error, 1)
	go func() { finished <- server.Serve(listener) }()
	current := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	changes <- current
	for {
		select {
		case err := <-finished:
			if !errors.Is(err, http.ErrServerClosed) {
				return true, 2
			}
			return false, 0
		case req, ok := <-requests:
			if !ok || req.Cmd == svc.Stop || req.Cmd == svc.Shutdown {
				changes <- svc.Status{State: svc.StopPending}
				return false, 0
			}
			if req.Cmd == svc.Interrogate {
				changes <- current
			}
		}
	}
}
func utf(s string) *uint16 { p, _ := windows.UTF16PtrFromString(s); return p }
func dialog(msg string, flags uint32) int32 {
	n, _ := windows.MessageBox(0, utf(msg), utf(caption), flags)
	return n
}
func main() {
	host, err := netip.ParseAddr(observer)
	ref, e := netip.ParseAddr(reference)
	if err != nil || e != nil || !host.Is4() || !host.IsPrivate() || !ref.Is4() || !ref.IsGlobalUnicast() || ref.IsPrivate() {
		fmt.Fprintln(os.Stderr, "Invalid packaging parameters")
		os.Exit(2)
	}
	if len(os.Args) == 2 && os.Args[1] == "service" {
		if err := svc.Run(serviceName, service{host, ref}); err != nil {
			os.Exit(1)
		}
		return
	}
	pc, _ := os.Hostname()
	quiet := len(os.Args) == 3 && os.Args[1] == "--apply" && os.Args[2] == "update-quiet"
	stop := len(os.Args) == 2 && os.Args[1] == "--stop-desktop"
	if !strings.EqualFold(pc, "IBM-5100") {
		if quiet || stop {
			os.Exit(2)
		}
		dialog("仅限在 IBM-5100 上运行。未作任何更改。", windows.MB_ICONERROR)
		return
	}
	if stop {
		stopDesktop()
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "desktop" {
		desktop()
		return
	}
	if err := setup(); err != nil {
		if quiet {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		dialog("操作未完成。\n"+err.Error(), windows.MB_ICONERROR)
		os.Exit(1)
	}
}
