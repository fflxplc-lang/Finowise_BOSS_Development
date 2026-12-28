import sys

def redirect_output():
    sys.stdout = open("output.txt", "w", encoding="utf-8")
    sys.stderr = open("error.txt", "w", encoding="utf-8")

def get_function_body():
    path = "actions/youtube_video.py"
    with open(path, "r", encoding="utf-8") as f:
        content = f.read()
        in_def = False
        for line in content.splitlines():
            if line.startswith("def youtube_video("):
                in_def = True
                print(line)
            elif in_def:
                if line.startswith("def ") or line.startswith("class "):
                    break
                print(line)

if __name__ == "__main__":
    redirect_output()
    get_function_body()
