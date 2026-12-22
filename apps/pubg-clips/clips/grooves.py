"""Original rhythm arrangements. Patterns use sixteen steps per 4/4 bar."""

from typing import NamedTuple


class Arrangement(NamedTuple):
    roots: tuple
    line: tuple
    lead: str
    kicks: tuple
    snares: tuple
    hats: tuple
    swing: float


ARRANGEMENTS = {
    "overdrive-1": Arrangement(
        (38, 34, 41, 36, 38, 34, 36, 33), (74, 77, 81, 79, 77, 72, 76, 77), "drive",
        ((0, 3, 6, 10), (0, 2, 7, 8, 11), (0, 3, 8, 10, 14), (0, 6, 7, 10)),
        ((4, 12), (4, 12), (4, 12), (4, 10, 12)), (0, 2, 4, 6, 8, 10, 12, 14), 0),
    "eclipse-1": Arrangement(
        (35, 35, 31, 33, 35, 38, 33, 30), (78, 74, 71, 73, 66, 69, 71, 74), "keys",
        ((0, 7, 11), (0, 3, 10, 14), (0, 5, 7, 13), (0, 6, 11, 12)),
        ((8,), (8,), (8,), (8, 14)), (0, 3, 6, 8, 10, 12, 15), .034),
    "relay-1": Arrangement(
        (33, 36, 41, 38, 33, 40, 38, 36), (76, 79, 81, 84, 83, 79, 76, 72), "lead",
        ((0, 10), (0, 6, 10), (0, 3, 10, 13), (0, 7, 10)),
        ((4, 12), (4, 12, 15), (4, 12), (4, 9, 12)), (0, 2, 3, 6, 7, 8, 10, 11, 14), .013),
    "tempest-1": Arrangement(
        (37, 33, 35, 32, 33, 35, 40, 37), (73, 80, 83, 85, 83, 80, 78, 76), "pad",
        ((0, 6, 12), (0, 3, 8, 14), (0, 6, 10, 12), (0, 3, 6, 8)),
        ((8,), (6, 12), (8,), (6, 12)), (0, 3, 6, 8, 11, 14), 0),
}


