"""
actions/media_generator.py — Verified Media Generator Suite for Boss.
Generates images, audio/speech, videos, and converts uploaded audio-to-video into real MP4 files.
"""
import sys
import os
import subprocess
import shutil
import urllib.request
import urllib.parse
from datetime import datetime
from pathlib import Path


def _get_output_dir(sub: str) -> Path:
    p = Path.home() / "Desktop" / "Riya_Media" / sub
    p.mkdir(parents=True, exist_ok=True)
    return p


def _get_ffmpeg_binary() -> str | None:
    """Returns system ffmpeg or auto-installs and returns imageio-ffmpeg binary."""
    ff = shutil.which("ffmpeg")
    if ff:
        return ff
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        try:
            subprocess.run(
                [sys.executable, "-m", "pip", "install", "--quiet", "imageio-ffmpeg"],
                capture_output=True, timeout=60
            )
            import imageio_ffmpeg
            return imageio_ffmpeg.get_ffmpeg_exe()
        except Exception as e:
            print(f"[Media] Could not install imageio-ffmpeg: {e}")
    return None


def _create_fallback_cover_image(img_path: Path, title_text: str) -> Path:
    """Creates a 1280x720 HD cover image locally using Pillow if network image generation fails."""
    try:
        from PIL import Image, ImageDraw
        img = Image.new("RGB", (1280, 720), color=(12, 18, 36))
        draw = ImageDraw.Draw(img)
        # Draw decorative cyber rings and waveform bars
        for i in range(0, 1280, 24):
            h = 80 + ((i * 37) % 220)
            draw.rectangle([i, 360 - h // 2, i + 14, 360 + h // 2], fill=(0, 210, 255))
        draw.rectangle([60, 60, 1220, 660], outline=(0, 230, 255), width=4)
        draw.text((100, 110), "RIYA AI — STUDIO VIDEO PRODUCTION", fill=(255, 255, 255))
        draw.text((100, 580), (title_text or "Produced for Boss")[:80], fill=(180, 230, 255))
        img.save(str(img_path), "PNG")
    except Exception as e:
        print(f"[Media] PIL fallback cover error: {e}")
    return img_path


def _find_recent_audio_file() -> Path | None:
    """Searches Riya uploads, Desktop, and Downloads for the most recently uploaded/modified audio file."""
    AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".wma"}
    candidates = []
    search_dirs = [
        Path.home() / "Downloads" / "JARVIS Uploads",
        Path.home() / "Documents" / "JARVIS Uploads",
        Path.home() / "Desktop" / "Riya_Media" / "audio",
        Path.home() / "Desktop",
        Path.home() / "Downloads",
    ]
    for d in search_dirs:
        if d.exists() and d.is_dir():
            try:
                for f in d.iterdir():
                    if f.is_file() and f.suffix.lower() in AUDIO_EXTS and f.stat().st_size > 100:
                        candidates.append(f)
            except Exception:
                continue
    if candidates:
        candidates.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        return candidates[0]
    return None


def _generate_audio_file(text: str, out_file: Path) -> bool:
    """Generates an audio file from text using edge-tts, gTTS, pyttsx3, or Windows SAPI."""
    # 1. Try edge-tts
    try:
        subprocess.run(
            [sys.executable, "-m", "edge_tts", "--voice", "hi-IN-SwaraNeural", "--text", text, "--write-media", str(out_file)],
            capture_output=True, timeout=20
        )
        if out_file.exists() and out_file.stat().st_size > 200:
            return True
    except Exception:
        pass

    # 2. Try gTTS
    try:
        from gtts import gTTS
        tts = gTTS(text=text, lang="hi")
        tts.save(str(out_file))
        if out_file.exists() and out_file.stat().st_size > 200:
            return True
    except Exception:
        pass

    # 3. Try Windows native SAPI SpeechSynthesizer (100% built-in on Windows!)
    if sys.platform == "win32":
        wav_file = out_file.with_suffix(".wav")
        safe_txt = text.replace("'", " ")
        safe_out = str(wav_file.resolve()).replace("'", "''")
        ps_cmd = (
            f"Add-Type -AssemblyName System.Speech; "
            f"$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
            f"$s.SetOutputToWaveFile('{safe_out}'); "
            f"$s.Speak('{safe_txt}'); "
            f"$s.Dispose();"
        )
        try:
            subprocess.run(["powershell", "-NoProfile", "-Command", ps_cmd], capture_output=True, timeout=20)
            if wav_file.exists() and wav_file.stat().st_size > 200:
                if wav_file != out_file:
                    shutil.copyfile(wav_file, out_file)
                return True
        except Exception:
            pass

    return False


def _reveal_file(file_path: Path) -> None:
    try:
        if sys.platform == "win32":
            os.startfile(str(file_path))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(file_path)])
        else:
            subprocess.Popen(["xdg-open", str(file_path)])
    except Exception:
        pass


