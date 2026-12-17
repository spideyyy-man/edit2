"""Build the tiny sample-bank fixture the tests use: 3 notes of the vsco2ce violins (low, mid, high; the smallest files).

    .venv-whisper/Scripts/python.exe apps/server/scripts/make-sample-fixture.py <samplesDir> <out>

<out> is laid out like core/audio/instruments/ (vsco2ce/... plus index.json), so the vendored sampler plays it
with sampler.ROOT/INDEX pointed at <out>. The index entry is the real analysed one from <samplesDir>/index.json,
cut down to the copied notes: sampler.build_index would need librosa, which the server's venv does not have.
"""
import json, os, shutil, sys

sys.dont_write_bytecode = True  # importing the vendored sampler must not leave __pycache__ inside the skill

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'skills', 'lemo-opuscar', 'core', 'audio'))
import sampler  # noqa: E402  (vendored; needs numpy, soundfile, scipy, soxr)

INST = 'violins'


def main(samples, out):
    full = json.load(open(os.path.join(samples, 'index.json'), encoding='utf-8'))
    if INST not in full:
        sys.exit(f'x {INST} is not in {samples}/index.json; fetch vsco2ce first')
    zones = sorted((z for z in full[INST]['zones'] if z.get('root') is not None), key=lambda z: z['root'])
    if len(zones) < 3:
        sys.exit(f'x {INST} has only {len(zones)} pitched zones in the index')
    # the smallest file of the low, mid and high thirds keeps the fixture small
    size = lambda z: os.path.getsize(os.path.join(samples, z['f']))
    t = len(zones) // 3
    pick = [min(part, key=size) for part in (zones[:t], zones[t:len(zones) - t], zones[len(zones) - t:])]
    shutil.rmtree(out, ignore_errors=True)
    for z in pick:
        os.makedirs(os.path.dirname(os.path.join(out, z['f'])), exist_ok=True)
        shutil.copyfile(os.path.join(samples, z['f']), os.path.join(out, z['f']))
    with open(os.path.join(out, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump({INST: dict(zones=pick, octave_fix=full[INST].get('octave_fix', 0))}, f, ensure_ascii=False, separators=(',', ':'))
    # prove the fixture plays: the sampler reads ROOT and INDEX at call time (INDEX is computed once at import)
    sampler.ROOT, sampler.INDEX, sampler._IDX = out, os.path.join(out, 'index.json'), None
    x = sampler.note(INST, 'C4', 1.0, vel=.7)
    if not len(x) or not abs(x).max() > 0:
        sys.exit('x the fixture rendered silence')
    print(f'ok {len(pick)} notes ({", ".join(z["f"].rsplit("/", 1)[-1] for z in pick)}), {len(x)} samples rendered')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2]))
