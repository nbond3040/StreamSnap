#!/usr/bin/env python3
"""RTX Video Super Resolution for Live TV (NVIDIA VFX SDK, the `nvidia-vfx` Python package). Run by src/lib/vsr.js.

Sits between two ffmpeg processes, linked by named pipes: the decoder's frames come in as NV12 (the decoder's own YUV, so it
converts nothing), go to the graphics card, are turned into RGB by a small CUDA kernel, enlarged by the SDK, turned back into NV12
by another kernel, and go out to NVENC, which takes NV12 as it is. All colour work happens on the card: done by ffmpeg on the
processor and in scale_cuda this took about six processor cores for one 720p60 channel.

  worker.py --run --in 1280x720 --out 1920x1080 --fps 59.94 --mode streaming|ultra --matrix 709|601 [--from FIFO] [--to FIFO]
  worker.py --check        one JSON line: whether the SDK loads and runs here, and how long a 720p -> 1080p frame takes

While running it watches its own time per frame. When the card can't keep up with the frame rate it steps the model down
(Streaming ultra -> Streaming medium -> plain bicubic; Ultra -> High -> Medium -> Low -> bicubic), and reports every change
on stderr as one JSON line ({"vsr": "step", ...}). Bicubic is nearly free, so the picture never stops.
"""
import json, os, sys, threading, queue, time

LADDERS = {'ultra': [4, 3, 2, 1, 0], 'streaming': [23, 21, 0]}   # SDK QualityLevel numbers
NAMES = {0: 'bicubic', 1: 'low', 2: 'medium', 3: 'high', 4: 'ultra', 21: 'streaming-medium', 23: 'streaming-ultra'}
WINDOW = 45              # frames per measurement
BUSY = 0.80              # step down when a frame takes more than this share of the time between frames
GRACE = 30               # frames ignored at the start (engine warm-up, first allocations)
MATRIX = {'709': (0.2126, 0.0722), '601': (0.299, 0.114)}   # Kr, Kb

# Limited-range YUV (16-235 / 16-240), as broadcast uses. Chroma is read bilinearly (H.264's default siting: level with the left
# pixel of each pair, halfway between rows) and written as the average of each 2x2 block.
KERNELS = r'''
__device__ __forceinline__ float clamp01(float v) { return fminf(fmaxf(v, 0.f), 1.f); }
__device__ __forceinline__ float c8(const unsigned char* uv, int cw, int ch, int x, int y, int k) {
    x = min(max(x, 0), cw - 1); y = min(max(y, 0), ch - 1); return uv[(y * cw + x) * 2 + k];
}
extern "C" __global__ void nv12_to_rgb(const unsigned char* src, float* dst, int w, int h, float kr, float kb) {
    int x = blockIdx.x * blockDim.x + threadIdx.x, y = blockIdx.y * blockDim.y + threadIdx.y;
    if (x >= w || y >= h) return;
    const unsigned char* uv = src + w * h;
    int cw = w / 2, ch = h / 2;
    float cx = x * 0.5f, cy = (y + 0.5f) * 0.5f - 0.5f;
    int x0 = (int)floorf(cx), y0 = (int)floorf(cy); float fx = cx - x0, fy = cy - y0;
    float u = (1 - fy) * ((1 - fx) * c8(uv, cw, ch, x0, y0, 0) + fx * c8(uv, cw, ch, x0 + 1, y0, 0))
            + fy * ((1 - fx) * c8(uv, cw, ch, x0, y0 + 1, 0) + fx * c8(uv, cw, ch, x0 + 1, y0 + 1, 0));
    float v = (1 - fy) * ((1 - fx) * c8(uv, cw, ch, x0, y0, 1) + fx * c8(uv, cw, ch, x0 + 1, y0, 1))
            + fy * ((1 - fx) * c8(uv, cw, ch, x0, y0 + 1, 1) + fx * c8(uv, cw, ch, x0 + 1, y0 + 1, 1));
    float Y = (src[y * w + x] - 16.f) / 219.f, U = (u - 128.f) / 224.f, V = (v - 128.f) / 224.f;
    float kg = 1.f - kr - kb;
    float R = Y + 2.f * (1.f - kr) * V, B = Y + 2.f * (1.f - kb) * U, G = (Y - kr * R - kb * B) / kg;
    int n = w * h, i = y * w + x;
    dst[i] = clamp01(R); dst[n + i] = clamp01(G); dst[2 * n + i] = clamp01(B);
}
extern "C" __global__ void rgb_to_nv12(const float* src, unsigned char* dst, int w, int h, float kr, float kb) {
    int bx = blockIdx.x * blockDim.x + threadIdx.x, by = blockIdx.y * blockDim.y + threadIdx.y;
    if (bx >= w / 2 || by >= h / 2) return;
    int n = w * h; float kg = 1.f - kr - kb, su = 0.f, sv = 0.f;
    for (int dy = 0; dy < 2; dy++) for (int dx = 0; dx < 2; dx++) {
        int i = (2 * by + dy) * w + 2 * bx + dx;
        float R = clamp01(src[i]), G = clamp01(src[n + i]), B = clamp01(src[2 * n + i]);
        float Y = kr * R + kg * G + kb * B;
        dst[i] = (unsigned char)(16.f + 219.f * Y + 0.5f);
        su += (B - Y) / (2.f * (1.f - kb)); sv += (R - Y) / (2.f * (1.f - kr));
    }
    unsigned char* uv = dst + n + (by * (w / 2) + bx) * 2;
    uv[0] = (unsigned char)(128.f + 224.f * su * 0.25f + 0.5f);
    uv[1] = (unsigned char)(128.f + 224.f * sv * 0.25f + 0.5f);
}
'''


