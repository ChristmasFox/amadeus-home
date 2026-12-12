package main

import (
	_ "embed"
	"encoding/json"
	"strings"
	"time"
)

// IDs are persisted by the local TSDB. Never recycle an ID. ID zero is
// reserved for a selected foreground window with no catalog match.
//
//go:embed games.json
var gameCatalog []byte

type game struct {
	Title string
	Files []string
}

var games = map[uint16]game{}
var byFile = map[string]uint16{}

func init() {
	if err := json.Unmarshal(gameCatalog, &games); err != nil {
		panic(err)
	}
	for id, item := range games {
		if id == 0 || item.Title == "" || len(item.Files) == 0 {
			panic("invalid game entry")
		}
		for _, file := range item.Files {
			if file != strings.ToLower(file) || !strings.HasSuffix(file, ".exe") ||
				strings.ContainsAny(file, "/\\:") || byFile[file] != 0 {
				panic("invalid game alias")
			}
			byFile[file] = id
		}
	}
}

func gameID(pid uint32, file string) uint16 {
	if pid == 0 {
		return 0
	}
	return byFile[strings.ToLower(file)]
}

// A pause is meaningful only within one console session. Keep a single
// coherent frame observation in memory. Do not use a previous game's lows
// during warm-up or republish historical frames as a live time series.
type lastFrames struct {
	at           time.Time
	pid, session uint32
	game         uint16
	readings     values
}

func (last *lastFrames) annotate(now time.Time, in localInput) {
	v := in.data
	if !in.online || in.session != last.session ||
		(in.pid != 0 && (in.pid != last.pid || in.game != last.game)) {
		*last = lastFrames{}
	}
	if !in.online {
		return
	}
	if in.pid == 0 {
		if !last.at.IsZero() && !now.Before(last.at) {
			v["paused_game_id"] = float64(last.game)
			v["paused_age_seconds"] = now.Sub(last.at).Seconds()
			for k, n := range last.readings {
				v[k] = n
			}
		}
		return
	}
	v["game_id"] = float64(in.game)
	var readings values
	if v["present_state"] == 2 && v["present_fps"] > 0 {
		readings = values{"paused_fps": v["present_fps"], "paused_source": 1}
		for _, suffix := range []string{"frame_time_ms", "low_fps", "frame_p99_ms"} {
			if value := v["present_"+suffix]; value > 0 {
				readings["paused_"+suffix] = value
			}
		}
	} else if v["adlx_fps"] > 0 && last.readings["paused_source"] != 1 {
		// ADLX is a driver-wide fallback. Prefer the last process-specific
		// frame when a game stops presenting just before losing focus.
		readings = values{"paused_fps": v["adlx_fps"], "paused_source": 2}
	} else {
		return
	}
	*last = lastFrames{at: now, pid: in.pid, session: in.session, game: in.game, readings: readings}
}
