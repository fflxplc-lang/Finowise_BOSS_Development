import subprocess

def test_start_direct():
    url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
    subprocess.Popen(f'start "" "{url}"', shell=True)

if __name__ == "__main__":
    test_start_direct()