def say(**kv):
    sys.stderr.write(json.dumps({'vsr': kv.pop('event'), **kv}) + '\n'); sys.stderr.flush()


def size(s):
    w, h = s.lower().split('x'); return int(w), int(h)


def cuda():
    """CuPy, with the card set to let a waiting thread sleep: by default CUDA spins a processor core while it waits for the card."""
    import cupy as cp
    try: cp.cuda.runtime.setDeviceFlags(4)   # cudaDeviceScheduleBlockingSync (only before the first use of the card)
    except Exception: pass
    return cp


class Frames:
    """Everything one size of channel needs on the card: the kernels, the effect and the buffers (pinned in memory, so the copies
    to and from the card go straight from and to them)."""
    def __init__(self, cp, iw, ih, ow, oh, level, matrix='709'):
        import numpy as np
        import nvvfx
        from nvvfx import VideoSuperRes
        self.cp, self.iw, self.ih, self.ow, self.oh = cp, iw, ih, ow, oh
        self.kr, self.kb = (np.float32(v) for v in MATRIX.get(matrix, MATRIX['709']))
        mod = cp.RawModule(code=KERNELS)
        self.to_rgb, self.to_nv12 = mod.get_function('nv12_to_rgb'), mod.get_function('rgb_to_nv12')
        self.sr = VideoSuperRes(quality=level, device=0, image_encoding=nvvfx.ImageEncoding.RGB8)
        self.sr.output_width, self.sr.output_height = ow, oh
        self.sr.load()
        self.in_bytes, self.out_bytes = iw * ih * 3 // 2, ow * oh * 3 // 2
        self.d_in = cp.empty(self.in_bytes, cp.uint8)
        self.d_rgb = cp.empty((3, ih, iw), cp.float32)
        self.d_out = cp.empty(self.out_bytes, cp.uint8)

        def pinned(n):
            mem = cp.cuda.alloc_pinned_memory(n)
            return np.frombuffer(mem, np.uint8, n)
        self.pinned = pinned

    def run(self, host_in, host_out):
        cp = self.cp
        self.d_in.set(host_in)
        self.to_rgb(((self.iw + 15) // 16, (self.ih + 15) // 16), (16, 16), (self.d_in, self.d_rgb, np_i(self.iw), np_i(self.ih), self.kr, self.kb))
        y = cp.from_dlpack(self.sr.run(self.d_rgb).image)
        self.to_nv12(((self.ow // 2 + 15) // 16, (self.oh // 2 + 15) // 16), (16, 16), (cp.ascontiguousarray(y), self.d_out, np_i(self.ow), np_i(self.oh), self.kr, self.kb))
        self.d_out.get(out=host_out)          # waits for the card


def np_i(v):
    import numpy as np
    return np.int32(v)


def open_pipe(path, mode):
    """A named pipe (or stdin/stdout), with the kernel's buffer raised so a frame moves in a few steps instead of hundreds."""
    f = open(path, mode, buffering=0) if path else (sys.stdin.buffer.raw if 'r' in mode else sys.stdout.buffer.raw)
    try:
        import fcntl
        fcntl.fcntl(f.fileno(), 1031, 1 << 20)   # F_SETPIPE_SZ, up to /proc/sys/fs/pipe-max-size
    except OSError:
        pass
    return f


def read_into(f, buf):
    view = memoryview(buf); got = 0
    while got < len(buf):
        k = f.readinto(view[got:])
        if not k: return False
        got += k
    return True


def run(a):
    cp = cuda()
    iw, ih = size(a.inp); ow, oh = size(a.out)
    ladder = LADDERS[a.mode]; step = 0
    fr = Frames(cp, iw, ih, ow, oh, ladder[0], a.matrix)
    say(event='start', quality=NAMES[ladder[0]], inp=a.inp, out=a.out, fps=a.fps)
    budget = 1.0 / a.fps if a.fps > 0 else 1 / 30
    fin = open_pipe(a.src, 'rb')
    fout = open_pipe(a.dst, 'wb')
    host_in = fr.pinned(fr.in_bytes)
    outs = [fr.pinned(fr.out_bytes) for _ in range(4)]
    free_q, out_q = queue.Queue(), queue.Queue()   # output buffers: free ones, and filled ones waiting for the encoder
    for b in outs: free_q.put(b)

    def writer():                       # writing to the encoder overlaps the next frame's work
        while True:
            b = out_q.get()
            if b is None: return
            try:
                view = memoryview(b)
                while view: view = view[fout.write(view):]
            except (BrokenPipeError, OSError): os._exit(0)
            free_q.put(b)
    t = threading.Thread(target=writer, daemon=True); t.start()

    n, spent, seen = 0, 0.0, 0
    while read_into(fin, host_in):
        out = free_q.get()
        t0 = time.perf_counter()
        fr.run(host_in, out)
        spent += time.perf_counter() - t0; seen += 1; n += 1
        out_q.put(out)
        if n == GRACE: spent, seen = 0.0, 0
        if n > GRACE and seen >= WINDOW:
            per = spent / seen
            if per > budget * BUSY and step < len(ladder) - 1:
                step += 1; fr.sr.quality = ladder[step]
                say(event='step', quality=NAMES[ladder[step]], ms=round(per * 1000, 1), budget_ms=round(budget * 1000, 1), frame=n)
            spent, seen = 0.0, 0
    out_q.put(None); t.join()
    say(event='end', frames=n, quality=NAMES[ladder[step]])


def check():
    """Load the SDK, run both models on a test frame (720p -> 1080p, colour conversions included) and time them."""
    r = {'ok': False}
    try:
        import numpy as np
        cp = cuda()
        import nvvfx
        r['sdk'] = getattr(nvvfx, '__version__', '?')
        r['gpu'] = cp.cuda.runtime.getDeviceProperties(0)['name'].decode()
        for mode in ('ultra', 'streaming'):
            fr = Frames(cp, 1280, 720, 1920, 1080, LADDERS[mode][0])
            host_in = fr.pinned(fr.in_bytes); host_in[:] = np.random.randint(16, 235, fr.in_bytes, dtype=np.uint8)
            out = fr.pinned(fr.out_bytes)
            for _ in range(3): fr.run(host_in, out)
            t0 = time.perf_counter()
            for _ in range(10): fr.run(host_in, out)
            r[f'{mode}_ms'] = round((time.perf_counter() - t0) * 100, 1)
            del fr
        r['ok'] = True
    except Exception as e:  # missing package, no card, old driver: the feature is simply not offered
        r['error'] = f'{type(e).__name__}: {e}'.splitlines()[0][:300]
    print(json.dumps(r)); sys.stdout.flush()


if __name__ == '__main__':
    import argparse
    p = argparse.ArgumentParser()
    p.add_argument('--check', action='store_true'); p.add_argument('--run', action='store_true')
    p.add_argument('--in', dest='inp'); p.add_argument('--out'); p.add_argument('--fps', type=float, default=0)
    p.add_argument('--mode', choices=list(LADDERS), default='streaming')
    p.add_argument('--matrix', choices=list(MATRIX), default='709')
    p.add_argument('--from', dest='src', default=''); p.add_argument('--to', dest='dst', default='')
    a = p.parse_args()
    check() if a.check or not a.run else run(a)
