"""
Split Shorts Studio — локальный бэкенд.

Запуск:  python server.py   ->  http://localhost:8000

* FastAPI + Uvicorn отдают фронтенд (static/) и API.
* FFmpeg (системный) — извлечение аудио, сборка split-screen, вшивание .ass субтитров.
* faster-whisper — локальное распознавание речи с пословными таймингами.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import uuid
import webbrowser
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Dict, List, Optional

import uvicorn
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# --------------------------------------------------------------------------- #
#  Пути и настройки
# --------------------------------------------------------------------------- #
BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
UPLOAD_DIR = BASE_DIR / "uploads"
OUTPUT_DIR = BASE_DIR / "output"
TEMP_DIR = BASE_DIR / "temp"
FONTS_DIR = BASE_DIR / "fonts"

for _d in (STATIC_DIR, UPLOAD_DIR, OUTPUT_DIR, TEMP_DIR, FONTS_DIR):
    _d.mkdir(parents=True, exist_ok=True)

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8000"))

FFMPEG = os.environ.get("FFMPEG_BINARY") or shutil.which("ffmpeg") or "ffmpeg"
FFPROBE = os.environ.get("FFPROBE_BINARY") or shutil.which("ffprobe") or "ffprobe"

ALLOWED_VIDEO_EXT = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".mpg", ".mpeg", ".ts"}
RESOLUTION_RE = re.compile(r"^(\d{2,4})x(\d{2,4})$")
MIN_SIDE, MAX_SIDE = 240, 4096
ALLOWED_MODELS = {"tiny", "base", "small", "medium"}
FILE_ID_RE = re.compile(r"^[0-9a-f]{32}\.[a-z0-9]{1,5}$")
OUTPUT_NAME_RE = re.compile(r"^[\w\-.]+\.mp4$")

# Вертикальная позиция субтитров (доля высоты кадра). "center" = стык двух видео.
POSITION_FRACTIONS = {"top": 0.18, "bottom": 0.82}

DEFAULT_FONTS = [
    "Arial", "Arial Black", "Impact", "Verdana", "Tahoma", "Trebuchet MS",
    "Segoe UI", "Georgia", "Times New Roman", "Comic Sans MS", "Courier New",
]


# --------------------------------------------------------------------------- #
#  CUDA DLL (Windows): подхватываем библиотеки из pip-пакетов nvidia-*
# --------------------------------------------------------------------------- #
def _setup_cuda_dlls() -> None:
    if os.name != "nt":
        return
    seen = set()
    for sp in list(sys.path):
        nvidia_dir = Path(sp) / "nvidia"
        if not nvidia_dir.is_dir():
            continue
        for bin_dir in nvidia_dir.glob("*/bin"):
            p = str(bin_dir.resolve())
            if p in seen:
                continue
            seen.add(p)
            try:
                os.add_dll_directory(p)
            except (OSError, AttributeError):
                pass
            os.environ["PATH"] = p + os.pathsep + os.environ.get("PATH", "")


_setup_cuda_dlls()


# --------------------------------------------------------------------------- #
#  Утилиты FFmpeg
# --------------------------------------------------------------------------- #
def _run(cmd: List[str], timeout: Optional[float] = None) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=timeout, cwd=str(BASE_DIR),
        )
    except FileNotFoundError:
        raise RuntimeError(
            f"Не найден исполняемый файл '{cmd[0]}'. Установите FFmpeg и добавьте его в PATH "
            f"(или задайте переменные окружения FFMPEG_BINARY / FFPROBE_BINARY)."
        )


@lru_cache(maxsize=1)
def ffmpeg_version() -> Optional[str]:
    try:
        r = _run([FFMPEG, "-hide_banner", "-version"], timeout=15)
    except Exception:
        return None
    if r.returncode != 0:
        return None
    first = (r.stdout or "").splitlines()[:1]
    return first[0] if first else "ffmpeg"


@lru_cache(maxsize=1)
def nvenc_available() -> bool:
    """Пробное кодирование крошечного ролика через h264_nvenc."""
    if not ffmpeg_version():
        return False
    cmd = [
        FFMPEG, "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=black:s=256x256:r=30:d=0.3",
        "-c:v", "h264_nvenc", "-preset", "p4", "-f", "null", "-",
    ]
    try:
        r = _run(cmd, timeout=30)
        return r.returncode == 0
    except Exception:
        return False


def _parse_rate(rate: Optional[str]) -> float:
    if not rate or rate in ("0/0", "N/A"):
        return 0.0
    try:
        if "/" in rate:
            num, den = rate.split("/", 1)
            den_f = float(den)
            return float(num) / den_f if den_f else 0.0
        return float(rate)
    except ValueError:
        return 0.0


def probe(path: Path) -> Dict:
    cmd = [
        FFPROBE, "-v", "error",
        "-show_entries",
        "format=duration:stream=codec_type,width,height,r_frame_rate,avg_frame_rate,duration"
        ":stream_tags=rotate:stream_side_data=rotation",
        "-of", "json", str(path),
    ]
    r = _run(cmd, timeout=60)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or "").strip() or "ffprobe завершился с ошибкой")
    data = json.loads(r.stdout or "{}")
    streams = data.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    if not video:
        raise RuntimeError("в файле нет видеодорожки")
    duration = 0.0
    try:
        duration = float(data.get("format", {}).get("duration") or 0)
    except (TypeError, ValueError):
        duration = 0.0
    if duration <= 0:
        try:
            duration = float(video.get("duration") or 0)
        except (TypeError, ValueError):
            duration = 0.0
    fps = _parse_rate(video.get("avg_frame_rate")) or _parse_rate(video.get("r_frame_rate")) or 30.0
    width, height = int(video.get("width") or 0), int(video.get("height") or 0)
    # Видео с телефонов часто хранятся «лёжа» + метаданные поворота: FFmpeg поворачивает
    # кадры автоматически, поэтому отдаём уже «экранные» размеры.
    rotation = 0.0
    try:
        rotation = float((video.get("tags") or {}).get("rotate") or 0)
    except (TypeError, ValueError):
        rotation = 0.0
    for sd in video.get("side_data_list") or []:
        if "rotation" in sd:
            try:
                rotation = float(sd["rotation"])
            except (TypeError, ValueError):
                pass
    if int(round(abs(rotation))) % 180 == 90:
        width, height = height, width
    return {
        "duration": round(duration, 3),
        "width": width,
        "height": height,
        "fps": round(fps, 3),
        "has_audio": any(s.get("codec_type") == "audio" for s in streams),
    }


def resolve_upload(file_id: str) -> Path:
    if not FILE_ID_RE.match(file_id or ""):
        raise HTTPException(400, "Некорректный идентификатор файла")
    path = UPLOAD_DIR / file_id
    if not path.is_file():
        raise HTTPException(404, "Файл не найден — загрузите видео заново")
    return path


# --------------------------------------------------------------------------- #
#  Шрифты из папки fonts/ (для превью и для libass через fontsdir)
# --------------------------------------------------------------------------- #
def read_font_family(path: Path) -> Optional[str]:
    """Минимальный парсер таблицы 'name' TTF/OTF — достаёт Font Family (nameID 1)."""
    try:
        data = path.read_bytes()
        if len(data) < 12:
            return None
        num_tables = struct.unpack(">H", data[4:6])[0]
        for i in range(num_tables):
            rec = data[12 + 16 * i: 28 + 16 * i]
            if len(rec) < 16:
                break
            tag, _checksum, offset, _length = struct.unpack(">4sIII", rec)
            if tag != b"name":
                continue
            _fmt, count, str_offset = struct.unpack(">HHH", data[offset:offset + 6])
            best, best_score = None, -1
            for j in range(count):
                base = offset + 6 + 12 * j
                pid, eid, lid, nid, length, off = struct.unpack(">HHHHHH", data[base:base + 12])
                if nid != 1:
                    continue
                start = offset + str_offset + off
                raw = data[start:start + length]
                try:
                    name = raw.decode("utf-16-be") if pid in (0, 3) else raw.decode("latin-1")
                except UnicodeDecodeError:
                    continue
                score = (2 if pid == 3 else 1) + (2 if lid in (0x409, 0) else 0)
                if name.strip() and score > best_score:
                    best, best_score = name.strip(), score
            return best
    except Exception:
        return None
    return None


def custom_fonts() -> List[Dict[str, str]]:
    result, seen = [], set()
    for p in sorted(FONTS_DIR.iterdir()):
        if p.suffix.lower() not in (".ttf", ".otf"):
            continue
        family = read_font_family(p) or p.stem
        if family in seen:
            continue
        seen.add(family)
        result.append({"family": family, "url": f"/fonts/{p.name}"})
    return result


# --------------------------------------------------------------------------- #
#  faster-whisper
# --------------------------------------------------------------------------- #
_models: Dict[tuple, object] = {}
_model_lock = threading.Lock()
_transcribe_lock = threading.Lock()


def whisper_installed() -> bool:
    return importlib.util.find_spec("faster_whisper") is not None


@lru_cache(maxsize=1)
def cuda_available() -> bool:
    try:
        import ctranslate2  # noqa: WPS433
        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def get_model(name: str, device: str):
    key = (name, device)
    with _model_lock:
        if key in _models:
            return _models[key]
        from faster_whisper import WhisperModel  # noqa: WPS433
        compute_type = "float16" if device == "cuda" else "int8"
        print(f"[whisper] загрузка модели '{name}' на {device} ({compute_type})…", flush=True)
        model = WhisperModel(name, device=device, compute_type=compute_type)
        _models[key] = model
        return model


def _load_wav_float32(audio_path: Path):
    """Читает 16-bit mono 16kHz WAV в float32 ndarray (в обход PyAV/av.open)."""
    import wave
    import numpy as np  # noqa: WPS433

    with wave.open(str(audio_path), "rb") as wf:
        frames = wf.readframes(wf.getnframes())
    return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0


def run_whisper(audio_path: Path, model_name: str, language: Optional[str]):
    if not whisper_installed():
        raise RuntimeError("Пакет faster-whisper не установлен: pip install faster-whisper")
    audio = _load_wav_float32(audio_path)
    devices = ["cuda", "cpu"] if cuda_available() else ["cpu"]
    last_error: Optional[Exception] = None
    for device in devices:
        try:
            model = get_model(model_name, device)
            segments, info = model.transcribe(
                audio,
                language=language or None,
                word_timestamps=True,
                vad_filter=True,
                beam_size=5,
            )
            words = []
            # segments — генератор: ошибки CUDA (cuDNN/cuBLAS) всплывают именно здесь
            for seg in segments:
                for w in (seg.words or []):
                    text = (w.word or "").strip()
                    if not text:
                        continue
                    words.append({"start": float(w.start), "end": float(w.end), "word": text})
            return words, info.language, device
        except Exception as exc:  # фолбэк на CPU
            last_error = exc
            print(f"[whisper] ошибка на {device}: {exc}", flush=True)
            if device == "cuda":
                with _model_lock:
                    _models.pop((model_name, device), None)
    raise RuntimeError(f"Ошибка распознавания: {last_error}")


# --------------------------------------------------------------------------- #
#  Генерация .ass субтитров (karaoke-highlight)
# --------------------------------------------------------------------------- #
def hex_to_ass(color: str, alpha: int = 0) -> str:
    c = (color or "#FFFFFF").strip().lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if not re.fullmatch(r"[0-9a-fA-F]{6}", c):
        c = "FFFFFF"
    r, g, b = c[0:2], c[2:4], c[4:6]
    return f"&H{alpha:02X}{b}{g}{r}".upper()


def hex_to_ass_inline(color: str) -> str:
    return hex_to_ass(color)[4:]  # BBGGRR


def ass_time(t: float) -> str:
    cs = int(round(max(0.0, t) * 100))
    h, rem = divmod(cs, 360000)
    m, rem = divmod(rem, 6000)
    s, c = divmod(rem, 100)
    return f"{h}:{m:02d}:{s:02d}.{c:02d}"


def ass_escape(text: str) -> str:
    return (
        text.replace("\\", "/").replace("{", "(").replace("}", ")")
        .replace("\r", " ").replace("\n", " ")
    )


def build_chunks(words: List[Dict], max_words: int) -> List[List[Dict]]:
    """Разбивает слова на фразы. Алгоритм идентичен rebuildChunks() во фронтенде."""
    max_words = max(1, int(max_words))
    chunks: List[List[Dict]] = []
    cur: List[Dict] = []
    for w in words:
        text = (w["word"] or "").strip()
        if not text:
            continue
        if cur:
            prev = cur[-1]
            if (
                len(cur) >= max_words
                or w["start"] - prev["end"] > 0.6
                or prev["text"][-1] in ".!?…"
            ):
                chunks.append(cur)
                cur = []
        cur.append({"text": text, "start": w["start"], "end": w["end"]})
    if cur:
        chunks.append(cur)
    for chunk in chunks:
        for i, x in enumerate(chunk):
            x["ev_start"] = x["start"]
            x["ev_end"] = chunk[i + 1]["start"] if i + 1 < len(chunk) else x["end"]
            if x["ev_end"] < x["ev_start"] + 0.05:
                x["ev_end"] = x["ev_start"] + 0.05
    return chunks


def write_ass(path: Path, words: List[Dict], style: "SubStyle", width: int, height: int, split: float) -> int:
    font = re.sub(r"[,\r\n]", " ", style.font).strip() or "Arial"
    primary = hex_to_ass(style.color)
    outline = hex_to_ass(style.outline_color)
    active = hex_to_ass_inline(style.active_color)
    bold = -1 if style.bold else 0
    margin_lr = int(width * 0.06)

    if style.position == "center":
        y_frac = split
    else:
        y_frac = POSITION_FRACTIONS.get(style.position, split)
    pos_x, pos_y = width // 2, int(round(height * y_frac))
    pop = "\\fscx115\\fscy115" if style.pop else ""

    header = (
        "[Script Info]\n"
        "; Generated by Split Shorts Studio\n"
        "ScriptType: v4.00+\n"
        f"PlayResX: {width}\n"
        f"PlayResY: {height}\n"
        "WrapStyle: 0\n"
        "ScaledBorderAndShadow: yes\n"
        "YCbCr Matrix: TV.709\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Default,{font},{int(style.size)},{primary},{primary},{outline},&H80000000,"
        f"{bold},0,0,0,100,100,0,0,1,{style.outline_width:g},0,5,{margin_lr},{margin_lr},0,1\n\n"
        "[Events]\n"
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )

    lines = []
    for chunk in build_chunks(words, style.max_words):
        for i, x in enumerate(chunk):
            parts = []
            for j, other in enumerate(chunk):
                t = ass_escape(other["text"].upper() if style.uppercase else other["text"])
                if j == i:
                    parts.append(f"{{\\c&H{active}&{pop}}}{t}{{\\r}}")
                else:
                    parts.append(t)
            text = f"{{\\pos({pos_x},{pos_y})}}" + " ".join(parts)
            lines.append(
                f"Dialogue: 0,{ass_time(x['ev_start'])},{ass_time(x['ev_end'])},Default,,0,0,0,,{text}"
            )

    path.write_text(header + "\n".join(lines) + "\n", encoding="utf-8")
    return len(lines)


# --------------------------------------------------------------------------- #
#  Модели запросов
# --------------------------------------------------------------------------- #
class TranscribeRequest(BaseModel):
    file_id: str
    start: float = 0.0
    end: Optional[float] = None
    model: str = "small"
    language: Optional[str] = None


class Word(BaseModel):
    start: float
    end: float
    word: str


class SubStyle(BaseModel):
    font: str = "Arial"
    size: int = Field(80, ge=8, le=400)
    color: str = "#FFFFFF"
    active_color: str = "#FFD400"
    outline_color: str = "#000000"
    outline_width: float = Field(5, ge=0, le=40)
    position: str = "center"  # center | top | bottom
    max_words: int = Field(3, ge=1, le=20)
    uppercase: bool = True
    bold: bool = True
    pop: bool = True


class Framing(BaseModel):
    """Какая часть исходного видео попадает в свою половину шортса."""
    mode: str = "cover"          # cover — заполнить (с обрезкой) | contain — вписать целиком
    zoom: float = Field(1.0, ge=0.25, le=8.0)
    x: float = Field(0.5, ge=0.0, le=1.0)   # 0 = левый край, 0.5 = центр, 1 = правый
    y: float = Field(0.5, ge=0.0, le=1.0)   # 0 = верх, 1 = низ
    background: str = "blur"     # blur | black — чем заполнять пустые поля
    crop_left: float = Field(0.0, ge=0.0, le=0.9)
    crop_right: float = Field(0.0, ge=0.0, le=0.9)
    crop_top: float = Field(0.0, ge=0.0, le=0.9)
    crop_bottom: float = Field(0.0, ge=0.0, le=0.9)


class RenderRequest(BaseModel):
    top_id: str
    bottom_id: str
    resolution: str = "1080x1920"
    split: float = 0.5
    trim_start: float = 0.0
    trim_end: Optional[float] = None
    bottom_start: float = 0.0
    top_frame: Framing = Field(default_factory=Framing)
    bottom_frame: Framing = Field(default_factory=Framing)
    words: List[Word] = Field(default_factory=list)
    style: SubStyle = Field(default_factory=SubStyle)
    subtitles_enabled: bool = True


def parse_resolution(value: str):
    m = RESOLUTION_RE.match((value or "").strip().lower())
    if not m:
        raise HTTPException(400, "Разрешение должно быть в формате ШИРИНАxВЫСОТА, например 1080x1920")
    w, h = int(m.group(1)), int(m.group(2))
    if not (MIN_SIDE <= w <= MAX_SIDE and MIN_SIDE <= h <= MAX_SIDE):
        raise HTTPException(400, f"Стороны кадра должны быть от {MIN_SIDE} до {MAX_SIDE} px")
    return w // 2 * 2, h // 2 * 2


def _even(v: float) -> int:
    return max(2, int(round(v / 2.0)) * 2)


def pane_filter(inp: str, out: str, src_w: int, src_h: int, pane_w: int, pane_h: int,
                fr: Framing, fps: float) -> str:
    """
    Строит цепочку фильтров для одной половины кадра.
    Сначала обрезает края исходника (crop_left/right/top/bottom), затем применяет
    масштаб и сдвиг (математика совпадает с frameGeom() во фронтенде).
    """
    raw_w, raw_h = (src_w or pane_w), (src_h or pane_h)
    cl, cr = fr.crop_left, fr.crop_right
    ct, cb = fr.crop_top, fr.crop_bottom
    if cl + cr > 0.9:
        k = 0.9 / (cl + cr)
        cl, cr = cl * k, cr * k
    if ct + cb > 0.9:
        k = 0.9 / (ct + cb)
        ct, cb = ct * k, cb * k

    head = f"[{inp}]setpts=PTS-STARTPTS,fps={fps:g}"
    if cl > 1e-4 or cr > 1e-4 or ct > 1e-4 or cb > 1e-4:
        wf = max(0.05, 1.0 - cl - cr)
        hf = max(0.05, 1.0 - ct - cb)
        head += (f",crop=w='max(2,trunc(iw*{wf:.6f}/2)*2)'"
                 f":h='max(2,trunc(ih*{hf:.6f}/2)*2)'"
                 f":x='trunc(iw*{cl:.6f})':y='trunc(ih*{ct:.6f})'")
        sw = max(2, int(raw_w * wf) // 2 * 2)
        sh = max(2, int(raw_h * hf) // 2 * 2)
    else:
        sw, sh = raw_w, raw_h

    fit = max if fr.mode != "contain" else min
    s = fit(pane_w / sw, pane_h / sh) * fr.zoom
    crop_w, crop_h = min(sw, pane_w / s), min(sh, pane_h / s)
    out_w, out_h = min(pane_w, _even(crop_w * s)), min(pane_h, _even(crop_h * s))
    if pane_w - out_w <= 2:
        out_w = pane_w
    if pane_h - out_h <= 2:
        out_h = pane_h
    px, py = fr.x, fr.y

    fg = ""
    if crop_w < sw - 0.5 or crop_h < sh - 0.5:
        # min(iw, …) — страховка, если реальный размер кадра отличается от ffprobe
        fg += (f",crop=w='min(iw,{crop_w:.2f})':h='min(ih,{crop_h:.2f})'"
               f":x='(iw-ow)*{px:.4f}':y='(ih-oh)*{py:.4f}'")
    fg += f",scale={out_w}:{out_h},setsar=1"

    if out_w == pane_w and out_h == pane_h:
        return f"{head}{fg}[{out}]"

    ox, oy = int(round((pane_w - out_w) * px)), int(round((pane_h - out_h) * py))
    if fr.background == "blur":
        bw, bh = _even(pane_w / 4), _even(pane_h / 4)
        rad = max(1, min(10, min(bw, bh) // 4 - 1))
        return (
            f"{head},split=2[{out}a][{out}b];"
            f"[{out}b]scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},"
            f"boxblur={rad}:2,scale={pane_w}:{pane_h},setsar=1[{out}bg];"
            f"[{out}a]{fg.lstrip(',')}[{out}fg];"
            f"[{out}bg][{out}fg]overlay=x={ox}:y={oy}[{out}]"
        )
    return f"{head}{fg},pad={pane_w}:{pane_h}:{ox}:{oy}:black[{out}]"


# --------------------------------------------------------------------------- #
#  Рендер (фоновые задачи)
# --------------------------------------------------------------------------- #
JOBS: Dict[str, Dict] = {}
JOBS_LOCK = threading.Lock()


def _job_update(job_id: str, **fields) -> None:
    with JOBS_LOCK:
        JOBS[job_id].update(fields)


def _encoder_args(encoder: str) -> List[str]:
    if encoder == "h264_nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "23", "-b:v", "0"]
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]


def _run_ffmpeg_with_progress(cmd: List[str], duration: float, job_id: str, log_path: Path) -> int:
    with open(log_path, "w", encoding="utf-8", errors="replace") as log:
        log.write(" ".join(f'"{c}"' if " " in c else c for c in cmd) + "\n\n")
        log.flush()
        proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=log, stdin=subprocess.DEVNULL,
            text=True, encoding="utf-8", errors="replace", cwd=str(BASE_DIR),
        )
        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.strip()
            if line.startswith(("out_time_us=", "out_time_ms=")):
                value = line.split("=", 1)[1]
                if value.isdigit() and duration > 0:
                    progress = min(0.995, int(value) / 1_000_000 / duration)
                    _job_update(job_id, progress=round(progress, 4))
            elif line == "progress=end":
                _job_update(job_id, progress=1.0)
        return proc.wait()


def _render_worker(job_id: str, req: RenderRequest, top: Path, bottom: Path,
                   width: int, height: int, trim_start: float, duration: float, top_info: Dict,
                   bot_info: Dict, bottom_start: float) -> None:
    t0 = time.time()
    ass_path: Optional[Path] = None
    try:
        split = min(0.9, max(0.1, float(req.split)))
        top_h = int(round(height * split / 2)) * 2
        bot_h = height - top_h
        fps = top_info.get("fps") or 30.0
        fps = min(60.0, max(10.0, fps))

        # --- субтитры: переводим тайминги в шкалу выходного ролика ---
        filters_tail = ""
        if req.subtitles_enabled and req.words:
            shifted = []
            for w in req.words:
                s, e = w.start - trim_start, w.end - trim_start
                if e <= 0 or s >= duration:
                    continue
                shifted.append({"start": max(0.0, s), "end": min(duration, e), "word": w.word})
            if shifted:
                ass_path = TEMP_DIR / f"subs_{job_id}.ass"
                write_ass(ass_path, shifted, req.style, width, height, split)
                # относительные пути (cwd=BASE_DIR) — без двоеточий и экранирования Windows-путей
                ass_rel = ass_path.relative_to(BASE_DIR).as_posix()
                filters_tail = f",ass={ass_rel}"
                if any(p.suffix.lower() in (".ttf", ".otf") for p in FONTS_DIR.iterdir()):
                    filters_tail += f":fontsdir={FONTS_DIR.relative_to(BASE_DIR).as_posix()}"

        filter_complex = (
            pane_filter("0:v", "top", top_info.get("width", 0), top_info.get("height", 0),
                        width, top_h, req.top_frame, fps) + ";" +
            pane_filter("1:v", "bot", bot_info.get("width", 0), bot_info.get("height", 0),
                        width, bot_h, req.bottom_frame, fps) + ";" +
            f"[top][bot]vstack=inputs=2{filters_tail},format=yuv420p[v]"
        )

        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        out_name = f"short_{stamp}_{job_id[:6]}.mp4"
        out_path = OUTPUT_DIR / out_name
        log_path = TEMP_DIR / f"render_{job_id}.log"

        encoders = ["h264_nvenc", "libx264"] if nvenc_available() else ["libx264"]
        return_code = -1
        for encoder in encoders:
            _job_update(job_id, status="rendering", encoder=encoder, progress=0.0,
                        message=f"Кодирование ({encoder})…")
            cmd = [
                FFMPEG, "-y", "-hide_banner", "-nostats", "-loglevel", "error",
                "-progress", "pipe:1",
                "-ss", f"{trim_start:.3f}", "-t", f"{duration:.3f}", "-i", str(top),
                "-ss", f"{bottom_start:.3f}", "-stream_loop", "-1", "-i", str(bottom),
                "-filter_complex", filter_complex,
                "-map", "[v]", "-map", "0:a:0?",
                *_encoder_args(encoder),
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                "-t", f"{duration:.3f}",
                "-movflags", "+faststart",
                str(out_path),
            ]
            return_code = _run_ffmpeg_with_progress(cmd, duration, job_id, log_path)
            if return_code == 0 and out_path.is_file() and out_path.stat().st_size > 0:
                break
            print(f"[render] {encoder} завершился с кодом {return_code}", flush=True)
            out_path.unlink(missing_ok=True)

        if return_code != 0:
            tail = ""
            try:
                tail = log_path.read_text(encoding="utf-8", errors="replace")[-2000:]
            except OSError:
                pass
            raise RuntimeError(f"FFmpeg завершился с ошибкой (код {return_code}).\n{tail}")

        _job_update(
            job_id, status="done", progress=1.0, message="Готово",
            filename=out_name,
            download_url=f"/api/download/{out_name}",
            url=f"/output/{out_name}",
            elapsed=round(time.time() - t0, 1),
        )
        log_path.unlink(missing_ok=True)
        if ass_path:
            ass_path.unlink(missing_ok=True)
    except Exception as exc:
        _job_update(job_id, status="error", error=str(exc), message="Ошибка рендера",
                    elapsed=round(time.time() - t0, 1))


# --------------------------------------------------------------------------- #
#  FastAPI
# --------------------------------------------------------------------------- #
app = FastAPI(title="Split Shorts Studio")


@app.get("/")
def index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/status")
def api_status():
    version = ffmpeg_version()
    return {
        "ffmpeg": bool(version),
        "ffmpeg_version": version,
        "nvenc": nvenc_available() if version else False,
        "whisper": whisper_installed(),
        "cuda": cuda_available() if whisper_installed() else False,
    }


@app.get("/api/fonts")
def api_fonts():
    return {"system": DEFAULT_FONTS, "custom": custom_fonts()}


@app.post("/api/upload")
async def api_upload(file: UploadFile = File(...)):
    ext = Path(file.filename or "").suffix.lower() or ".mp4"
    if ext not in ALLOWED_VIDEO_EXT:
        raise HTTPException(400, f"Неподдерживаемый формат: {ext}")
    file_id = uuid.uuid4().hex + ext
    dest = UPLOAD_DIR / file_id
    with open(dest, "wb") as out:
        while True:
            chunk = await file.read(4 * 1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
    await file.close()
    try:
        info = probe(dest)
    except Exception as exc:
        dest.unlink(missing_ok=True)
        raise HTTPException(400, f"Не удалось прочитать видео: {exc}")
    return {"file_id": file_id, "name": file.filename, **info}


@app.post("/api/transcribe")
def api_transcribe(req: TranscribeRequest):
    src = resolve_upload(req.file_id)
    if req.model not in ALLOWED_MODELS:
        raise HTTPException(400, f"Модель должна быть одной из: {', '.join(sorted(ALLOWED_MODELS))}")
    try:
        info = probe(src)
    except Exception as exc:
        raise HTTPException(400, str(exc))
    if not info["has_audio"]:
        raise HTTPException(400, "В верхнем видео нет аудиодорожки")

    start = max(0.0, float(req.start or 0))
    end = float(req.end) if req.end and req.end > start else info["duration"]
    if info["duration"] > 0:
        end = min(end, info["duration"])
    if end - start < 0.2:
        raise HTTPException(400, "Слишком короткий фрагмент для распознавания")

    wav = TEMP_DIR / f"audio_{uuid.uuid4().hex}.wav"
    t0 = time.time()
    try:
        r = _run([
            FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
            "-ss", f"{start:.3f}", "-t", f"{end - start:.3f}", "-i", str(src),
            "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(wav),
        ])
        if r.returncode != 0 or not wav.is_file():
            raise HTTPException(500, f"FFmpeg не смог извлечь аудио: {(r.stderr or '').strip()[-800:]}")
        language = (req.language or "").strip() or None
        with _transcribe_lock:
            words, detected, device = run_whisper(wav, req.model, language)
    except RuntimeError as exc:
        raise HTTPException(500, str(exc))
    finally:
        wav.unlink(missing_ok=True)

    # тайминги — в шкале исходного видео (совпадают с currentTime в превью)
    for w in words:
        w["start"] = round(w["start"] + start, 3)
        w["end"] = round(w["end"] + start, 3)
    return {
        "words": words,
        "language": detected,
        "device": device,
        "model": req.model,
        "elapsed": round(time.time() - t0, 1),
    }


@app.post("/api/render")
def api_render(req: RenderRequest):
    if not ffmpeg_version():
        raise HTTPException(500, "FFmpeg не найден в системе")
    top = resolve_upload(req.top_id)
    bottom = resolve_upload(req.bottom_id)
    if req.style.position not in ("center", "top", "bottom"):
        raise HTTPException(400, "Позиция субтитров: center | top | bottom")
    width, height = parse_resolution(req.resolution)
    for fr in (req.top_frame, req.bottom_frame):
        if fr.mode not in ("cover", "contain") or fr.background not in ("blur", "black"):
            raise HTTPException(400, "Кадрирование: mode = cover|contain, background = blur|black")

    try:
        top_info = probe(top)
        bot_info = probe(bottom)
    except Exception as exc:
        raise HTTPException(400, str(exc))

    bottom_start = max(0.0, float(req.bottom_start or 0))
    if bot_info["duration"] > 0:
        bottom_start = min(bottom_start, max(0.0, bot_info["duration"] - 0.1))

    total = top_info["duration"]
    trim_start = max(0.0, float(req.trim_start or 0))
    if total > 0:
        trim_start = min(trim_start, max(0.0, total - 0.3))
    trim_end = float(req.trim_end) if req.trim_end and req.trim_end > trim_start else total
    if total > 0:
        trim_end = min(trim_end, total)
    duration = trim_end - trim_start
    if duration < 0.3:
        raise HTTPException(400, "Длительность фрагмента слишком мала")

    job_id = uuid.uuid4().hex
    with JOBS_LOCK:
        JOBS[job_id] = {
            "id": job_id, "status": "queued", "progress": 0.0, "encoder": None,
            "message": "В очереди", "duration": round(duration, 3),
            "filename": None, "download_url": None, "url": None, "error": None,
        }
    threading.Thread(
        target=_render_worker,
        args=(job_id, req, top, bottom, width, height, trim_start, duration, top_info,
              bot_info, bottom_start),
        daemon=True,
    ).start()
    return {"job_id": job_id}


@app.get("/api/render/{job_id}")
def api_render_status(job_id: str):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            raise HTTPException(404, "Задача не найдена")
        return dict(job)


@app.get("/api/download/{name}")
def api_download(name: str):
    if not OUTPUT_NAME_RE.match(name):
        raise HTTPException(400, "Некорректное имя файла")
    path = OUTPUT_DIR / name
    if not path.is_file():
        raise HTTPException(404, "Файл не найден")
    return FileResponse(path, media_type="video/mp4", filename=name)


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
app.mount("/output", StaticFiles(directory=str(OUTPUT_DIR)), name="output")
app.mount("/fonts", StaticFiles(directory=str(FONTS_DIR)), name="fonts")


# --------------------------------------------------------------------------- #
if __name__ == "__main__":
    version = ffmpeg_version()
    print("=" * 60)
    print(" Split Shorts Studio")
    print(f" FFmpeg:         {version or 'НЕ НАЙДЕН — установите FFmpeg и добавьте в PATH'}")
    print(f" faster-whisper: {'установлен' if whisper_installed() else 'НЕ установлен'}")
    print(f" Откройте:       http://localhost:{PORT}")
    print("=" * 60, flush=True)
    if os.environ.get("NO_BROWSER") != "1":
        threading.Timer(1.5, lambda: webbrowser.open(f"http://localhost:{PORT}")).start()
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
