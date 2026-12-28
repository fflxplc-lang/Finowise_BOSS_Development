import pywinauto

def list_windows():
    app = pywinauto.Desktop(backend="uia")
    windows = app.windows()
    for win in windows:
        title = win.window_text()
        if title:
            print(f"Window Title: {title}")

if __name__ == "__main__":
    list_windows()
