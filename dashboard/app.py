"""
Piper TTS Dashboard — FastAPI Backend
Serves voice data, handles synthesis, and manages generated audio files.
"""

import io
import json
import os
import shutil
import time
import uuid
import wave
import asyncio
import logging
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.request import urlopen

from fastapi import FastAPI, HTTPException, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

_DIR = Path(__file__).parent
_PROJECT_ROOT = _DIR.parent
_VOICES_JSON = _PROJECT_ROOT / "src" / "python_run" / "piper" / "voices.json"
_DEFAULT_OUTPUT_DIR = _DIR / "output"
_DEFAULT_MODELS_DIR = _DIR / "models"
_STATIC_DIR = _DIR / "static"

_DEFAULT_OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
_DEFAULT_MODELS_DIR.mkdir(parents=True, exist_ok=True)

HF_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/main/{file}?download=true"

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("piper-dashboard")

# ---------------------------------------------------------------------------
# Previews & Localization
# ---------------------------------------------------------------------------
_PREVIEWS_DIR = _DEFAULT_OUTPUT_DIR / "previews"
_PREVIEWS_DIR.mkdir(parents=True, exist_ok=True)

PREVIEW_SENTENCES = {
    "en": "This is a sample of my voice.",
    "hi": "यह मेरी आवाज़ का एक नमूना है।",
    "ne": "यो मेरो आवाजको नमूना हो।",
    "es": "Esta es una muestra de mi voz.",
    "fr": "Ceci est un aperçu de ma voix.",
    "de": "Dies ist eine Vorschau meiner Stimme.",
    "it": "Questa è un'anteprima della mia voce.",
    "pt": "Esta é uma amostra da minha voz.",
    "ru": "Это пример моего голоса.",
    "zh": "这是我的声音样本。",
    "ja": "これは私の声のサンプルです。",
    "default": "Audio preview generated successfully."
}

# ---------------------------------------------------------------------------
# In-memory state
# ---------------------------------------------------------------------------

# task_id -> {status, progress, message, output_file}
tasks: Dict[str, Dict[str, Any]] = {}

# User-configurable save directory (persisted in session)
save_directory: str = str(_DEFAULT_OUTPUT_DIR)

# ---------------------------------------------------------------------------
# FastAPI App
# ---------------------------------------------------------------------------

app = FastAPI(title="Piper TTS Dashboard", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Serve static frontend
if _STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(_STATIC_DIR)), name="static")

# ---------------------------------------------------------------------------
# Pydantic Models
# ---------------------------------------------------------------------------

class SynthesizeRequest(BaseModel):
    voice_key: str
    text: str
    speaker_id: Optional[int] = None
    length_scale: Optional[float] = None
    noise_scale: Optional[float] = None
    noise_w: Optional[float] = None
    sentence_silence: Optional[float] = 0.2

class SaveDirRequest(BaseModel):
    path: str

# ---------------------------------------------------------------------------
# Helper functions
# ---------------------------------------------------------------------------

def load_voices() -> Dict[str, Any]:
    """Load the full voice catalog from the bundled voices.json."""
    with open(_VOICES_JSON, "r", encoding="utf-8") as f:
        return json.load(f)

def download_voice_model(voice_key: str, voices: Dict[str, Any]) -> Path:
    """Download the ONNX model + config for a voice if not already cached."""
    voice_info = voices[voice_key]
    files = voice_info["files"]

    model_path = None
    for file_rel, file_meta in files.items():
        filename = Path(file_rel).name
        if filename.endswith("MODEL_CARD"):
            continue

        dest = _DEFAULT_MODELS_DIR / filename
        if dest.exists() and dest.stat().st_size == file_meta["size_bytes"]:
            if filename.endswith(".onnx") and not filename.endswith(".onnx.json"):
                model_path = dest
            continue

        url = HF_URL.format(file=file_rel)
        logger.info("Downloading %s -> %s", url, dest)
        with urlopen(url) as resp, open(dest, "wb") as out:
            shutil.copyfileobj(resp, out)

        if filename.endswith(".onnx") and not filename.endswith(".onnx.json"):
            model_path = dest

    if model_path is None:
        # Find it from disk
        for file_rel in files:
            filename = Path(file_rel).name
            if filename.endswith(".onnx") and not filename.endswith(".onnx.json"):
                model_path = _DEFAULT_MODELS_DIR / filename
                break

    return model_path


