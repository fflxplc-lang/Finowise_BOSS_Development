import subprocess

url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
subprocess.Popen('start "" "' + url + '"', shell=True)
print("Launched with shell=True")
