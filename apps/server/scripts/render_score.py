"""Render a film's sampled score (film-crew rhythm role).

    python render_score.py <score.json> <out.wav> <samplesDir> <durationSec>

<score.json> is {"events": [...]} (or the bare list): sampler events, each {t, inst, pitch, dur, vel, pan[, gain]}.
Renders them with the vendored sampler at 48 kHz stereo, limits, pads or cuts to <durationSec>, writes <out.wav>
and prints {"seconds", "lowBandDb", "restDb"} (power of 20-120 Hz and of everything above, in dB).
Exit 3 with "samples missing: <lib>" when an instrument's library is not in <samplesDir>.
"""
import json, os, sys
from typing import NoReturn

sys.dont_write_bytecode = True  # importing the vendored sampler must not leave __pycache__ inside the skill
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'skills', 'lemo-opuscar', 'core', 'audio'))
import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
import sampler as S  # noqa: E402  (vendored; needs numpy, soundfile, scipy, soxr)
from sfx import SR, limit  # noqa: E402

FADE = 0.05  # s; a cut score must not end on a click


def fail(msg, code=1) -> NoReturn:
    print(msg, file=sys.stderr)
    sys.exit(code)


def band_db(x):
    """Power of the mono mix in 20-120 Hz and above 120 Hz, in dB (floored at -120)."""
    p = np.abs(np.fft.rfft(x.mean(axis=1))) ** 2
    f = np.fft.rfftfreq(len(x), 1 / SR)
    db = lambda v: round(float(10 * np.log10(max(v, 1e-12))), 2)
    return db(p[(f >= 20) & (f < 120)].sum() / len(x) ** 2), db(p[f >= 120].sum() / len(x) ** 2)


def main(score, out, samples, duration):
    try:
        data = json.load(open(score, encoding='utf-8'))
    except (OSError, ValueError) as e:
        fail(f'cannot read {score}: {e}')
    events = data.get('events') if isinstance(data, dict) else data
    if not isinstance(events, list) or not events:
        fail(f'{score} has no events: write {{"events": [{{t, inst, pitch, dur, vel, pan}}]}}')
    if not duration > 0:
        fail('durationSec must be positive')
    # The vendored sampler computes INDEX from ROOT at import, so point both (and drop any cached index).
    S.ROOT, S.INDEX, S._IDX = samples, os.path.join(samples, 'index.json'), None
    index = S._load_index()
    for e in events:
        inst = e.get('inst') if isinstance(e, dict) else e[1] if isinstance(e, (list, tuple)) and len(e) > 1 else None
        if inst not in S.REG:
            fail(f'unknown instrument {inst!r}')
        src = S.REG[inst]['src']
        lib = (src[0] if isinstance(src, tuple) else src).split('/')[0]
        if not os.path.isdir(os.path.join(samples, lib)) or inst not in index:
            fail(f'samples missing: {lib}', 3)
    try:
        mix = S.render(events, duration + 3)  # room for the tail of a note that starts near the end
    except (KeyError, ValueError, TypeError, RuntimeError) as e:
        fail(f'cannot render {score}: {type(e).__name__}: {e}')
    n = int(round(duration * SR))
    mix = mix[:n] if len(mix) >= n else np.pad(mix, ((0, n - len(mix)), (0, 0)))
    mix = np.stack([limit(mix[:, 0], .95), limit(mix[:, 1], .95)], 1).astype(np.float32)
    k = min(n, int(FADE * SR))
    mix[n - k:] *= np.linspace(1, 0, k, dtype=np.float32)[:, None]
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    sf.write(out, mix, SR, subtype='PCM_16')
    low, rest = band_db(mix)
    print(json.dumps({'seconds': round(n / SR, 3), 'lowBandDb': low, 'restDb': rest}))


if __name__ == '__main__':
    if len(sys.argv) != 5:
        fail('usage: render_score.py <score.json> <out.wav> <samplesDir> <durationSec>', 2)
    try:
        dur = float(sys.argv[4])
    except ValueError:
        fail('durationSec must be a number', 2)
    main(sys.argv[1], sys.argv[2], sys.argv[3], dur)
