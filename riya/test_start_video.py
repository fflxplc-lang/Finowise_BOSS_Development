import subprocess

def test_start_video():
    url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
    proc = subprocess.Popen(["cmd.exe", "/c", "start", "", url], shell=False)
    print(f"Started process: {proc.pid}")

if __name__ == "__main__":
    test_start_video()