def arrange(track, bar, end, drop, opening, kit, play, voice):
    theme = ARRANGEMENTS[track]
    start = bar * 4
    if bar >= end:
        if bar == end:
            for i, interval in enumerate((0, 7, 12, 15, 26)):
                voice(start + .04*i, "keys", theme.roots[0] + interval, 8, .18)
            play(start, kit["crash"], .09)
        return
    phrase = bar - drop if bar >= drop else bar
    root = theme.roots[phrase % 8]
    cycle = phrase // 16
    index = (phrase + phrase // 4 + cycle) % 4
    bridge = opening <= bar < drop
    sparse = phrase % 16 in (8, 9) and bar < drop
    loud = bar >= drop or phrase % 8 >= 4
    third = 28 if root in (30, 31, 32, 34, 36, 41) else 27
    for interval, pan in ((12, -.52), (19, .52), (third, .22)):
        voice(start, "pad", root + interval, 4.25, .055 if not bridge else .032, pan)
    if bridge:
        voice(start, "keys", theme.line[bar % 8], 3.5, .19, -.23)
        if bar == drop - 1:
            play(start - 1.5, kit["lift"], .095)
            if track == "overdrive-1":
                for i in range(8):
                    play(start + 1 + i/4, kit["snare"], .045 + .028*i)
            elif track == "eclipse-1":
                play(start + .75, kit["kick"], .31)
                for i in range(6):
                    play(start + 2 + i/6, kit["hat"], .03 + .012*i, -.5 + .18*i)
            elif track == "relay-1":
                for i, step in enumerate((0, .75, 1.5, 2.25, 2.5, 2.75)):
                    play(start + step, kit["snare" if i % 2 else "kick"], .13 + .028*i)
            else:
                for i, step in enumerate((0, 1.5, 2, 2.5)):
                    play(start + step, kit["tom" if i == 2 else "floor"], .21 + .056*i)
        return

    # Leave space for game audio, then answer the opening motif in the next bar.
    positions = ((0, 1.5, 2.5), (.5, 1, 2, 3.5), (0, .75, 1.5, 3), (0, 2.5))[index]
    if sparse:
        positions = (0, 2.5)
    elif cycle % 2 and not loud:
        positions = (0, .75, 2.75) if bar % 2 else (0, 1.75)
    if not sparse and track == "overdrive-1":
        # Muted low power chords answer the kick, leaving the snare exposed.
        for step in ((0, 2, 3, 6, 8, 10, 11, 14) if loud else (0, 3, 6, 10, 14)):
            for pan in (-.75, .75):
                voice(start + step/4, "drive", root + 12, .215 if step % 2 else .33,
                      .089, pan, int(9 * pan))
    if not sparse and track == "tempest-1":
        for i, step in enumerate((0, .75, 1.5, 2.5, 3)):
            voice(start + step, "keys", root + (12, 19, 24, 19, 12)[i], .65, .147, -.44)
            play(start + step, kit["floor" if i % 2 == 0 else "tom"], .26, .38 if i % 2 else -.35)
    for i, step in enumerate(positions):
        pitch = theme.line[(phrase * 3 + i + (4 if loud else 0)) % 8]
        duration = (positions[i+1] if i+1 < len(positions) else 4) - step
        kind = "keys" if sparse or (not loud and bar % 2) else theme.lead
        if track == "overdrive-1":
            pitch -= 12
        voice(start + step, kind, pitch, duration + (.9 if kind == "keys" else 0), .125, -.18)
        if loud and i % 2 == 0:
            voice(start + step + .375, "keys", pitch - 12, 1.6, .105, .58)
    if sparse:
        voice(start, "bass", root, 3.8, .19)
        play(start, kit["floor"], .34)
        return

    fill = bar in (opening-1, end-1) or phrase % 4 == 3
    cutoff = 12 if fill else 16
    kicks = theme.kicks[index]
    if cycle % 2 and not loud:
        kicks = (0, 6, 11) if phrase % 2 else (0, 10)
    if loud and phrase % 2 == 0:
        kicks = sorted(set(kicks) | {2, 8})
    for i, step in enumerate(kicks):
        if step >= cutoff:
            continue
        beat = start + step/4
        play(beat, kit["kick"], (.81 if loud else .65) * (1 if step % 4 == 0 else .83))
        space = (kicks[i+1] if i+1 < len(kicks) else cutoff) - step
        voice(beat + .065, "bass", root + (12 if step >= 13 else 0), min(1.5, space/4 - .09), .245)
    for step in theme.snares[index]:
        if step >= cutoff:
            continue
        beat = start + step/4
        if track == "tempest-1":
            play(beat, kit["tom"], .58, -.2)
            play(beat + .035, kit["floor"], .49, .2)
        else:
            play(beat, kit["snare"], .5 if loud else .4)
            if track == "eclipse-1":
                play(beat + .025, kit["clap"], .38, -.18)
            if track == "relay-1" or loud:
                play(beat - .25, kit["snare"], .09, .25)
    for step in theme.hats:
        if step < cutoff:
            when = start + step/4 + (theme.swing if step % 2 else 0)
            play(when, kit["open" if step == 14 and loud else "hat"],
                 .078 if step % 4 == 2 else .042, .32 if step % 4 else -.22)
    if track == "eclipse-1" and phrase % 2:
        for i in range(5):
            play(start + 1 + i/6, kit["hat"], .034 + i*.012, -.4 + i*.2)
    if bar == drop or phrase % 8 == 0:
        play(start, kit["crash"], .125, -.3)
    if fill:
        drums = (("snare", "snare", "tom", "floor"), ("tom", "floor", "tom"),
                 ("snare", "tom", "snare", "tom", "floor", "floor"))[(phrase//4) % 3]
        for i, drum in enumerate(drums):
            play(start + 3 + i/len(drums), kit[drum], .21 + .2*i/len(drums), -.55 + i/len(drums))
