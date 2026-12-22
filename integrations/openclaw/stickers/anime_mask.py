import fcntl
import sys
from pathlib import Path


def segment(model):
    import numpy as np
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = False
    options.enable_mem_pattern = False
    session = ort.InferenceSession(str(model), options, providers=["CPUExecutionProvider"])
    pixels = np.frombuffer(sys.stdin.buffer.read(), dtype=np.uint8).reshape(1024, 1024, 3)
    data = pixels.astype(np.float32)
    data /= max(1, pixels.max())
    data -= [.485, .456, .406]
    mask = session.run(None, {session.get_inputs()[0].name: data.transpose(2, 0, 1)[None]})[0][0, 0]
    span = np.ptp(mask)
    if not np.isfinite(span) or span < .25:
        return
    alpha = (mask - mask.min()) / span
    if .005 < np.mean(alpha > .5) < .98:
        sys.stdout.buffer.write((alpha * 255).astype(np.uint8).tobytes())


if __name__ == "__main__":
    model = Path(__file__).resolve().parent / "assets" / "isnet-anime.onnx"
    # Lock the read-only model inode before importing the runtime, across all group workers.
    with model.open("rb") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        segment(model)
