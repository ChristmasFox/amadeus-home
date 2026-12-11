import AVFoundation
import CoreAudio
import Foundation
import Speech

enum ListenError: LocalizedError {
    case noMicrophone
    case microphoneDenied
    case speechDenied
    case localRecognitionUnavailable
    case emptyTranscript

    var errorDescription: String? {
        switch self {
        case .noMicrophone: return "M204 has no default audio input."
        case .microphoneDenied: return "Enable microphone access for this terminal in macOS."
        case .speechDenied: return "Enable speech recognition access in macOS."
        case .localRecognitionUnavailable: return "On-device recognition is unavailable for this language."
        case .emptyTranscript: return "No speech was recognized."
        }
    }
}

func hasDefaultInput() -> Bool {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var device = AudioDeviceID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    let status = AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device
    )
    return status == noErr && device != kAudioObjectUnknown
}

@MainActor
final class Listener {
    private let engine = AVAudioEngine()
    private let request = SFSpeechAudioBufferRecognitionRequest()
    private var task: SFSpeechRecognitionTask?
    private var deadline: Timer?
    private var silence: Timer?
    private var completion: CheckedContinuation<String, Error>?
    private var transcript = ""

    func listen(language: String) async throws -> String {
        guard hasDefaultInput() else { throw ListenError.noMicrophone }
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw ListenError.microphoneDenied
        }
        let authorization = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        guard authorization == .authorized else { throw ListenError.speechDenied }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)),
              recognizer.supportsOnDeviceRecognition && recognizer.isAvailable else {
            throw ListenError.localRecognitionUnavailable
        }

        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            throw ListenError.noMicrophone
        }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [request] buffer, _ in
            request.append(buffer)
        }
        defer {
            deadline?.invalidate()
            silence?.invalidate()
            engine.stop()
            input.removeTap(onBus: 0)
            request.endAudio()
            task?.cancel()
        }

        engine.prepare()
        try engine.start()
        FileHandle.standardError.write(Data("正在听…\n".utf8))
        return try await withCheckedThrowingContinuation { continuation in
            completion = continuation
            deadline = timer(after: 10)
            task = recognizer.recognitionTask(with: request) { [weak self] result, error in
                let text = result?.bestTranscription.formattedString
                let isFinal = result?.isFinal ?? false
                Task { @MainActor in
                    guard let self, self.completion != nil else { return }
                    if let text, !text.isEmpty, text != self.transcript {
                        self.transcript = text
                        self.silence?.invalidate()
                        self.silence = self.timer(after: 1.2)
                    }
                    if isFinal || error != nil {
                        self.finish()
                    }
                }
            }
        }
    }

    private func timer(after duration: TimeInterval) -> Timer {
        Timer.scheduledTimer(withTimeInterval: duration, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.finish() }
        }
    }

    private func finish() {
        guard let completion else { return }
        self.completion = nil
        if transcript.isEmpty {
            completion.resume(throwing: ListenError.emptyTranscript)
        } else {
            completion.resume(returning: transcript)
        }
    }
}

@main
struct HabitatListen {
    @MainActor
    static func main() async {
        if CommandLine.arguments.dropFirst().first == "--probe" {
            print(hasDefaultInput() ? "microphone available" : "no default audio input")
            exit(hasDefaultInput() ? 0 : 2)
        }
        do {
            let language = CommandLine.arguments.dropFirst().first ?? "zh-CN"
            print(try await Listener().listen(language: language))
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }
}