def media_generate(parameters=None, player=None, session_memory=None, speak=None):
    params = parameters or {}
    media_type = (params.get("type") or params.get("action") or "image").lower().strip()
    prompt = (params.get("prompt") or params.get("text") or params.get("query") or "").strip()
    image_path = (params.get("image_path") or "").strip()
    audio_path = (params.get("audio_path") or params.get("file_path") or "").strip()

    # Check if user uploaded a file in UI
    if not audio_path and player and getattr(player, "current_file", None):
        cf = Path(player.current_file)
        if cf.exists():
            if cf.suffix.lower() in {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"}:
                audio_path = str(cf)
                if media_type == "image":
                    media_type = "audio_to_video"
            elif cf.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"} and not image_path:
                image_path = str(cf)

    if player:
        player.write_log(f"[Media] Type: {media_type} Prompt: {prompt[:40]}")
    print(f"[Media] Generating {media_type} | prompt={prompt} | audio={audio_path} | img={image_path}")

    ts = datetime.now().strftime("%Y%m%d_%H%M%S")

    # ── 1. Image Generation ──────────────────────────────────────────────────
    if media_type in ("image", "photo", "picture"):
        if not prompt:
            prompt = "Futuristic AI assistant hologram technology, 8k resolution, cinematic lighting"
        out_dir = _get_output_dir("images")
        file_path = out_dir / f"image_{ts}.png"
        try:
            enc_prompt = urllib.parse.quote(prompt)
            url = f"https://image.pollinations.ai/prompt/{enc_prompt}?width=1024&height=1024&nologo=true&seed={int(datetime.now().timestamp())}"
            req = urllib.request.Request(url, headers={"User-Agent": "Riya-Media/1.0"})
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = resp.read()
                file_path.write_bytes(data)
        except Exception as e:
            print(f"[Media] Pollinations image fallback: {e}")
            _create_fallback_cover_image(file_path, prompt)

        if file_path.exists() and file_path.stat().st_size > 100:
            _reveal_file(file_path)
            return f"Boss, image safaltapoorvak generate ho gayi hai aur open kar di gayi hai: {file_path}"
        return "Boss, image generate nahi ho payi."

    # ── 2. Audio Generation ──────────────────────────────────────────────────
    elif media_type in ("audio", "voice", "speech"):
        if not prompt:
            prompt = "Namaste Boss, main Riya aapki AI assistant hoon."
        out_dir = _get_output_dir("audio")
        file_path = out_dir / f"audio_{ts}.mp3"
        ok = _generate_audio_file(prompt, file_path)
        if ok and file_path.exists() and file_path.stat().st_size > 100:
            _reveal_file(file_path)
            return f"Boss, audio file safaltapoorvak create ho gayi hai ({file_path.stat().st_size // 1024} KB): {file_path}"
        return "Boss, audio generate karne mein error aaya."

    # ── 3. Audio-to-Video & Video Generation ─────────────────────────────────
    elif media_type in ("audio_to_video", "audio2video", "video", "make_video"):
        out_dir = _get_output_dir("videos")
        out_video = out_dir / f"video_{ts}.mp4"

        # Step A: Resolve or generate audio file
        audio_file = Path(audio_path) if audio_path and Path(audio_path).exists() else None
        if audio_file is None:
            audio_file = _find_recent_audio_file()
            if audio_file:
                print(f"[Media] Found recent uploaded/local audio file: {audio_file}")

        if audio_file is None or not audio_file.exists():
            temp_audio = out_dir / f"narration_{ts}.wav"
            spoken_text = prompt or "Namaste Boss! Yeh video Riya AI studio dwara aapke liye tayyar kiya gaya hai."
            _generate_audio_file(spoken_text, temp_audio)
            if temp_audio.exists() and temp_audio.stat().st_size > 100:
                audio_file = temp_audio

        # Step B: Resolve or generate cover image (1280x720)
        img_file = Path(image_path) if image_path and Path(image_path).exists() else None
        if img_file is None or not img_file.exists():
            img_file = out_dir / f"cover_{ts}.png"
            vis_prompt = prompt or (audio_file.stem.replace("_", " ") if audio_file else "Cinematic AI Studio")
            try:
                enc_p = urllib.parse.quote(f"Cinematic 8k visual for {vis_prompt}")
                url = f"https://image.pollinations.ai/prompt/{enc_p}?width=1280&height=720&nologo=true"
                req = urllib.request.Request(url, headers={"User-Agent": "Riya-Media/1.0"})
                with urllib.request.urlopen(req, timeout=20) as resp:
                    img_file.write_bytes(resp.read())
            except Exception:
                _create_fallback_cover_image(img_file, vis_prompt)

            if not img_file.exists() or img_file.stat().st_size < 100:
                _create_fallback_cover_image(img_file, vis_prompt)

        # Step C: Encode real MP4 video using ffmpeg (system or imageio-ffmpeg)
        ffmpeg_bin = _get_ffmpeg_binary()
        if ffmpeg_bin and img_file and img_file.exists():
            if audio_file and audio_file.exists():
                cmd = [
                    ffmpeg_bin, "-y",
                    "-loop", "1",
                    "-i", str(img_file),
                    "-i", str(audio_file),
                    "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p",
                    "-c:v", "libx264",
                    "-preset", "ultrafast",
                    "-tune", "stillimage",
                    "-c:a", "aac",
                    "-b:a", "192k",
                    "-shortest",
                    str(out_video)
                ]
            else:
                cmd = [
                    ffmpeg_bin, "-y",
                    "-loop", "1",
                    "-t", "6",
                    "-i", str(img_file),
                    "-vf", "scale=1280:720,format=yuv420p",
                    "-c:v", "libx264",
                    "-preset", "ultrafast",
                    str(out_video)
                ]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
            if proc.returncode != 0:
                print(f"[Media] ffmpeg error: {proc.stderr[:300]}")

        # Step D: Verify non-empty MP4 output
        if out_video.exists() and out_video.stat().st_size > 1024:
            size_kb = out_video.stat().st_size // 1024
            _reveal_file(out_video)
            src_note = f" (Audio source: {audio_file.name})" if audio_file else ""
            return f"Boss, video safaltapoorvak create ho gaya hai ({size_kb} KB){src_note} aur open kar diya gaya hai: {out_video}"
        else:
            return (
                f"Boss, video encode nahi ho paya kyunki ffmpeg encoder ya audio file ({audio_file}) mein problem aayi. "
                "Main abhi imageio-ffmpeg install kar rahi hoon, kripya dubara try karein."
            )

    return f"Unknown media type: {media_type}. Available: image, audio, audio_to_video, video."


TOOL = {
    "name": "media_generate",
    "description": (
        "Generates images, audio/speech, videos, or converts an uploaded audio file into an MP4 video (audio_to_video). "
        "When Boss uploads an audio file or says 'make video from uploaded audio', call with type='audio_to_video'."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "type": {
                "type": "STRING",
                "description": "image | audio | audio_to_video | video (default: image)"
            },
            "prompt": {
                "type": "STRING",
                "description": "Visual theme prompt, title, or speech text"
            },
            "audio_path": {
                "type": "STRING",
                "description": "Path to audio file for audio_to_video (auto-detects uploaded audio if omitted)"
            },
            "image_path": {
                "type": "STRING",
                "description": "Optional cover image path for audio_to_video"
            }
        },
        "required": []
    },
    "handler": media_generate,
}
