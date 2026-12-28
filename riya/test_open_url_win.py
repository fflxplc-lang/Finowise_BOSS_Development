import subprocess
import sys

def mock_open_url(url: str) -> None:
    try:
        if sys.platform == "win32":
            subprocess.Popen(["cmd", "/c", "start", "", url], shell=False)
    except Exception as e:
        print(f"Error: {e}")

if __name__ == "__main__":
    url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
    mock_open_url(url)
