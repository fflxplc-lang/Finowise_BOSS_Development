import sys
import os

def redirect_output():
    sys.stdout = open("output_map.txt", "w", encoding="utf-8")
    sys.stderr = open("error_map.txt", "w", encoding="utf-8")

def get_action_map():
    path = os.path.join("actions", "youtube_video.py")
    with open(path, "r", encoding="utf-8") as f:
        content = f.read()
        in_map = False
        for line in content.splitlines():
            if line.startswith("_ACTION_MAP = {"):
                in_map = True
                print(line)
            elif in_map:
                print(line)
                if line.startswith("}"):
                    break

if __name__ == "__main__":
    redirect_output()
    get_action_map()