def run_synthesis(task_id: str, voice_key: str, text: str,
                  speaker_id: Optional[int], length_scale: Optional[float],
                  noise_scale: Optional[float], noise_w: Optional[float],
                  sentence_silence: Optional[float]):
    """Background task: download model if needed, run TTS, save as MP3."""
    try:
        tasks[task_id]["status"] = "downloading"
        tasks[task_id]["message"] = "Downloading voice model..."
        tasks[task_id]["progress"] = 10

        voices = load_voices()
        if voice_key not in voices:
            tasks[task_id]["status"] = "error"
            tasks[task_id]["message"] = f"Voice '{voice_key}' not found."
            return

        model_path = download_voice_model(voice_key, voices)

        tasks[task_id]["status"] = "synthesizing"
        tasks[task_id]["message"] = "Loading voice model..."
        tasks[task_id]["progress"] = 30

        from piper import PiperVoice

        config_path = Path(str(model_path) + ".json")
        voice = PiperVoice.load(str(model_path), config_path=str(config_path))




        tasks[task_id]["message"] = "Generating speech..."
        tasks[task_id]["progress"] = 50

        # ---- Collect audio using the correct API for piper-tts 1.2.0 ----
        from piper.config import SynthesisConfig
        
        syn_config = SynthesisConfig(
            speaker_id=speaker_id,
            length_scale=length_scale,
            noise_scale=noise_scale,
            noise_w_scale=noise_w,
        )

        audio_chunks = []
        sample_rate = voice.config.sample_rate
        
        # Calculate silence bytes if needed
        silence_bytes = b""
        if sentence_silence and sentence_silence > 0:
            num_silence_samples = int(sentence_silence * sample_rate)
            silence_bytes = b"\x00" * (num_silence_samples * 2) # 16-bit mono

        for chunk in voice.synthesize(text, syn_config=syn_config):
            audio_chunks.append(chunk.audio_int16_bytes)
            if silence_bytes:
                audio_chunks.append(silence_bytes)

        raw_audio = b"".join(audio_chunks)
        logger.info("Total PCM audio: %d bytes", len(raw_audio))

        if len(raw_audio) == 0:
            tasks[task_id]["status"] = "error"
            tasks[task_id]["message"] = "Synthesis produced no audio. Check model/text."
            return

        # ---- Build proper WAV in memory from raw PCM ----
        wav_buffer = io.BytesIO()
        with wave.open(wav_buffer, "wb") as wf:
            wf.setnchannels(1)        # mono
            wf.setsampwidth(2)         # 16-bit
            wf.setframerate(sample_rate)
            wf.writeframes(raw_audio)

        wav_buffer.seek(0)
        logger.info("WAV buffer size: %d bytes", wav_buffer.getbuffer().nbytes)

        tasks[task_id]["message"] = "Converting to MP3..."
        tasks[task_id]["progress"] = 80

        # ---- Convert WAV -> MP3 using pydub ----
        from pydub import AudioSegment

        audio_segment = AudioSegment.from_wav(wav_buffer)

        out_dir = Path(save_directory)
        out_dir.mkdir(parents=True, exist_ok=True)

        timestamp = int(time.time() * 1000)
        safe_key = voice_key.replace("/", "_")
        filename = f"{safe_key}_{timestamp}.mp3"
        out_path = out_dir / filename

        audio_segment.export(str(out_path), format="mp3", bitrate="192k")

        file_size = out_path.stat().st_size
        logger.info("MP3 saved: %s (%d bytes)", out_path, file_size)

        tasks[task_id]["progress"] = 100
        tasks[task_id]["status"] = "done"
        tasks[task_id]["message"] = "Complete!"
        tasks[task_id]["output_file"] = filename

    except Exception as e:
        logger.exception("Synthesis failed for task %s", task_id)
        tasks[task_id]["status"] = "error"
        tasks[task_id]["message"] = str(e)

# ---------------------------------------------------------------------------
# API Routes
# ---------------------------------------------------------------------------

@app.get("/")
async def index():
    return FileResponse(str(_STATIC_DIR / "index.html"))


@app.get("/api/voices")
async def get_voices_list(language: Optional[str] = None, quality: Optional[str] = None):
    """Return the full voice catalog, optionally filtered."""
    voices = load_voices()
    result = []
    for key, info in voices.items():
        lang = info.get("language", {})
        entry = {
            "key": key,
            "name": info.get("name", key),
            "language_code": lang.get("code", ""),
            "language_english": lang.get("name_english", ""),
            "language_native": lang.get("name_native", ""),
            "language_family": lang.get("family", ""),
            "country": lang.get("country_english", ""),
            "quality": info.get("quality", ""),
            "num_speakers": info.get("num_speakers", 1),
            "speaker_id_map": info.get("speaker_id_map", {}),
        }

        # Apply filters
        if language:
            lang_lower = language.lower()
            if (lang_lower not in entry["language_english"].lower() and
                lang_lower not in entry["language_native"].lower() and
                lang_lower not in entry["language_code"].lower() and
                lang_lower not in entry["language_family"].lower() and
                lang_lower not in entry["country"].lower()):
                continue
        if quality and quality.lower() != entry["quality"].lower():
            continue

        result.append(entry)

    return {"voices": result, "total": len(result)}


