package main

import (
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// PresentMon v1 column names. The application column never leaves this parser.
// Statistics represent Present calls, which can differ from displayed frames.
type pmParser struct {
	ready                       bool
	pid, chain, interval, count int
}

func (p *pmParser) parse(line string, pid uint32) (uint64, float64, bool) {
	fields := strings.Split(strings.TrimSpace(strings.TrimPrefix(line, "\ufeff")), ",")
	if len(fields) < 4 {
		return 0, 0, false
	}
	if !p.ready {
		p.pid, p.chain, p.interval = -1, -1, -1
		for i, v := range fields {
			switch strings.ToLower(strings.Trim(v, " \"")) {
			case "processid":
				p.pid = i
			case "swapchainaddress":
				p.chain = i
			case "msbetweenpresents":
				p.interval = i
			}
		}
		p.count = len(fields)
		p.ready = p.pid >= 0 && p.chain >= 0 && p.interval >= 0
		return 0, 0, false
	}
	if len(fields) != p.count {
		return 0, 0, false
	}
	n, e := strconv.ParseUint(strings.TrimSpace(fields[p.pid]), 10, 32)
	if e != nil || uint32(n) != pid {
		return 0, 0, false
	}
	key := strings.TrimSpace(fields[p.chain])
	id, e := strconv.ParseUint(strings.TrimPrefix(strings.TrimPrefix(key, "0x"), "0X"), 16, 64)
	if e != nil {
		return 0, 0, false
	}
	ms, e := strconv.ParseFloat(strings.TrimSpace(fields[p.interval]), 64)
	return id, ms, e == nil && ms > 0 && ms < 60000
}

type present struct {
	when time.Time
	ms   float64
}
type frameWindow struct {
	sync.Mutex
	chains map[uint64][]present
}

func (w *frameWindow) push(id uint64, ms float64, when time.Time) {
	w.Lock()
	defer w.Unlock()
	if w.chains == nil {
		w.chains = make(map[uint64][]present)
	}
	data := w.chains[id]
	if data == nil && len(w.chains) >= 12 {
		return
	}
	if len(data) >= 16384 {
		data = data[1:]
	}
	w.chains[id] = append(data, present{when, ms})
}

func (w *frameWindow) result(now time.Time) values {
	w.Lock()
	defer w.Unlock()
	var main []present
	best := 0
	for id, chain := range w.chains {
		for len(chain) > 0 && now.Sub(chain[0].when) > 10*time.Second {
			chain = chain[1:]
		}
		if len(chain) == 0 {
			delete(w.chains, id)
			continue
		}
		w.chains[id] = chain
		n := 0
		for i := len(chain) - 1; i >= 0 && now.Sub(chain[i].when) <= 2*time.Second; i-- {
			n++
		}
		if n > best {
			best = n
			main = chain
		}
	}
	out := values{}
	if best < 2 || now.Sub(main[len(main)-1].when) > 2*time.Second {
		return out
	}
	var sum float64
	for _, f := range main[len(main)-best:] {
		sum += f.ms
	}
	out["present_frame_time_ms"] = sum / float64(best)
	out["present_fps"] = 1000 * float64(best) / sum
	if len(main) >= 100 {
		ordered := make([]float64, len(main))
		for i, f := range main {
			ordered[i] = f.ms
		}
		sort.Float64s(ordered)
		out["present_frame_p99_ms"] = ordered[int(math.Ceil(float64(len(ordered))*.99))-1]
		limit := (len(ordered) + 99) / 100
		sum = 0
		for _, ms := range ordered[len(ordered)-limit:] {
			sum += ms
		}
		out["present_low_fps"] = 1000 * float64(limit) / sum
	}
	return out
}

func isGameWindow(name string, full, listed bool) bool {
	switch strings.ToLower(name) {
	case "", "explorer.exe", "shellexperiencehost.exe", "applicationframehost.exe",
		"searchhost.exe", "startmenuexperiencehost.exe", "lockapp.exe", "dwm.exe",
		"taskmgr.exe", "system", "winlogon.exe", "amadeusgamemetrics.exe":
		return false
	case "chrome.exe", "msedge.exe", "firefox.exe", "vivaldi.exe", "brave.exe",
		"opera.exe", "steam.exe", "steamwebhelper.exe", "discord.exe", "obs64.exe",
		"mpv.exe", "vlc.exe", "potplayermini64.exe", "potplayermini.exe", "wmplayer.exe",
		"video.ui.exe", "mediaplayer.exe", "radeonsoftware.exe", "windowsterminal.exe",
		"powershell.exe", "pwsh.exe", "cmd.exe", "code.exe", "mstsc.exe", "sunshine.exe",
		"wechat.exe", "weixin.exe", "qq.exe", "kook.exe", "teams.exe", "zoom.exe":
		return listed
	default:
		return listed || byFile[strings.ToLower(name)] != 0 || (full && strings.HasSuffix(strings.ToLower(name), ".exe"))
	}
}
