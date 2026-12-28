import subprocess

def test_open_url_explicitly():
    url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
    # Using start command on Windows to open in default browser
    subprocess.Popen(["cmd", "/c", "start", "", url], shell=False)

if __name__ == "__main__":
    test_open_url_explicitly()
