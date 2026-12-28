import subprocess

def test_open_url():
    url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
    subprocess.Popen(["cmd", "/c", "start", "", url], shell=False)

if __name__ == "__main__":
    test_open_url()