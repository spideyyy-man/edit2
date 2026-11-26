"""Local transcription via faster-whisper. Usage: transcribe.py <wav> <model> [language] [script].

The audio is always a 16 kHz mono PCM WAV (extracted by ffmpeg upstream). We decode it ourselves with the
stdlib `wave` module and hand faster-whisper a float32 numpy array, rather than letting it open the file via
PyAV. That keeps transcription working across PyAV versions (newer PyAV dropped the `metadata_errors` arg
faster-whisper passes to av.open) and across Python versions where a matching PyAV wheel may not exist.

`script` controls caption output script:
  - auto / latin : romanise an Indic-script transcript to Latin letters ("Tanglish" etc.). Latin-script
                   languages (English, etc.) are unaffected. This is what makes Tamil/Hindi/… captions
                   read in English letters instead of the native script.
  - native       : keep whatever script faster-whisper produced.
Romanisation uses aksharamukha (Tamil-aware → ISO 15919), with combining diacritics stripped for a clean
ASCII result. It is a faithful transliteration, not colloquial spelling, and degrades to the native script
if the library or a specific token fails — transcription itself never breaks because of it.
"""
import json
import sys
import unicodedata
import wave

import numpy as np
from faster_whisper import WhisperModel

# faster-whisper / ISO 639-1 language code -> aksharamukha source script name.
INDIC_SCRIPT = {
    "ta": "Tamil", "hi": "Devanagari", "mr": "Devanagari", "ne": "Devanagari", "sa": "Devanagari",
    "te": "Telugu", "kn": "Kannada", "ml": "Malayalam", "bn": "Bengali", "as": "Bengali",
    "gu": "Gujarati", "pa": "Gurmukhi", "or": "Oriya", "si": "Sinhala",
}


def load_wav(path: str) -> np.ndarray:
    """Load a PCM WAV as a mono float32 array in [-1, 1]. Assumes 16 kHz (produced upstream)."""
    with wave.open(path, "rb") as w:
        n_channels = w.getnchannels()
        sampwidth = w.getsampwidth()
        frames = w.readframes(w.getnframes())
    if sampwidth == 2:
        data = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 4:
        data = np.frombuffer(frames, dtype=np.int32).astype(np.float32) / 2147483648.0
    elif sampwidth == 1:
        data = (np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"unsupported sample width {sampwidth}")
    if n_channels > 1:
        data = data.reshape(-1, n_channels).mean(axis=1)
    return np.ascontiguousarray(data, dtype=np.float32)


def make_romanizer(language: str, script_mode: str):
    """Returns a str->str romaniser for an Indic language, or None when romanisation does not apply."""
    if script_mode not in ("auto", "latin"):
        return None
    src = INDIC_SCRIPT.get((language or "").lower())
    if not src:
        return None
    try:
        from aksharamukha import transliterate
    except Exception:
        return None

    def rom(text: str) -> str:
        if not text or not text.strip():
            return text
        try:
            iso = transliterate.process(src, "ISO", text)
            # Drop combining diacritics -> clean ASCII "Tanglish".
            return "".join(c for c in unicodedata.normalize("NFKD", iso) if not unicodedata.combining(c))
        except Exception:
            return text  # never let a single token break transcription

    # Prove it imports/works once; if it throws we fall back to native script.
    try:
        rom("அ")  # Tamil letter A — harmless probe
    except Exception:
        return None
    return rom


def main() -> None:
    wav, model_name = sys.argv[1], sys.argv[2]
    language = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
    script_mode = (sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else "auto").lower()
    audio = load_wav(wav)
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, info = model.transcribe(audio, language=language, word_timestamps=True, vad_filter=True)
    rom = make_romanizer(info.language, script_mode)
    tx = (lambda s: s) if rom is None else rom
    out = []
    for s in segments:
        out.append({
            "start": round(s.start, 3),
            "end": round(s.end, 3),
            "text": tx(s.text.strip()),
            "words": [{"text": tx(w.word.strip()), "start": round(w.start, 3), "end": round(w.end, 3)} for w in (s.words or [])],
        })
    json.dump({
        "provider": "faster-whisper",
        "language": info.language,
        "script": ("latin" if rom is not None else "native"),
        "segments": out,
    }, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
