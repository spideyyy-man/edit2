"""Word timings for one voiced line. Usage: align_words.py <wav> <text> <model> <language|''> [--fake-segments <json>].

<wav> is a 16 kHz mono PCM WAV (the caller resamples). Prints JSON {transcript, words: [{text, start, end}], match}
with word times in seconds from the start of the wav. It also prints `scriptWords`: the script's own words (or
characters, when unspaced) timed by the character-count split over the wav's whole duration. A caller that keeps a
line whose transcript never matched uses these, so the line still has words that name its script.

  - Words come from faster-whisper's word timestamps (reusing transcribe.py's WAV loader).
  - `match` is true when >= 90 % of the script's words (lowercase, punctuation stripped, number words as digits)
    appear in the transcript in order. A caller uses it to notice a line the voice garbled.
  - An unspaced script (CJK, Thai, ...) has no words for whisper to time: the segment's time is split across the
    script's characters. A spaced script that whisper returns without word times is split across its words by
    character count. Either way the times are contiguous and span the segment. Rule: whisper's own word times are
    used unless the script is unspaced, or whisper returns <= 1 word time for a multi-word script.

--fake-segments is TEST-ONLY: it replaces the whisper call with the given segments
([{"start", "end", "text", "words": [...]}]) so the split can be tested without a model.
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # `python -I` leaves the script folder off sys.path

UNSPACED = re.compile(r"[฀-໿က-႟ក-៿⺀-鿿豈-﫿]")
NUMBERS = {w: str(i) for i, w in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split())}
NUMBERS.update({"thirty": "30", "forty": "40", "fifty": "50", "sixty": "60", "seventy": "70", "eighty": "80", "ninety": "90"})


def norm(token: str) -> str:
    t = re.sub(r"[^\w]|_", "", token.lower())
    return NUMBERS.get(t, t)


def units(text: str) -> list:
    """The script's words, or its characters when it has no spaces between words."""
    if UNSPACED.search(text):
        return [c for c in text if norm(c)]
    return [w for w in text.split() if norm(w)]


def lcs(a: list, b: list) -> int:
    prev = [0] * (len(b) + 1)
    for x in a:
        cur = [0]
        for j, y in enumerate(b):
            cur.append(prev[j] + 1 if x == y else max(prev[j + 1], cur[j]))
        prev = cur
    return prev[-1]


def split_time(parts: list, start: float, end: float) -> list:
    total = sum(len(p) for p in parts) or 1
    out, seen = [], 0
    for p in parts:
        a = start + (end - start) * seen / total
        seen += len(p)
        out.append({"text": p, "start": round(a, 3), "end": round(start + (end - start) * seen / total, 3)})
    return out


def transcribe(wav: str, model_name: str, language):
    from transcribe import WhisperModel, load_wav  # reuse the 16 kHz WAV decoder; no PyAV
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, _ = model.transcribe(load_wav(wav), language=language, word_timestamps=True, vad_filter=True)
    return [{"start": s.start, "end": s.end, "text": s.text, "words": [{"text": w.word, "start": w.start, "end": w.end} for w in (s.words or [])]} for s in segments]


def wav_seconds(wav: str, fallback: float) -> float:
    import wave
    try:
        with wave.open(wav, "rb") as w:
            return w.getnframes() / w.getframerate()
    except (OSError, EOFError, wave.Error):
        return fallback  # --fake-segments has no wav


def main() -> None:
    args = sys.argv[1:]
    fake = None
    if "--fake-segments" in args:
        i = args.index("--fake-segments")
        fake = json.loads(args[i + 1])
        del args[i:i + 2]
    wav, text, model_name = args[0], args[1], args[2]
    language = args[3] if len(args) > 3 and args[3] else None
    segments = fake if fake is not None else transcribe(wav, model_name, language)
    transcript = " ".join(s["text"].strip() for s in segments).strip()

    script = units(text)
    heard = [norm(w["text"]) for s in segments for w in s.get("words", [])]
    if not script or not segments:
        words = []
    elif UNSPACED.search(text) or (len(script) > 1 and len(heard) <= 1):
        words = split_time(script, segments[0]["start"], segments[-1]["end"])
    else:
        words = [{"text": w["text"].strip(), "start": round(w["start"], 3), "end": round(w["end"], 3)} for s in segments for w in s.get("words", [])]
    spoken = [norm(c) for c in transcript if norm(c)] if UNSPACED.search(text) else [norm(w) for w in transcript.split() if norm(w)]
    match = bool(script) and lcs([norm(u) for u in script], spoken) / len(script) >= 0.9
    script_words = split_time(script, 0.0, wav_seconds(wav, segments[-1]["end"] if segments else 0.0)) if script else []
    json.dump({"transcript": transcript, "words": words, "match": match, "scriptWords": script_words}, sys.stdout)


if __name__ == "__main__":
    main()
