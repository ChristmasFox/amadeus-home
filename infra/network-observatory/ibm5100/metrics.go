package main

import (
	"fmt"
	"math"
	"net"
	"net/http"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Only fixed metric names and fixed labels can cross the LAN. In particular,
// PID, adapter names, addresses and LUIDs are discarded on the PC.
type values map[string]float64
type sample struct {
	time time.Time
	data values
}
type cache struct {
	mu     sync.RWMutex
	latest map[string]sample
}

func (c *cache) publish(group string, now time.Time, data values) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.latest == nil {
		c.latest = make(map[string]sample)
	}
	c.latest[group] = sample{now, data}
}
func (c *cache) snapshot(now time.Time) string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	rows := []string{}
	for group, s := range c.latest {
		if now.Sub(s.time) > 8*time.Second {
			continue
		}
		if len(s.data) > 0 && group != "local" && group != "frames" {
			rows = append(rows, fmt.Sprintf("ibm5100_sample_timestamp_seconds{source=%q} %d\n", group, s.time.Unix()))
		}
		for k, v := range s.data {
			if v >= 0 && !math.IsInf(v, 0) && !math.IsNaN(v) {
				rows = append(rows, "ibm5100_"+k+" "+strconv.FormatFloat(v, 'f', -1, 64)+"\n")
			}
		}
	}
	sort.Strings(rows)
	return strings.Join(rows, "")
}
func handler(c *cache, allow netip.Addr) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ip, _, err := net.SplitHostPort(r.RemoteAddr)
		addr, parseErr := netip.ParseAddr(ip)
		if err != nil || parseErr != nil || (!addr.IsLoopback() && addr.Unmap() != allow) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.Method != "GET" || r.URL.Path != "/metrics" || r.URL.RawQuery != "" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprint(w, c.snapshot(time.Now()))
	})
}

// Group process counters by physical engine. Summing independent engines
// would overstate GPU saturation. A LUID is meaningful only for this boot.
func adapter(instance string) (uint64, bool) {
	_, rest, ok := strings.Cut(strings.ToLower(instance), "luid_0x")
	if !ok {
		return 0, false
	}
	hi, rest, ok := strings.Cut(rest, "_0x")
	if !ok {
		return 0, false
	}
	lo, _, _ := strings.Cut(rest, "_")
	h, e := strconv.ParseUint(hi, 16, 32)
	l, f := strconv.ParseUint(lo, 16, 32)
	return h<<32 | l, e == nil && f == nil
}
func engines(points values) map[uint64]float64 {
	grouped := map[uint64]map[string]float64{}
	for key, n := range points {
		id, ok := adapter(key)
		_, rest, present := strings.Cut(strings.ToLower(key), "_phys_")
		group, _, valid := strings.Cut(rest, "_engtype_")
		if !ok || !present || !valid || !strings.Contains(group, "_eng_") || n < 0 || math.IsNaN(n) {
			continue
		}
		if grouped[id] == nil {
			grouped[id] = map[string]float64{}
		}
		grouped[id][group] += n
	}
	maxByGPU := map[uint64]float64{}
	for id, items := range grouped {
		for _, n := range items {
			maxByGPU[id] = min(100, max(maxByGPU[id], n))
		}
	}
	return maxByGPU
}

type reading struct {
	value float64
	ok    bool
}
type pingWindow struct{ observations []reading }

func (w *pingWindow) record(target string, ms float64, ok bool) values {
	w.observations = append(w.observations, reading{ms, ok})
	if len(w.observations) > 30 {
		w.observations = w.observations[1:]
	}
	key := func(name string) string { return fmt.Sprintf("probe_%s{target=%q}", name, target) }
	out := values{key("success"): 0, key("samples"): float64(len(w.observations))}
	if ok {
		out[key("success")] = 1
		out[key("rtt_ms")] = ms
	}
	var lost, pairs int
	var diffs float64
	for i, v := range w.observations {
		if !v.ok {
			lost++
			continue
		}
		if i > 0 && w.observations[i-1].ok {
			diffs += math.Abs(v.value - w.observations[i-1].value)
			pairs++
		}
	}
	if len(w.observations) >= 5 {
		out[key("loss_percent")] = float64(lost) * 100 / float64(len(w.observations))
	}
	if pairs > 0 {
		out[key("jitter_ms")] = diffs / float64(pairs)
	}
	return out
}
