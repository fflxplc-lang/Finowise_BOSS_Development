import subprocess

def test_cmd_start():
    url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
    subprocess.run(["cmd.exe", "/c", "start", "", url], shell=False)

if __name__ == "__main__":
    test_cmd_start()
