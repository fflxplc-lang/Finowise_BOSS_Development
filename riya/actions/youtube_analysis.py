"""
actions/youtube_analysis.py — YouTube Video Link Analysis and Major Key Points for Riya AI.

This module extracts transcripts from YouTube videos and uses the configured LLM 
to generate structured summaries, key points, and takeaways.
"""

from __future__ import annotations
import json
import re
import sys
from pathlib import Path
import traceback

try:
    from youtube_transcript_api import YouTubeTranscriptApi
    from youtube_transcript_api.errors import TranscriptsDisabled, NoTranscriptFound
    _TRANSCRIPT_OK = True
except ImportError:
    _TRANSCRIPT_OK = False

from core.llm_client import ensure_ollama_running, get_llm_settings, get_llm_provider
import requests

def get_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent.parent

BASE_DIR    = get_base_dir()
API_CONFIG_PATH = BASE_DIR / "config" / "api_keys.json"

def _extract_video_id(url: str) -> str | None:
    match = re.search(
        r"(?:v=|\/v\/|youtu\.be\/|\/embed\/|\/shorts\/)([A-Za-z0-9_-]{11})", url
    )
    return match.group(1) if match else None

def _get_transcript(video_id: str) -> str | None:
    if not _TRANSCRIPT_OK:
        return "[Error] youtube_transcript_api is not installed."
    try:
        api = YouTubeTranscriptApi()
        # Support both current and older youtube-transcript-api interfaces.
        transcript_list = api.list(video_id) if hasattr(api, "list") else YouTubeTranscriptApi.list_transcripts(video_id)
        transcript = None
        lang_priority = ["en", "tr", "de", "fr", "es", "it", "pt", "ru", "ja", "ko", "ar", "zh"]

        try:
            transcript = transcript_list.find_manually_created_transcript(lang_priority)
        except Exception:
            pass

        if transcript is None:
            try:
                transcript = transcript_list.find_generated_transcript(lang_priority)
            except Exception:
                for t in transcript_list:
                    transcript = t
                    break

        if transcript:
            lines = transcript.fetch()
            formatted_transcript = ""
            for line in lines:
                if isinstance(line, dict):
                    start = float(line.get("start", 0))
                    text = str(line.get("text", ""))
                else:
                    start = float(getattr(line, "start", 0))
                    text = str(getattr(line, "text", ""))
                minutes = int(start // 60)
                seconds = int(start % 60)
                timestamp = f"[{minutes:02d}:{seconds:02d}]"
                text = text.replace('\n', ' ').strip()
                formatted_transcript += f"{timestamp} {text} "
            return formatted_transcript
        return "[Error] No transcript found for this video."
    except TranscriptsDisabled:
        return "[Error] Transcripts are disabled for this video."
    except NoTranscriptFound:
        return "[Error] No transcript found for this video."
    except Exception as e:
        traceback.print_exc()
        return f"[Error] Could not retrieve transcript: {str(e)}"

def _call_llm(prompt: str) -> str:
    try:
        ensure_ollama_running()
        url, model = get_llm_settings()
        provider = get_llm_provider()

        if provider == "openai":
            api_url = f"{url}/v1/chat/completions"
            headers = {"Content-Type": "application/json"}
            payload = {
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.3
            }
        else:
            api_url = f"{url}/api/chat"
            headers = {"Content-Type": "application/json"}
            payload = {
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "stream": False,
                "options": {"temperature": 0.3}
            }

        response = requests.post(api_url, headers=headers, json=payload, timeout=60)
        
        if response.status_code == 200:
            res_json = response.json()
            if provider == "openai":
                return res_json['choices'][0]['message']['content']
            else:
                return res_json['message']['content']
        else:
            return f"[Error] LLM returned status code {response.status_code}"
    except Exception as e:
        traceback.print_exc()
        return f"[Error] LLM request failed: {str(e)}"

def analyze_video(url: str, session_memory: dict | None = None) -> str:
    """
    Analyzes a YouTube video URL, extracts its transcript, and generates a structured summary.
    """
    video_id = _extract_video_id(url)
    if not video_id:
        return "Boss, I couldn't extract a valid video ID from that URL. Please make sure it's a correct YouTube link."

    transcript = _get_transcript(video_id)
    if not transcript:
        return "Boss, I couldn't retrieve any content from the video."
        
    if "[Error]" in transcript:
        return f"Boss, I had trouble analyzing the video: {transcript}"

    prompt = f"""
    Analyze the following YouTube video transcript and provide a structured summary in the requested format.
    
    Transcript:
    {transcript}
    
    Required Format:
    **Video Title:** [Extract or deduce the title if possible, otherwise 'Not specified']
    
    **Short Summary:**
    [Explain the overall topic in 2-4 sentences.]
    
    **Major Key Points:**
    - List the most important points in numbered order.
    - Explain each point clearly in 1-3 sentences.
    - Preserve important facts, figures, examples, and conclusions.
    - Remove repetition and unnecessary details.
    
    **Important Takeaways:**
    - List 3-5 practical lessons or conclusions.
    
    **Timestamps & Contextual Examples:**
    - Mention key moments with their timestamps if available in the text.
    
    Make sure to follow this format strictly and only use facts from the transcript.
    """

    summary = _call_llm(prompt)
    return summary

TOOL = {
    "name": "analyze_youtube_video",
    "description": "Analyzes a YouTube video URL, extracts its transcript, and provides a structured summary with key points and takeaways.",
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "url": {"type": "STRING", "description": "The YouTube video URL to analyze."}
        },
        "required": ["url"]
    },
    "handler": analyze_video
}
