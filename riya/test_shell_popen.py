import subprocess

def test_shell():
    url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
    subprocess.Popen('start "" "' + url + '"', shell=True)

if __name__ == "__main__":
    test_shell()
