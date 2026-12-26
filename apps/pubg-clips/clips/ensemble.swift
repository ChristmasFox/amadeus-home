// Offline General MIDI performance. Never attach to the desktop output.
import AVFoundation
import Foundation

struct Song: Decodable {
    let programs: [UInt8]
    let notes: [[Int]] // sample, instrument, key, velocity (zero releases)
    let frames: Int
}
let song = try JSONDecoder().decode(Song.self, from: FileHandle.standardInput.readDataToEndOfFile())
let bank = URL(fileURLWithPath: "/System/Library/Components/CoreAudio.component/Contents/Resources/gs_instruments.dls")
let engine = AVAudioEngine()
let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 2)!
var instruments = [AVAudioUnitSampler]()
for (i, program) in song.programs.enumerated() {
    let sampler = AVAudioUnitSampler()
    engine.attach(sampler)
    engine.connect(sampler, to: engine.mainMixerNode, format: format)
    try sampler.loadSoundBankInstrument(at: bank, program: program, bankMSB: i == 0 ? 120 : 121, bankLSB: 0)
    sampler.masterGain = -12
    sampler.stereoPan = [0, 0, -24, 22, 6][i]
    instruments.append(sampler)
}
try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
try engine.start()
let file = try AVAudioFile(forWriting: URL(fileURLWithPath: CommandLine.arguments[1]), settings: format.settings)
let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024)!
var t = 0
var index = 0
while t < song.frames {
    while index < song.notes.count && song.notes[index][0] <= t {
        let row = song.notes[index]
        let instrument = instruments[row[1]]
        if row[3] == 0 {
            instrument.stopNote(UInt8(row[2]), onChannel: 0)
        } else {
            instrument.startNote(UInt8(row[2]), withVelocity: UInt8(row[3]), onChannel: 0)
        }
        index += 1
    }
    let next = index < song.notes.count ? song.notes[index][0] : song.frames
    let count = min(1024, min(next, song.frames) - t)
    guard try engine.renderOffline(AVAudioFrameCount(count), to: buffer) == .success,
          buffer.frameLength == count else { throw CocoaError(.fileWriteUnknown) }
    try file.write(from: buffer)
    t += count
}
engine.stop()