@app.get("/api/languages")
async def get_languages():
    """Return a deduplicated list of available languages."""
    voices = load_voices()
    langs = {}
    for info in voices.values():
        lang = info.get("language", {})
        code = lang.get("code", "")
        if code and code not in langs:
            langs[code] = {
                "code": code,
                "name_english": lang.get("name_english", ""),
                "name_native": lang.get("name_native", ""),
                "family": lang.get("family", ""),
                "country": lang.get("country_english", ""),
            }
    return {"languages": sorted(langs.values(), key=lambda x: x["name_english"])}


@app.post("/api/synthesize")
async def synthesize(req: SynthesizeRequest, background_tasks: BackgroundTasks):
    """Start a TTS generation task in the background."""
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="Text cannot be empty.")

    task_id = str(uuid.uuid4())
    tasks[task_id] = {
        "status": "queued",
        "progress": 0,
        "message": "Queued...",
        "output_file": None,
    }

    background_tasks.add_task(
        run_synthesis, task_id, req.voice_key, req.text,
        req.speaker_id, req.length_scale, req.noise_scale,
        req.noise_w, req.sentence_silence,
    )

    return {"task_id": task_id}


@app.get("/api/task/{task_id}")
async def get_task_status(task_id: str):
    """Poll the progress of a synthesis task."""
    if task_id not in tasks:
        raise HTTPException(status_code=404, detail="Task not found.")
    return tasks[task_id]


@app.get("/api/files")
async def list_files():
    """List all generated audio files in the save directory."""
    out_dir = Path(save_directory)
    if not out_dir.exists():
        return {"files": []}

    files = []
    for ext in ("*.mp3", "*.wav"):
        for f in out_dir.glob(ext):
            files.append({
                "name": f.name,
                "size_bytes": f.stat().st_size,
                "created": f.stat().st_mtime,
            })
    files.sort(key=lambda x: x["created"], reverse=True)
    return {"files": files}


@app.get("/api/files/{filename}")
async def serve_file(filename: str):
    """Stream/download a generated audio file."""
    file_path = Path(save_directory) / filename
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="File not found.")
    media_type = "audio/mpeg" if filename.endswith(".mp3") else "audio/wav"
    return FileResponse(str(file_path), media_type=media_type, filename=filename)


@app.delete("/api/files/{filename}")
async def delete_file(filename: str):
    """Delete a generated WAV file."""
    file_path = Path(save_directory) / filename
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="File not found.")
    file_path.unlink()
    return {"deleted": filename}


@app.get("/api/settings")
async def get_settings():
    return {"save_directory": save_directory}


@app.post("/api/settings/save-dir")
async def set_save_dir(req: SaveDirRequest):
    global save_directory
    p = Path(req.path)
    p.mkdir(parents=True, exist_ok=True)
    save_directory = str(p.resolve())
    return {"save_directory": save_directory}


# ---------------------------------------------------------------------------
# Previews
# ---------------------------------------------------------------------------

def sync_preview_synthesis(voice_key: str, voices: dict, preview_file: Path):
    """Synchronous helper to generate and cache a voice preview."""
    model_path = download_voice_model(voice_key, voices)
    from piper import PiperVoice
    config_path = Path(str(model_path) + ".json")
    voice = PiperVoice.load(str(model_path), config_path=str(config_path))
    
    lang_family = voices[voice_key]["language"]["family"]
    text = PREVIEW_SENTENCES.get(lang_family, PREVIEW_SENTENCES["default"])
    
    audio_chunks = []
    for chunk in voice.synthesize(text):
        audio_chunks.append(chunk.audio_int16_bytes)
    
    raw_audio = b"".join(audio_chunks)
    
    wav_buffer = io.BytesIO()
    with wave.open(wav_buffer, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(voice.config.sample_rate)
        wf.writeframes(raw_audio)
    
    from pydub import AudioSegment
    wav_buffer.seek(0)
    audio_segment = AudioSegment.from_wav(wav_buffer)
    audio_segment.export(str(preview_file), format="mp3", bitrate="192k")


@app.get("/api/preview/{voice_key}")
async def get_preview(voice_key: str):
    """Get a preview audio for a voice, generating and caching it if needed."""
    preview_file = _PREVIEWS_DIR / f"{voice_key}.mp3"
    
    if not preview_file.exists():
        voices = load_voices()
        if voice_key not in voices:
            raise HTTPException(status_code=404, detail="Voice not found.")
        
        # Generate in thread to avoid blocking
        await asyncio.to_thread(sync_preview_synthesis, voice_key, voices, preview_file)
        
    return FileResponse(str(preview_file), media_type="audio/mpeg", filename=f"{voice_key}.mp3")


# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8787)
