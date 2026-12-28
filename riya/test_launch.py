import subprocess

url = "https://www.youtube.com/watch?v=jTsmtQzS-bE"
subprocess.Popen(["cmd.exe", "/c", "start", "", url], shell=False)
print("Launched")
