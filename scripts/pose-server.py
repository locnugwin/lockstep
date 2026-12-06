# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["openvino>=2025.0", "numpy", "websockets>=13"]
# ///
"""
Native pose inference for Lockstep:  npm run pose   (needs uv: https://docs.astral.sh/uv/)

Browsers without WebGPU (Firefox on Linux) run the pose models on WebAssembly, several times
slower than the same CPU manages natively. This serves the models in public/models over a
local WebSocket with OpenVINO instead. The page (src/pose/rtmpose.ts) uses it whenever it
is running and falls back to in-browser inference when it is not, so it is optional.

The browser still does all pre/post-processing; this only runs the network, so results
match the in-browser path. It picks the fastest device it finds at startup: the Intel GPU
when its OpenCL runtime is installed (Arch: intel-compute-runtime) and it beats the CPU,
else the CPU on 4 threads (--threads to change).

Wire format, both directions, one WebSocket message per call:
    u32 little-endian header length | JSON header (space-padded to 4 bytes) | float32 data
  open: {id, op: "open", model, dims}  ->  {id, inputs: [name], outputs: [name]}
  run:  {id, op: "run",  model, dims} + input  ->  {id, outputs: [{name, dims}], ms} + outputs
  any failure  ->  {id, error}
On connect the server first sends one text message: {"server": "lockstep-pose", "device": ...}.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import struct
import time
from pathlib import Path

import numpy as np
import openvino as ov
from websockets.asyncio.server import serve

MODELS = Path(__file__).resolve().parent.parent / "public" / "models"
ALLOWED = {"rtmpose-m_halpe26.onnx", "yolox_tiny_humanart.onnx", "yolox_m_humanart.onnx"}
PROBE = ("rtmpose-m_halpe26.onnx", (1, 3, 256, 192))
# only pages served from this machine may use it
LOCAL_ORIGIN = re.compile(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$")

core = ov.Core()


def compile_model(file: str, dims: tuple[int, ...], device: str, config: dict):
    model = core.read_model(MODELS / file)
    model.reshape({model.inputs[0].any_name: list(dims)})
    return core.compile_model(model, device, config)


def best_ms(compiled, dims: tuple[int, ...], runs: int = 15) -> float:
    """Fastest of a few runs: the least disturbed by whatever else the machine is doing."""
    request = compiled.create_infer_request()
    x = np.random.rand(*dims).astype(np.float32)
    for _ in range(3):
        request.infer({0: x})
    times = []
    for _ in range(runs):
        start = time.perf_counter()
        request.infer({0: x})
        times.append((time.perf_counter() - start) * 1000)
    return float(min(times))


def pick_device(forced: str | None, threads: int) -> tuple[str, dict, str]:
    """(device, config, label) of the quickest way to run the pose model on this machine right now."""
    candidates: list[tuple[str, dict, str]] = []
    devices = core.available_devices
    if forced in (None, "GPU"):
        # full precision: the GPU's default half floats move keypoints on low-confidence frames,
        # for about a third less time per pose
        gpu = {"PERFORMANCE_HINT": "LATENCY", "INFERENCE_PRECISION_HINT": "f32"}
        candidates += [(d, gpu, d) for d in devices if d.startswith("GPU")]
    if forced in (None, "CPU") or not candidates:
        # 4 threads measured fastest on a hybrid (P+E core) laptop CPU; more spill onto slow cores
        candidates.append(("CPU", {"INFERENCE_NUM_THREADS": threads}, f"CPU ×{threads}"))
    best = None
    for device, config, label in candidates:
        try:
            ms = best_ms(compile_model(*PROBE, device, config), PROBE[1])
        except Exception as e:  # e.g. a GPU the plugin can't drive
            print(f"  {label}: unavailable ({e})")
            continue
        print(f"  {label}: {ms:.1f} ms per pose")
        if best is None or ms < best[0]:
            best = (ms, device, config, label)
    if best is None:
        raise SystemExit("OpenVINO could not run the pose model on any device")
    return best[1], best[2], best[3]


class Sessions:
    """Compiled models, made on first use and shared by every connection."""

    def __init__(self, device: str, config: dict):
        self.device = device
        self.config = config
        self.cache: dict[tuple[str, tuple[int, ...]], tuple[ov.CompiledModel, ov.InferRequest]] = {}

    def get(self, file: str, dims: tuple[int, ...]):
        if file not in ALLOWED:
            raise ValueError(f"unknown model {file!r}")
        key = (file, dims)
        if key not in self.cache:
            try:
                compiled = compile_model(file, dims, self.device, self.config)
            except Exception:
                if self.device == "CPU":
                    raise
                # the detectors end in NMS (dynamic output), which GPUs may refuse
                compiled = compile_model(file, dims, "CPU", {"INFERENCE_NUM_THREADS": 4})
                print(f"{file}: running on the CPU ({self.device} could not compile it)")
            self.cache[key] = (compiled, compiled.create_infer_request())
        return self.cache[key]


def pack(header: dict, *arrays: np.ndarray) -> bytes:
    text = json.dumps(header, separators=(",", ":")).encode()
    text += b" " * (-(4 + len(text)) % 4)  # keep the float data 4-byte aligned for the browser
    return struct.pack("<I", len(text)) + text + b"".join(a.tobytes() for a in arrays)


def handle(sessions: Sessions, message: bytes) -> bytes:
    (length,) = struct.unpack_from("<I", message)
    header = json.loads(message[4 : 4 + length])
    call = header.get("id")
    try:
        dims = tuple(int(d) for d in header["dims"])
        compiled, request = sessions.get(header["model"], dims)
        if header.get("op") == "open":
            return pack({"id": call, "inputs": [i.any_name for i in compiled.inputs], "outputs": [o.any_name for o in compiled.outputs]})
        x = np.frombuffer(message, dtype="<f4", offset=4 + length).reshape(dims)
        start = time.perf_counter()
        result = request.infer({0: x})
        ms = (time.perf_counter() - start) * 1000
        outputs = [np.ascontiguousarray(result[o], dtype="<f4") for o in compiled.outputs]
        described = [{"name": o.any_name, "dims": list(a.shape)} for o, a in zip(compiled.outputs, outputs)]
        return pack({"id": call, "outputs": described, "ms": round(ms, 2)}, *outputs)
    except Exception as e:
        return pack({"id": call, "error": f"{type(e).__name__}: {e}"})


async def main() -> None:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--device", choices=["CPU", "GPU"], help="skip the startup race and use this device")
    parser.add_argument("--threads", type=int, default=4, help="CPU threads (default 4)")
    args = parser.parse_args()

    print(f"OpenVINO {ov.__version__.split('-')[0]}, devices: {', '.join(core.available_devices)}")
    device, config, label = pick_device(args.device, args.threads)
    sessions = Sessions(device, config)
    for file, dims in (PROBE, ("yolox_tiny_humanart.onnx", (1, 3, 416, 416))):
        sessions.get(file, dims)  # warm the two models live tracking needs
    hello = json.dumps({"server": "lockstep-pose", "device": label})

    async def connection(ws) -> None:
        origin = ws.request.headers.get("Origin")
        if origin is not None and not LOCAL_ORIGIN.match(origin):
            await ws.close(1008, "local pages only")
            return
        await ws.send(hello)
        async for message in ws:
            if isinstance(message, bytes):
                await ws.send(handle(sessions, message))

    async with serve(connection, "127.0.0.1", args.port, max_size=32 * 1024 * 1024, compression=None):
        print(f"Pose server ready on ws://127.0.0.1:{args.port} using {label}. Ctrl-C to stop.")
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
