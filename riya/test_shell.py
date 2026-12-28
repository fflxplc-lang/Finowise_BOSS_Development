import subprocess

def launch():
    url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
    subprocess.run(f'start "" "{url}"', shell=True)

if __name__ == "__main__":
    launch()
