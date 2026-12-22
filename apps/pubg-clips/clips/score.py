"""Original cues on a common beat grid for frame-locked edits."""

import math
import wave
from functools import lru_cache
from pathlib import Path
from typing import NamedTuple

import numpy as np

from .grooves import ARRANGEMENTS, arrange

RATE = 24000
BPM = 144
VERSION = "rejoin-2"
BEAT = RATE * 60 // BPM
FRAMES_PER_BAR = 4 * 60 * BEAT // RATE
TAU = 2 * math.pi


class Chord(NamedTuple):
    root: int
    fifth: int
    third: int
    colour: int


HARMONY = (
    Chord(37, 44, 52, 63), Chord(33, 40, 49, 56), Chord(35, 42, 51, 61), Chord(32, 39, 48, 59),
    Chord(33, 40, 49, 56), Chord(35, 42, 51, 61), Chord(32, 39, 47, 54), Chord(37, 44, 52, 59),
)
REFRAIN = (
    Chord(33, 40, 49, 56), Chord(35, 42, 51, 61), Chord(32, 39, 47, 54), Chord(37, 44, 52, 59),
    Chord(33, 40, 49, 59), Chord(35, 42, 51, 57), Chord(40, 47, 56, 66), Chord(37, 44, 52, 59),
)
MELODY = (
    ((0, 76, 1.45), (1.5, 75, .45), (2, 76, .95), (3, 80, .95)),
    ((0, 78, 2.4), (2.5, 73, .45), (3, 75, .45), (3.5, 76, .48)),
    ((0, 75, .95), (1, 71, .95), (2, 68, 1.45), (3.5, 71, .48)),
    ((0, 73, 2.45), (2.5, 71, .45), (3, 73, .45), (3.5, 75, .47)),
    ((0, 76, .95), (1, 80, .45), (1.5, 83, 1.45), (3, 80, .97)),
    ((0, 78, 1.46), (1.5, 76, .46), (2, 75, 1.45), (3.5, 71, .48)),
    ((0, 76, 2.95), (3, 75, .47), (3.5, 71, .47)),
    ((0, 73, 2.4), (2.5, 68, .45), (3, 71, .45), (3.5, 75, .47)),
)


def _clock(n: int) -> np.ndarray:
    return np.arange(n, dtype=np.float32) / RATE


def _envelope(t, attack, release):
    return np.minimum(1, t / attack) * np.minimum(1, (t[-1] - t) / release)


@lru_cache(maxsize=128)
def _note(kind, note, beats, cents):
    frequency = 440 * 2 ** ((note - 69 + cents / 100) / 12)
    t = _clock(round(BEAT * beats))
    phase = TAU * frequency * t
    if kind == "keys":
        tone = sum(a * np.sin(phase * i * (1 + .00018 * i**2)) * np.exp(-d * t)
                   for i, a, d in ((1, .88, 1.55), (2, .38, 2.7), (3, .14, 3.75),
                                   (4, .12, 4.4), (6, .07, 7), (8, .04, 15)))
        return tone * _envelope(t, .003, .28)
    if kind == "bass":
        return np.tanh(1.6 * np.sin(phase) + .32 * np.sin(phase * 2)) * _envelope(t, .006, .046)
    if kind == "drive":
        phase += 1.75 * (1 - np.exp(-35 * t))
        tone = np.sin(phase) + .72 * np.sin(1.5 * phase) + .38 * np.sin(2 * phase)
        tone += .2 * np.sin(3 * phase) + .1 * np.cos(5 * phase)
        return np.tanh(3.4 * tone) * np.exp(-1.1 * t) * _envelope(t, .003, .035)
    if kind == "lead":
        phase += .55 * np.sin(TAU * 5.9 * t) * np.minimum(1, 4 * t) - 1.6 * np.exp(-40 * t)
        tone = np.sin(phase + .72 * np.sin(phase * 2)) + .32 * np.sin(phase * 2)
        return np.tanh(1.6 * tone) * _envelope(t, .018, .07)
    phase += .22 * np.sin(TAU * 5.3 * t)
    tone = sum(np.sin(phase * i) / (i**1.25) for i in range(1, 10))
    return tone * _envelope(t, .21, .44)


