; RIYA Windows Desktop Installer (Inno Setup 6+)
; Supports clean install, upgrade (preserves user data/config/memory), repair,
; uninstall, logging (/LOG), and third-party license notices.

#define MyAppName "RIYA AI Assistant"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "RIYA"
#define MyAppExeName "RIYA.exe"
#define MyAgentExeName "RIYA-Device-Agent.exe"

[Setup]
AppId={{8F9E2D4C-4B2A-4D7E-9F6A-2C8B1A5E3D01}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
OutputDir=dist_installer
OutputBaseFilename=RIYA-Setup-Windows-x64
Compression=lzma2
SolidCompression=yes
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
SetupLogging=yes
UninstallDisplayIcon={app}\{#MyAppExeName}
CloseApplications=yes
RestartApplications=no

[Files]
Source: "..\dist_desktop\RIYA\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\dist_desktop\RIYA-Device-Agent\*"; DestDir: "{app}\device_agent"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\dist\*"; DestDir: "{app}\dist"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\mcp\playwright\*"; DestDir: "{app}\mcp\playwright"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: ".cache"
Source: "THIRD_PARTY_NOTICES.md"; DestDir: "{app}"; Flags: ignoreversion
; Preserve user data on upgrade — never overwrite existing config/memory databases
; (User data lives in {userappdata}\RIYA or existing {app}\memory & {app}\config)

[Dirs]
Name: "{userappdata}\RIYA\config"; Flags: uninsneveruninstall
Name: "{userappdata}\RIYA\memory"; Flags: uninsneveruninstall
Name: "{userappdata}\RIYA\logs"; Flags: uninsneveruninstall

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\RIYA Local Device Agent"; Filename: "{app}\device_agent\{#MyAgentExeName}"
Name: "{group}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional icons:"; Flags: unchecked

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "Launch {#MyAppName}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\__pycache__"
Type: filesandordirs; Name: "{app}\dist"
