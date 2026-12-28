# RIYA — Mark LIV Ultimate Boss Edition (v2.0)

### 👑 Overview
**Riya** is Boss's autonomous, self-thinking, self-working desktop AI assistant built by **Ananda in Hosahalli, Karnataka**, featuring the exclusive **Kore** voice and a **Cute Animated Girl HUD Avatar**.

---

### 🚀 Complete List of 11 Upgrades Implemented

1. **Hindi/Hinglish Startup Greeting & Live Mutual Fund Market Report (`main.py` & `actions/mutual_fund_market.py`)**
   - Greets Boss in Hindi/Hinglish based on the exact time of day (*"Good Morning Boss! Shubh Prabhat Boss!"*, *"Good Afternoon Boss! Namaste Boss!"*, *"Good Evening Boss! Shubh Sandhya Boss!"*).
   - Immediately fetches and speaks the **Live Mutual Fund NAVs** (SBI Bluechip, HDFC Top 100, ICICI Prudential, Parag Parikh Flexi Cap, Nippon Small Cap via AMFI `api.mfapi.in`) and **Live Indian Market Indices** (Nifty 50, BSE Sensex, Bank Nifty) in Hindi/Hinglish, while displaying the full table on the HUD panel.

2. **Verified Headless Background Music Player (`actions/background_music.py`)**
   - Multi-engine background audio playback (`ffplay` / `mpv` / `vlc` / `python -m yt_dlp` local `.m4a` cache + Windows PresentationCore `MediaPlayer` / headless browser audio stream) with process verification so music genuinely plays in the background with **zero visible browser tabs**.

3. **Uploaded Audio-to-Video MP4 Generator (`actions/media_generator.py` & `main.py`)**
   - Automatically detects uploaded audio files from the UI (`self.ui.current_file`) or recent audio files in Downloads/Desktop.
   - Pairs the audio with a 1280x720 HD cover visual (Pollinations AI or Pillow studio waveform generator) and encodes a verified, non-empty `.mp4` video using system `ffmpeg` or auto-installed `imageio-ffmpeg`.

4. **Multi-Layer Laptop Brightness Adjustment (`actions/computer_settings.py`)**
   - Added `adjust_brightness` and `brightness_set` (plus `brightness_up` / `brightness_down`) using `screen_brightness_control`, Windows `Get-CimInstance WmiMonitorBrightnessMethods`, and `Get-WmiObject`, reading back and verifying the exact brightness percentage.

5. **Independent System Tool & Python Library Installer (`actions/auto_installer.py`)**
   - Independently downloads and installs Python libraries (`pip`), external Windows system tools/apps (`winget install --silent`), Playwright Chromium engines, and direct installer URLs.

6. **Direct Laptop Folder & File Access / Opening (`actions/file_controller.py`)**
   - Added `open`, `open_folder`, `open_file`, and `explore` actions with shortcut resolution (`desktop`, `downloads`, `documents`, `home`) and automatic fuzzy search across Desktop, Downloads, and Documents to open any folder or file directly on screen via `os.startfile`.

7. **Autonomous Self-Modification & Dynamic Plugin Engine (`actions/self_modifier.py`, `core/plugin_loader.py`)**
   - Creates ready-to-run plugins (`plugins/*.py`) and action tools (`actions/*.py`), registers them in `_manifest.json`, and hot-reloads the live registries in `main.py` without restarting.

8. **Cute Animated Girl HUD Avatar (`core/avatar.py`)**
   - Replaced the wireframe skull mesh with an expressive 60 FPS **Cute Animated Girl (Riya)** featuring flowing hair physics, warm smiling expression, viseme lip-sync, large anime eyes with eyelashes and starlight catchlights, a professional executive blazer, and holographic smart-glasses in working/thinking mode.

9. **Active Work Monitoring & Direct Work Editing (`actions/work_controller.py` & `actions/background_monitor.py`)**
   - Removed all topic restrictions so Riya can monitor mutual funds, stocks, or any topic.
   - Directly edits Boss's work files on disk (with undo backup) or types/saves changes straight into the currently focused application window.

10. **Playwright Browser Agent & Freedom LifeX CRM Pipeline (`actions/crm_browser_agent.py` & `actions/browser_control.py`)**
    - Implements the full pipeline: `YOUR VOICE -> Speech Input -> Riya AI -> Intent & Task Planning -> Browser Agent -> PLAYWRIGHT -> FREEDOM LIFEX CRM -> Observe Page Changes -> Verify the Result -> Spoken AI Response`.

11. **Exclusive KORE Voice (`memory/config_manager.py` & `config/api_keys.json`)**
    - Removed all other voices (`AVAILABLE_VOICES = ["Kore"]`, `DEFAULT_VOICE = "Kore"`) so Riya uses **Kore** exclusively.
