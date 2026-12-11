# M204 Habitat terminal

The local terminal sends text to the Kurisu Habitat ingress through OrbStack. The client opens the HTTP connection on the Lab container’s loopback using the M204 operator’s existing OrbStack access. It uses a dedicated terminal credential. The full OpenClaw Gateway token and the Home Assistant token are unnecessary on the terminal.

Run the client with a token installed at `~/.config/amadeus/habitat/terminal-token`.

```sh
python3 infra/macos/habitat/kurisu-client.py --text '床头灯开着吗？'
python3 infra/macos/habitat/kurisu-client.py
```

The interactive client keeps one conversation ID while it runs. A lost reply is reported as uncertain. The client never retries a device turn automatically.

## Microphone

Compile the capture helper on M204. macOS requests microphone and speech permissions when you first start a listening turn.

```sh
swiftc -parse-as-library infra/macos/habitat/listen.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
  -Xlinker "$PWD/infra/macos/habitat/listen-Info.plist" \
  -o /tmp/habitat-listen
/tmp/habitat-listen --probe
python3 infra/macos/habitat/kurisu-client.py --listen /tmp/habitat-listen
```

The helper requires Apple on-device recognition for the chosen language. It stops after silence, a final transcription, or a bounded recording window. It writes the transcript to the client and keeps no recording. To play Kurisu's reply, add `--tts-credential-file` pointing to a protected file for the existing M204 speech service. The client uses its shared model alias and requests the `kurisu-v1` voice profile. Playback starts after the complete MP3 arrives.

The first hardware activation uses the one-shot entry. Wake-word listening, far-field performance, echo cancellation and interruption during playback require a separate test run with the installed microphone.
