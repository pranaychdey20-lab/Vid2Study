"""Parakeet TDT 0.6B v2 worker for the bridge (bridge/parakeet.mjs). Loads the model once on the GPU (DirectML on Windows: any graphics
card; Core ML on a Mac; else the processor), prints READY <provider>, then for every stdin line {"wav": path} prints one JSON line
{"segments": [{start, end, text}]} or {"error": "..."}. Usage: python parakeet_worker.py <model dir>"""
import json, sys, wave
import numpy as np
import onnxruntime as ort
import onnx_asr

ort.set_default_logger_severity(3)  # no per-node placement warnings
available = ort.get_available_providers()
wanted = [] if sys.argv[2:] == ['cpu'] else [
    p for p in ('CUDAExecutionProvider', 'DmlExecutionProvider', 'CoreMLExecutionProvider') if p in available
]
model = None
for provider in wanted + ['CPUExecutionProvider']:
    try:
        model = onnx_asr.load_model('nemo-parakeet-tdt-0.6b-v2', sys.argv[1], providers=[provider]).with_timestamps()
        break
    except Exception as e:  # a GPU that cannot run it: the next one
        print(f'{provider} failed: {e}', file=sys.stderr)
if model is None:
    print(json.dumps({'error': 'Parakeet could not start on this computer.'}), flush=True)
    sys.exit(1)
print('READY', provider, flush=True)


def segments(result):
    """Word pieces with start times -> lines that end at a sentence end or after ~15 s."""
    out, words, start = [], '', None
    toks, times = list(result.tokens), list(result.timestamps)
    for i, (tok, t) in enumerate(zip(toks, times)):
        if start is None:
            start = t
        words += tok
        nxt = times[i + 1] if i + 1 < len(times) else t + 0.6
        end = tok.strip()
        if (end and end[-1] in '.?!') or nxt - start > 15 or i + 1 == len(toks):
            if words.strip():
                out.append({'start': round(start, 2), 'end': round(nxt, 2), 'text': words.strip()})
            words, start = '', None
    return out


for line in sys.stdin:
    try:
        path = json.loads(line.lstrip('﻿'))['wav']  # a Windows app may send a byte-order mark first
        with wave.open(path) as w:
            audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
        print(json.dumps({'segments': segments(model.recognize(audio, sample_rate=16000))}), flush=True)
    except Exception as e:
        print(json.dumps({'error': str(e)}), flush=True)