def _kit():
    t = _clock(RATE * 2)
    noise = np.random.default_rng(42).standard_normal(t.shape, dtype=np.float32)
    high = np.diff(noise, prepend=np.float32(0)) * .64
    kick = np.sin(TAU * (50 * t + 2.7 * (1 - np.exp(-46 * t)))) * np.exp(-8.8 * t)
    snap = np.sin(TAU * (174 * t + .7 * (1 - np.exp(-63 * t))))
    tom = np.sin(TAU * (92 * t + 1.32 * (1 - np.exp(-40 * t))))
    return {
        "floor": (np.sin(TAU * (67*t + 1.7*(1-np.exp(-31*t)))) * np.exp(-6*t))[:RATE],
        "clap": (high * (np.exp(-25*t) + .6*np.exp(-140*np.abs(t-.024))))[:RATE//3],
        "kick": (kick + .31 * noise * np.exp(-175 * t))[:RATE // 2],
        "snare": (.62 * noise * np.exp(-13.8 * t) + snap * np.exp(-22 * t))[:RATE // 2],
        "tom": (tom * np.exp(-8 * t) + noise * .2 * np.exp(-56 * t))[:RATE],
        "hat": (high * np.exp(-72 * t))[:RATE // 5],
        "open": (high * np.exp(-14 * t))[:RATE // 2],
        "crash": high * np.exp(-2.4 * t) * (.75 + .25 * np.sin(TAU * 17 * t)),
        "lift": high * (t / 2)**3 * _envelope(t, .1, .04),
    }


class Theme(NamedTuple):
    roots: tuple
    motif: tuple
    rhythm: tuple
    kicks: tuple
    snares: tuple
    instrument: str


THEMES = {
    "redline-1": Theme((38, 34, 41, 36), (74, 77, 81, 84, 81, 77),
                       (0, .75, 1.5, 2, 2.75, 3.5), (0, .75, 2.5, 3.75), (1, 3), "drive"),
    "afterglow-1": Theme((33, 41, 36, 31), (76, 72, 69, 71, 72),
                         (0, 1.5, 2, 3, 3.5), (0, 1, 2, 3), (1, 3), "keys"),
    "undertow-1": Theme((35, 31, 33, 30), (71, 78, 74, 73),
                        (0, 1.75, 2.5, 3.25), (0, 1.5, 2.75), (2,), "lead"),
}
ROTATION = tuple(ARRANGEMENTS)
BUILTIN = (*ROTATION, *THEMES, VERSION)


def compose(path: Path, frames: int, *, climax_frame: int | None = None, track: str = VERSION) -> None:
    theme = None if track in ARRANGEMENTS or track == VERSION else THEMES[track]
    if type(frames) is not int or not 1 <= frames <= 240 * 60:
        raise ValueError("invalid_score_length")
    length = frames * RATE // 60
    full_bars = length // (4 * BEAT)
    end = max(0, full_bars - min(2, full_bars // 6))
    opening = min(8, end // 2)
    drop = opening + min(2, end // 7)
    if full_bars >= 24:
        target = round(climax_frame / FRAMES_PER_BAR) if climax_frame is not None else end - 8
        drop = max(12, min(target, end - 4))
        opening = drop - 2
    mix = np.zeros((length, 2), np.float32)
    kit = _kit()

    def play(beat, mono, gain, pan=0):
        pos = round(beat * BEAT)
        first, stop = max(0, pos), min(length, pos + len(mono))
        if first < stop:
            part = mono[first - pos:stop - pos] * gain
            mix[first:stop, 0] += part * math.sqrt(1 - pan)
            mix[first:stop, 1] += part * math.sqrt(1 + pan)

    def voice(beat, kind, pitch, beats, gain, pan=0, cents=0):
        play(beat, _note(kind, pitch, beats, cents), gain, pan)

    for bar in range(math.ceil(length / (4 * BEAT))):
        start = bar * 4
        if track in ARRANGEMENTS:
            arrange(track, bar, end, drop, opening, kit, play, voice)
            continue
        if theme:
            root = theme.roots[bar % 4]
            if bar >= end:
                if bar == end:
                    for pitch in (0, 7, 12, 19, 24, 31):
                        voice(start, "keys", theme.roots[0] + pitch, 8, .18)
                    play(start, kit["crash"], .1)
                continue
            if opening <= bar < drop:
                voice(start, "pad", root + 12, 4, .14)
                voice(start, "keys", theme.motif[-1], 4, .24)
                play(start, kit["kick"], .4)
                if bar == drop - 1:
                    play(start - .8, kit["lift"], .12)
                continue
            loud = bar >= drop
            for pan in (-.7, .7):
                voice(start, "pad", root + 19, 4.3, .073, pan, int(pan * 9))
            for j, step in enumerate(theme.rhythm):
                note = theme.motif[(j + (bar % 2) * 2) % len(theme.motif)]
                voice(start + step, theme.instrument, note, .7, .18, -.24)
                voice(start + step + .5, "keys", note - 12, 2, .12, .52)
                if loud:
                    voice(start + step, "drive", root + 12, .48, .135, .42)
            for j in range(8):
                voice(start + j / 2, "bass", root + (12 if j == 7 else 0), .47, .23)
                play(start + j / 2, kit["hat" if j != 7 else "open"], .056, -.32)
            for step in theme.kicks:
                play(start + step, kit["kick"], .8 if loud else .6)
            for step in theme.snares:
                play(start + step, kit["snare"], .56 if loud else .38)
            if bar % 4 == 0 or bar == drop:
                play(start, kit["crash"], .12)
            if bar in (opening - 1, end - 1):
                for j in range(6):
                    play(start + 2.5 + .25 * j, kit["tom"], .14 + .055 * j, -.6 + j * .24)
            continue
        if bar >= end:
            if bar == end:
                play(start, kit["crash"], .065)
                for i, pitch in enumerate((40, 47, 52, 59, 66, 76)):
                    voice(start + .09 * i, "keys", pitch, 8, .22, (i - 2.5) * .21)
                    voice(start, "pad", pitch, 7, .058, (2.5 - i) * .24)
            continue
        if opening <= bar < drop:
            if bar == opening:
                voice(start, "keys", 80, 6, .21)
                voice(start + .5, "keys", 78, 5, .13)
                play(start + .75, kit["kick"], .38)
                play(start + 1.25, kit["tom"], .16)
            if bar == drop - 1:
                play(start - 1.3, kit["lift"], .11)
                voice(start, "keys", 71, 3, .21)
                voice(start + 1.5, "keys", 75, 2, .15)
            continue
        phrase = bar - drop if bar >= drop else bar
        chapter = phrase % 16
        chorus = chapter >= 8 if bar < drop else chapter < 8 or end - bar <= 4
        running = chorus or chapter % 8 >= min(4, max(2, opening // 2))
        line = phrase % len(REFRAIN)
        chord = REFRAIN[line] if chorus else HARMONY[line]
        root = chord.root
        for i, pitch in enumerate(chord):
            pan = (.31, -.45, .62, -.7)[i]
            for detune in (-7, 6):
                voice(start, "pad", pitch + 12, 4.4, .047 if chorus else .034, pan, detune)
        for i, step in enumerate((0, 1, 2, 3, 1, 2, 3, 2)):
            level = .092 if running else .152
            voice(start + .5 * i, "keys", chord[step] + 12, 3, level * (1 if i % 2 == 0 else .7),
                  -.48 + step * .34)
        if not running:
            if bar >= 2:
                for step in (0, 2.5, 3.25):
                    play(start + step, kit["tom"], .28 if not step else .17)
            for step, pitch, duration in MELODY[bar % 2]:
                voice(start + step, "keys", pitch, duration + 2, .185)
            voice(start, "bass", root, 3.9, .17)
            continue
        if chorus:
            for step, pitch, duration in MELODY[line]:
                voice(start + step, "lead", pitch, duration, .164)
                voice(start + step, "lead", pitch - 12, duration, .069, -.33, 5)
                voice(start + step + .75, "lead", pitch, duration, .042, .64, -8)
            for step, duration, level in ((0, 1.3, .11), (1.5, .44, .085), (2, .45, .067),
                                           (2.5, .44, .065), (3, .9, .1)):
                for pan in (-.84, .84):
                    voice(start + step, "drive", root + 12, duration, level, pan, int(pan * 11))
        for i in range(8):
            when = start + .5 * i
            voice(when, "bass", root + (12 if i in (3, 7) else 0), .49, .242 if chorus else .17)
            play(when, kit["open" if i == 7 else "hat"], .077 if i % 2 else .038, .37)
        for step in (0, 1.5, 2, 2.75) if chorus else (0, 2, 3.5):
            play(start + step, kit["kick"], .72 if chorus else .52)
        for step in (1, 3):
            play(start + step, kit["snare"], .53 if chorus else .32)
        if bar in (opening - 1, end - 1) or (chorus and line == 3):
            for i in range(6):
                play(start + 2.5 + .25 * i, kit["snare" if i < 3 else "tom"],
                     .14 + .045 * i, -.48 + i * .19)
        if (chorus and line % 4 == 0) or bar == min(4, opening // 2):
            play(start, kit["crash"], .122, -.38)
        if bar == opening - 1:
            play(start - .8, kit["lift"], .07)
    for delay, level in ((.037, .12), (.077, .095), (.129, .065), (.184, .052), (.31, .042)):
        n = round(RATE * delay)
        mix[n:] += level * mix[:-n, ::-1]
    fade = min(length // 2, RATE)
    mix[-fade:] *= np.linspace(1, 0, fade, dtype=np.float32)[:, None]
    mix[:min(200, length)] *= np.linspace(0, 1, min(200, length), dtype=np.float32)[:, None]
    with wave.open(str(path), "wb") as out:
        out.setparams((2, 2, RATE, 0, "NONE", ""))
        for offset in range(0, length, RATE):
            out.writeframesraw((np.tanh(.92 * mix[offset:offset + RATE]) * 22200).astype("<i2").tobytes())
