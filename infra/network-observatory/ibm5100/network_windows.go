package main

import (
	"context"
	"encoding/binary"
	"golang.org/x/sys/windows"
	"net/netip"
	"runtime"
	"time"
	"unsafe"
)

var (
	helper     = windows.NewLazySystemDLL("iphlpapi.dll")
	icmpCreate = helper.NewProc("IcmpCreateFile")
	icmpClose  = helper.NewProc("IcmpCloseHandle")
	icmpSend   = helper.NewProc("IcmpSendEcho")
)

func ping(ip netip.Addr) (float64, bool) {
	h, _, _ := icmpCreate.Call()
	if h == ^uintptr(0) || h == 0 {
		return 0, false
	}
	defer icmpClose.Call(h)
	addr := ip.As4()
	var payload [16]byte
	var buf [128]byte
	n, _, _ := icmpSend.Call(h, uintptr(binary.LittleEndian.Uint32(addr[:])), uintptr(unsafe.Pointer(&payload)), uintptr(len(payload)), 0, uintptr(unsafe.Pointer(&buf)), uintptr(len(buf)), 750)
	return float64(binary.LittleEndian.Uint32(buf[8:12])), n > 0 && binary.LittleEndian.Uint32(buf[4:8]) == 0
}

func gateway(ifIndex uint32) netip.Addr {
	size := uint32(16384)
	for size > 0 && size <= 1<<20 {
		buf := make([]byte, size)
		first := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0]))
		if err := windows.GetAdaptersAddresses(windows.AF_INET, windows.GAA_FLAG_INCLUDE_GATEWAYS, 0, first, &size); err == windows.ERROR_BUFFER_OVERFLOW {
			continue
		} else if err != nil {
			break
		}
		for a := first; a != nil; a = a.Next {
			if a.IfIndex != ifIndex {
				continue
			}
			for g := a.FirstGatewayAddress; g != nil; g = g.Next {
				if ip, ok := netip.AddrFromSlice(g.Address.IP().To4()); ok && ip.IsPrivate() {
					runtime.KeepAlive(buf)
					return ip
				}
			}
		}
		break
	}
	return netip.Addr{}
}

func network(ctx context.Context, c *cache, ref netip.Addr) {
	var index uint32
	var gw netip.Addr
	var prior windows.MibIfRow2
	var when time.Time
	var outside, lan pingWindow
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for i := 0; ; i++ {
		if i%10 == 0 || index == 0 {
			var current uint32
			if windows.GetBestInterfaceEx(&windows.SockaddrInet4{Addr: ref.As4()}, &current) != nil {
				current = 0
			}
			if current != index {
				prior = windows.MibIfRow2{}
				index = current
				outside = pingWindow{}
			}
			if next := gateway(index); next != gw {
				gw = next
				lan = pingWindow{}
			}
		}
		row := windows.MibIfRow2{InterfaceIndex: index}
		vals := values{}
		now := time.Now()
		if index != 0 && windows.GetIfEntry2Ex(windows.MibIfEntryNormal, &row) == nil && row.OperStatus == windows.IfOperStatusUp {
			gap := now.Sub(when).Seconds()
			if prior.InterfaceLuid == row.InterfaceLuid && !when.IsZero() && gap > 0 && gap <= 5 && row.InOctets >= prior.InOctets && row.OutOctets >= prior.OutOctets {
				vals["network_receive_bps"] = float64(row.InOctets-prior.InOctets) * 8 / gap
				vals["network_send_bps"] = float64(row.OutOctets-prior.OutOctets) * 8 / gap
			}
			vals["network_errors_total"] = float64(row.InErrors + row.OutErrors)
			vals["network_discards_total"] = float64(row.InDiscards + row.OutDiscards)
			prior, when = row, now
		}
		c.publish("network", now, vals)
		done := make(chan struct{})
		go func() {
			ms, ok := ping(ref)
			c.publish("internet", time.Now(), outside.record("internet", ms, ok))
			close(done)
		}()
		if gw.IsValid() {
			ms, ok := ping(gw)
			c.publish("gateway", time.Now(), lan.record("gateway", ms, ok))
		} else {
			c.publish("gateway", now, nil)
		}
		<-done
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
