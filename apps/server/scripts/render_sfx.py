"""Render a film's synthesised sound effects (film-crew sound role).

    python render_sfx.py <sound.json> <outDir>

<sound.json> is {"rows": [...]} (or the bare list). Each row with "source": "synth" is rendered with the vendored
sfx.py function named in its "synth", at gain 0 (the mixer applies "gainDb" and "pan"), to <outDir>/<id>.wav
(48 kHz mono PCM). A row's "dur" is the length of the effects that take one (whoosh, rumble, roar).
Prints {"files": [...]} with the paths written. Exit 3 with "unknown synth '<name>'; use one of: ..." for a name
that is not an effect; any other error exits 1.
"""
import inspect, json, os, re, sys
from typing import NoReturn

sys.dont_write_bytecode = True  # importing the vendored module must not leave __pycache__ inside the skill
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'skills', 'lemo-opuscar', 'core', 'audio'))
import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
import sfx  # noqa: E402  (vendored; needs numpy, scipy)

# The effects only: sfx.py's other functions (limit, add, compress, ...) are mixing tools, not sounds.
SYNTHS = sorted(['click', 'clack', 'crash', 'whoosh', 'creak', 'thump', 'step', 'ding', 'pop', 'quindar', 'rumble', 'ignite', 'roar', 'heartbeat'])
ID = re.compile(r'^[A-Za-z0-9_-]+$')


def fail(msg, code=1) -> NoReturn:
    print(msg, file=sys.stderr)
    sys.exit(code)


def main(table, out_dir):
    try:
        data = json.load(open(table, encoding='utf-8'))
    except (OSError, ValueError) as e:
        fail(f'cannot read {table}: {e}')
    rows = data.get('rows') if isinstance(data, dict) else data
    if not isinstance(rows, list):
        fail(f'{table} has no rows: write {{"rows": [{{"id", "layer", "t", "dur", "source", ...}}]}}')
    made = []
    for r in rows:
        if not isinstance(r, dict) or r.get('source') != 'synth':
            continue
        rid, name = r.get('id'), r.get('synth')
        if not isinstance(rid, str) or not ID.match(rid):
            fail(f'row id {rid!r} must be letters, digits, - and _')
        if name not in SYNTHS:
            fail(f"unknown synth '{name}'; use one of: {', '.join(SYNTHS)}", 3)
        fn = getattr(sfx, name)
        args = {}
        if 'd' in inspect.signature(fn).parameters:
            dur = r.get('dur')
            if not isinstance(dur, (int, float)) or isinstance(dur, bool) or not dur > 0:
                fail(f'row {rid}: {name} needs a positive "dur"')
            args['d'] = float(dur)
        try:
            x = np.clip(np.asarray(fn(**args), dtype=np.float32), -1, 1)
        except (ValueError, TypeError, RuntimeError) as e:
            fail(f'cannot render row {rid} ({name}): {type(e).__name__}: {e}')
        os.makedirs(out_dir, exist_ok=True)
        path = os.path.join(out_dir, f'{rid}.wav')
        sf.write(path, x, sfx.SR, subtype='PCM_16')
        made.append(path.replace(os.sep, '/'))
    print(json.dumps({'files': made}))


if __name__ == '__main__':
    if len(sys.argv) != 3:
        fail('usage: render_sfx.py <sound.json> <outDir>', 2)
    main(sys.argv[1], sys.argv[2])
