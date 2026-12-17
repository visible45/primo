# Primo

Cable labels for the Brother PT-E550W. Primo turns an AV signal-flow schematic into printed cable labels. Open the PDF (for example a Lucidchart export) or a Lucid CSV export, check the cable list it finds, adjust how the labels look, and print them over Wi-Fi or USB. You can also type one-off labels by hand.

It runs the same way on macOS, Windows and Linux: a small Python server plus a web page in your browser, talking straight to the printer on TCP port 9100. No Brother driver or P-touch Editor needed. You can run it with Python, or in Docker with nothing else to install (the easy way on Windows).

- [Install](#install)
- [Run](#run)
- [Run with Docker](#run-with-docker)
- [Connect the printer](#connect-the-printer)
- [Using the app](#using-the-app)
- [Presets](#presets)
- [Label settings](#label-settings)
- [Fonts](#fonts)
- [Print quality](#print-quality)
- [Security](#security)
- [Limitations](#limitations)
- [Development](#development)

## Install

On Windows, `install.ps1` does the Python setup below for you: see [On Windows](#on-windows). If you'd rather not install Python at all, skip to [Run with Docker](#run-with-docker) after getting the code.

You need **Python 3.11 or newer**. On macOS and Linux the command is `python3` (plain `python` usually doesn't exist until you activate the environment below). Check your version with `python3 --version`. On macOS, if it's older than 3.11, install a newer one with `brew install python@3.12` or from python.org.

Get the code and go into its folder:

```sh
git clone https://github.com/argentii/primo.git
cd primo
```

`git clone` downloads the repository into a new folder named `primo`. If you already have the code, just go to its top folder instead: the one with `requirements.txt` in it, not the `labelapp` package folder inside it.

Then set up Python:

```sh
python3 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

- `python3 -m venv .venv`: `-m venv` runs Python's built-in environment tool, which creates an isolated environment in a folder named `.venv`, so these packages don't touch the rest of your system.
- `source .venv/bin/activate` (on Windows, `.venv\Scripts\activate`) switches this terminal to that environment. Do this again each time you open a new terminal.
- `pip install -r requirements.txt`: `-r` tells pip to install every package listed in that file. The file pins the exact version of every package, with checksums, so pip installs exactly those files and stops if anything doesn't match.

### On Windows

Install Python 3.11 or newer from python.org (tick **Add python.exe to PATH**), or run `winget install Python.Python.3.12` (`winget` is Windows' built-in package manager; `install` downloads and installs the package with that ID). Get the code as above, open PowerShell in the `primo` folder, and run:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

- `-ExecutionPolicy Bypass` lets this one script run even though Windows blocks unsigned scripts by default. It only applies to this run and changes no settings.
- `-File .\install.ps1` names the script to run.

The script finds Python 3.11+, creates `.venv`, installs `requirements.txt` (checking every checksum) and checks that Primo loads. It's safe to run again; add `-Recreate` to delete `.venv` and start fresh. Then start Primo with:

```powershell
.\.venv\Scripts\python.exe -m labelapp
```

This uses the environment's own Python directly, so you don't need to activate it first.

Wi-Fi printing works straight away. USB also needs `libusb-1.0.dll`, which pip doesn't install; the script tells you if it's missing. Copy the 64-bit DLL from the Windows download on libusb.info into `C:\Windows\System32`, and switch the printer to the WinUSB driver with Zadig (see [Connect the printer](#connect-the-printer)).

## Run

```sh
source .venv/bin/activate          # if this terminal isn't already using it
python -m labelapp
```

`-m` runs the `labelapp` package (Primo's code keeps that name) as a program. It starts the server and opens http://localhost:8000 in your browser. Press **Ctrl+C** in the terminal to stop it.

After you update the app's files, stop it with Ctrl+C, start it again, and reload the page.

Options for `python -m labelapp`:

| Flag | What it does |
|---|---|
| `--port 8080` | Serve the page on a different port (default 8000). |
| `--host 0.0.0.0` | Listen on every network interface, so other computers on your network can open the page. Primo has no login, so this mode requires an access code: a fresh random one is printed in the terminal at start-up, as part of the address to open (`http://<this-computer's-IP>:8000/?code=…`). The default, `127.0.0.1`, only allows this computer and needs no code. |
| `--no-browser` | Don't open a browser tab on start (useful on a server or Raspberry Pi). |
| `--container` | Used by the Docker image (see [Run with Docker](#run-with-docker)). Listens on every interface inside the container, because Docker can't forward to the container's own `127.0.0.1`, but keeps the this-computer-only rules with no access code. It's only safe when the port is published to `127.0.0.1` on the host, as `compose.yaml` does, so don't use it outside Docker. |

## Run with Docker

Docker runs Primo in a container with its own copy of Python and every package, so there's nothing else to install. This is the easiest way on **Windows**, and it works the same on macOS and Linux.

First, **install Docker Desktop** from docker.com and start it. On Windows it needs WSL 2 (the Windows Subsystem for Linux); the installer offers to set it up. Wait until Docker Desktop says it's running. On a Mac, if a terminal then says `command not found: docker`, add Docker's folder to your PATH: `echo 'export PATH="$HOME/.docker/bin:$PATH"' >> ~/.zshrc` and open a new terminal (`>>` adds the line to the end of zsh's startup file).

### The quick way: the published image

Every update to `main` is built and published as a ready-made image, `ghcr.io/argentii/primo`, by the workflow in `.github/workflows/docker.yml`. You don't need the code. In PowerShell (Windows) or Terminal (Mac), run this as one line:

```sh
docker run -d --name primo --restart unless-stopped -p 127.0.0.1:8000:8000 -v primo-data:/data ghcr.io/argentii/primo:latest
```

- `docker run` downloads the image the first time, then creates and starts a container from it.
- `-d` (detached) runs it in the background.
- `--name primo` names the container, so later commands can say `primo`.
- `--restart unless-stopped` starts it again after a reboot (whenever Docker Desktop is running), until you stop it yourself.
- `-p 127.0.0.1:8000:8000` makes the page reachable at http://localhost:8000 from this computer only. Keep the `127.0.0.1:` part: Primo has no login.
- `-v primo-data:/data` keeps your presets in a Docker volume named `primo-data`, so they survive updates.

Then open **http://localhost:8000**.

| Command | What it does |
|---|---|
| `docker stop primo` / `docker start primo` | Stops / starts it again. |
| `docker logs -f primo` | Shows what it prints. `-f` (follow) keeps showing new lines; Ctrl+C stops watching. |
| `docker pull ghcr.io/argentii/primo:latest` then `docker rm -f primo`, then the `docker run` line above again | Updates to the newest version. `pull` downloads it; `rm -f` (force) removes the running old container. Your presets stay in the volume. |

If `docker run` says `denied` or `unauthorized`, the package is still private (see [Publishing the Docker image](#publishing-the-docker-image)).

### From the code, with Docker Compose

This is the way to go if you have the code (to change it, or before the image is published). Compose uses the published image when it can download it, and otherwise builds one from the `Dockerfile`.

**1. Get the code** (see [Install](#install): `git clone`, or download the ZIP from GitHub and unzip it) and open a terminal in the `primo` folder: on Windows, PowerShell or Terminal (in File Explorer, right-click the folder and choose **Open in Terminal**).

**2. Build and start it:**

```sh
docker compose up -d --build
```

- `docker compose` reads `compose.yaml` in this folder, which describes the Primo container, its port and where it keeps your presets.
- `up` creates the container and starts it.
- `-d` (detached) runs it in the background, so you get the terminal back and can close it.
- `--build` builds the image from the `Dockerfile` in this folder, so it includes any changes you made. The first build downloads Python and the packages and takes a few minutes; later builds reuse what hasn't changed. Leave `--build` off to use the published image instead.

**3. Open http://localhost:8000** in your browser. (It doesn't open a tab by itself the way `python -m labelapp` does.)

Primo keeps running in the background, and starts again on its own after a restart whenever Docker Desktop is running (`restart: unless-stopped` in `compose.yaml`). For that, turn on **Start Docker Desktop when you sign in** in Docker Desktop's settings.

Everyday commands (run them in the `primo` folder):

| Command | What it does |
|---|---|
| `docker compose down` | Stops Primo and removes the container. Your presets are kept. |
| `docker compose up -d` | Starts it again (no `--build` needed if nothing changed). |
| `docker compose logs -f` | Shows what Primo prints. `-f` (follow) keeps showing new lines; Ctrl+C stops watching without stopping Primo. |
| `docker compose pull` then `docker compose up -d` | Updates to the newest published image. `pull` downloads it; `up` replaces the container if the image changed. |
| `git pull` then `docker compose up -d --build` | Updates to the newest code and builds it yourself. `git pull` downloads the changes, and `--build` rebuilds the image with them. |

### Notes for both ways

**Printing from Docker:** use Wi-Fi. Type the printer's IP address in the top bar as usual; the container reaches your network through your computer. **USB doesn't work in Docker** on Windows or macOS: Docker Desktop runs containers inside a small virtual machine that can't see your USB devices, so `usb` reports that no printer was found. For USB, run Primo with Python instead. **More → Download print job** works either way.

**Presets** are saved in a Docker volume named `primo-data` (shown in Docker Desktop under **Volumes**; both ways use the same one), not in `presets.json` in the folder, so they survive rebuilds and updates. `docker compose down` keeps them; only `docker compose down -v` (`-v` removes volumes too) deletes them. To back them up or move them in from a Python install:

```sh
docker cp primo:/data/presets.json presets-backup.json   # copy out of the container
docker cp presets.json primo:/data/presets.json          # copy in
docker restart primo                                     # then reload the page
```

`docker cp` copies a file between the container (`primo:` followed by a path inside it) and the current folder. It works the same whether you started Primo with `docker run` or Compose, since both name the container `primo`.

**Fonts** are built into the image. To add one, put it in `fonts/` and use the Compose way with `docker compose up -d --build`; the published image has only the bundled fonts. If you add Letter Gothic (see [Fonts](#fonts)), don't upload that image to a public registry such as Docker Hub, since its license doesn't allow sharing it.

**Another port:** with `docker run`, change the first 8000 in `-p 127.0.0.1:8000:8000`. With Compose, in `compose.yaml`, change the first number in `"127.0.0.1:8000:8000"` (for example `"127.0.0.1:8080:8000"`), run `docker compose up -d`, and open http://localhost:8080. Keep the `127.0.0.1:` part: it's what stops other computers from reaching Primo, which has no login.

**Sharing with other computers (optional):** this is Docker's version of `--host 0.0.0.0` (see [Run](#run)). In `compose.yaml`, change the port line to `"8000:8000"` (no `127.0.0.1:`, so other computers can connect) and add this line under `restart:`, at the same indent:

```yaml
    command: ["python", "-m", "labelapp", "--container", "--host", "0.0.0.0"]
```

Then run `docker compose up -d` and `docker compose logs` to see the access code. Others open `http://<your computer's IP>:8000/?code=<the code>`. A new code is made every time the container starts. On Windows, allow Docker Desktop through the firewall if it asks.

## Connect the printer

**Wi-Fi (recommended):**

1. Connect the PT-E550W to your Wi-Fi network from the printer's menu or with Brother's setup tool, and note its IP address. Reserving that address in your router keeps it from changing.
2. In the app's top bar, type the IP into **Printer** and press **Test**. Primo connects and asks the printer for its status: the tape loaded and its width, and any problem such as no tape or the cover open. The light beside it turns green when the printer is ready and orange when it isn't, and the text next to it says which and why. If the printer accepts the connection but doesn't report its status (some do this over Wi-Fi), Test says so and printing still works; Primo just can't check the tape first. The address is shared by both modes and remembered in this browser.

Before every print, Primo asks for the status again and stops with the printer's reason if it has no tape, the tape ran out, the cover is open, or it isn't a Brother P-touch (useful on a network where the saved address now belongs to something else). If the only problem is that the loaded tape isn't the width the labels were drawn for, it asks whether to **Print anyway**.

**USB:** type `usb` as the printer address. This needs libusb:

- macOS: `brew install libusb`
- Windows: the printer usually needs the WinUSB driver, installed with Zadig, plus `libusb-1.0.dll` in `C:\Windows\System32` (see [On Windows](#on-windows)).
- Linux: add a udev rule for vendor `04f9`, product `2060` so your user can open the device.

## Using the app

The page has two modes, chosen in the top bar: **Cables** (from a schematic) and **Quick label**. Both share the top bar (open a PDF, printer address and Test), the settings panel on the right, and the print bar along the bottom.

### Cables

1. **Open a schematic.** Press **Open PDF / CSV** (or ⌘O / Ctrl+O), or drop a PDF or Lucid CSV anywhere on the page. A PDF must be a vector PDF exported from the drawing tool; scans and "print to image" PDFs won't work. See [From a Lucid CSV](#from-a-lucid-csv) for the CSV. You can also start with a blank list and add cables by hand.
2. **Check the cable list.** Each row is one cable, shown as plain text so it's easy to scan.
   - **Print** ticks a cable in or out of the job. **Label text** is what prints. **Copies** is how many of that cable's labels to print; a grey number comes from its preset (2 by default, one per end).
   - **Preset** shows which preset styles the cable. "auto" means it was matched by its name (see [Presets](#presets)).
   - **Check** lists anything to look at: a name without a port, the same endpoint spelled two ways, a label sitting on a wire crossing, or more than one length note on one wire, tagged **Review**. Cables already sent to the printer are tagged **Printed**. **Needs review** (or the "… to review" link in the print bar) shows only the cables to review.
   - **From / To** shows the two ends as separate columns. They're hidden by default because the label text already holds them.
   - Click a column heading to sort by it (again to reverse). **Group by preset** splits the list under a heading per preset.
   - **Filter** (press `/` to jump there) narrows the list by name, type, length, media or preset.
3. **Edit cables.** Double-click a row, or select it and press Enter, to edit its cells; Enter saves, Escape cancels, Tab moves between cells. **Add cable** adds a blank row ready to type in.
4. **Change several at once.** Shift-click marks a range of rows, ⌘-click (Ctrl-click on Windows and Linux) marks single rows, and the bar that appears sets their preset or copies, turns printing on or off, or removes them.
5. **Undo.** **Undo** (or ⌘Z / Ctrl+Z) takes back the last change to the list: an edit, a removal, a change to marked rows, opening a new PDF, or clearing the job. A note after a removal also offers Undo.
6. **Check the preview.** Selecting a row previews its label at its true shape, with each printed dot shown.
   - **Label** shows the selected cable. **Whole job** shows every label in the job end to end, like the tape that comes out. **1:1** shows the selected label at roughly real size (how close depends on your screen).
   - Under each label is how many of it will print (×2, ×6). Its details are in the close-up (below).
   - **Rotate 90°** turns the preview a quarter turn clockwise each time, in every view and in Quick label. The turn is remembered, and the close-up opens turned the same way.
   - **Big, on the left** moves the preview above the cable list, so it stays in view while you work in the settings on the right, which then scroll on their own. There, and in Quick label, the Label view scales each label to fit the space so the whole label shows without scrolling, lined up on the right. **Back to the side** returns it.
   - Click a label in the preview (in any view, and in Quick label) to see it up close. It grows into the middle of the window over a darkened page and tilts slightly toward the pointer as you move over it. The line under it gives the label's end, preset, tape, length and count, and any notes: whether the text was shrunk or wrapped to fit, the size chosen for the whole preset, and text that's cut off (the print bar also counts those). **Rotate 90°** turns it a quarter turn clockwise each time, for reading a label that prints sideways. **Close**, Escape or a click outside the label puts it back. With reduce motion turned on in your system settings, it opens and closes without moving and doesn't tilt.
7. **Adjust the look** in the settings panel (see [Presets](#presets) and [Label settings](#label-settings)).
8. **Print** from the print bar along the bottom.
   - The left side reads out what the button will print: the number of labels, the tape and how much of it, plus anything cut off.
   - **Print** chooses: everything selected, **Not printed yet** (once something has been printed), or only one preset's cables (needed when presets use different tapes).
   - **Print** (or ⌘P / Ctrl+P) sends the job. Big jobs ask first: by default more than 20 labels or 1 m of tape. Change those numbers under **Job** in the settings; they're kept in this browser.
   - The result stays in the print bar after the note about it goes away. Errors stay until you dismiss them.
   - **More** has **Download print job (.bin)**, which saves the exact bytes the printer would receive, and **Export cable list (CSV)**. You can send a saved job later with `nc <printer-IP> 9100 < labels.bin` (`nc`, netcat, opens a connection to the printer on port 9100, and `<` feeds it the file; if it doesn't exit after printing, press Ctrl+C).

The cable list, including which cables were printed, is kept in this browser, so closing the tab or restarting Primo picks up where you left off. **Clear job** empties it (you can undo that too).

**Keys in the cable list:** ↑ ↓ move between rows (Home, End, Page Up and Page Down jump), Shift+↑/↓ marks rows as it goes, Space turns printing on or off (for all marked rows if the row is marked), Enter edits, `X` marks or unmarks a row, Escape unmarks everything, Delete removes the row or the marked rows.

### How the schematic is read

- **Cable names**: text shaped like `SRC.PORT-DST.PORT`, for example `SW1.HDMIOUT2-MONITOR.HDMI`.
- **Cable type**: from the wire's color, using the drawing's own cable color key when it has one.
- **Length and media**: notes like `(10ft UTP)` sitting on the same wire.

It follows the actual drawn wires (text placed on a line in Lucidchart sits in a gap in that line), so a note is attached to the wire it's on, not just to whatever text is nearby.

### From a Lucid CSV

In Lucidchart, choose **File > Export > CSV of Shape Data** and open that file in Primo. Every line in the drawing is one row of the CSV with all of its text, so a cable name and the note on the same line, like `(8ft UTP)`, always arrive together. Nothing has to be traced from the drawing's layout.

- **Cable type**: the CSV has no colors, so the type is guessed from the port names and notes: `HDMIIN` is HDMI, `LAN`, `DTP` or `(UTP)` is CAT6a, `RFIN` or `(RG6)` is Coaxial, `RS232` is Control, `70VOUT` is Speaker Wire, `AUDOUT` is 3 Conductor Audio. A cable with no hint, like `SP1.OUT2-SUB1A.IN`, takes the type of the devices it connects when they only carry one type. Check the **Type** column and edit any guess.
- **Pages**: a document with several pages (tabs) is read as a whole, and a cable on more than one page is listed once with the notes from every page. A **Page** menu appears next to **Open PDF / CSV** to read just one page.
- A cable name typed in a loose text box instead of on its line is still listed, with a review note, since its length note can't be matched to it.

### Quick label

For a one-off label typed by hand, as if you were using the printer's keyboard.

- **Text** prints exactly as typed. Enter starts a new line. Blank lines count: a blank line at the end nudges the text up, one at the start nudges it down. Dashes don't split lines here.
- The settings panel on the right works on this label only. **Start from preset** loads a preset's settings; **Save as a new preset** keeps your changes as a preset, and **Reset to the preset** undoes them.
- Set **Copies** and press **Print** in the print bar. Margin, cutting and resolution come from the Default preset.
- Your last quick label (text and settings) is remembered in this browser.

## Presets

The row of keys at the top of the settings panel chooses which preset you're editing. Each shows how many cables use it.

- **Default** applies to every cable that no other preset matches.
- Other presets store only what they change from Default, so a change to Default (a new font, say) carries through to them. Their changes show as chips; press × on a chip to go back to Default's value.
- A preset applies automatically to cables whose From or To end starts with one of its prefixes (**Use for cable ends starting with**). Spaces and case are ignored, so `USER` matches both `USER HDMI` and `USERHDMI`.
- Feed margin, cutting, resolution and the preview colors apply to a whole print job, so only Default sets them; they're hidden while you edit another preset.
- A preset can use a different tape from Default. One print job can only use one tape, so in that case print one preset at a time with the **Print** menu in the print bar and swap the cassette between runs.
- **Reset Default to factory settings** puts Default back the way it shipped.

Presets are saved in `presets.json`, created on first run from `presets.default.json`. It sits in the app's folder, or in the folder named by the `PRIMO_DATA_DIR` environment variable if that's set (Docker sets it to `/data`; see [Run with Docker](#run-with-docker)). To start completely over, delete `presets.json`. When the app is updated it upgrades an older `presets.json` automatically and keeps the old one as `presets.backup-vN.json`.

Included presets:

- **Default (cable wraps)**: label type Cable Wrap, 6 pt Liberation Sans Narrow Bold on 18 mm tape. The label breaks after its first dash (keeping the dash), the text is turned 90° counter-clockwise so each line runs across the tape, and the whole label is stacked 3 times with a blank line after each copy. `first-second` prints as `first-` / `second` / blank, three times.
- **User cables**: cables with an end starting with `USER` or `CAM/MIC`. Prints only that end, as written in the drawing, twice on one line with five spaces between (`USER HDMI     USER HDMI`), unrotated, in 36 pt DejaVu Sans Condensed Bold with label type General.

## Label settings

The settings are in four tabs: **Layout**, **Text**, **Spacing** and **Job** (Job is for the cable list only). A setting that doesn't apply right now is hidden rather than greyed out: for example the point size only shows when **Size** is **Fixed size**, and **Spaces between** only when the text repeats along a General label. A changed setting on a preset other than Default is tagged **changed**.

**Layout**

- **Label type**: named after the printer's own label modes.
  - **General**: the text as-is. **Times to print the text** repeats it along the label, separated by **Spaces between**.
  - **Cable Wrap**: **Times to print the text** stacks the whole label, with a blank line after each copy.
  - Both break a cable name after its first dash and keep the dash (`SW1.HDMIOUT2-` over `MONITOR.HDMI`).
  - Faceplate, Cable Flag, Patch Panel, Punch Block and Heat Shrink Tube are listed but not built yet.
- **Tape**: 18 mm is what this printer is used with. Other TZe and HSe widths are listed too.
- **Rotate text**: none, 90° counter-clockwise or 90° clockwise. Rotated, each line runs across the tape and the lines stack along it.
- **Text to print**: the full cable name, only the From or To end, or the end that matched the preset.
- **Add a type & length line**: a smaller line under the name, like `HDMI · 10ft UTP`, sized by **Info line size**.

**Text**

- **Font**: see [Fonts](#fonts).
- **Size**:
  - **Fixed size**: the size in **Size (pt)**.
  - **Largest that fits (each label)**: each label as big as its own text allows.
  - **Same size for all**: one size for every label using this preset, the largest at which none of them needs shrinking or wrapping. Labels look consistent across a whole job.
- **Character width (%)**: narrows or widens letters without changing their height, like the printer's own Width setting (67% is its "×2/3"). Narrow letters let long labels fit at a bigger size. The printer's built-in cable wraps look like roughly 75%.
- **Letter spacing**, **Line spacing**.
- **If text is cut off**:
  - **Shrink it until it fits** (the default): down to 3 pt at the smallest.
  - **Wrap long lines with "-"**: breaks a line that's too long with a `-` at the end and carries on below, the same way the dash rule does. This only helps rotated labels, where a line's length runs across the tape; unrotated labels are cut off because the text is too tall, so they're shrunk instead.
  - **Leave it and warn me**: prints as set; the preview warns about what will be cut off.
- **Border**, **White on black**.

**Spacing**: blank tape at each end, a fixed label length (0 fits the label to its text), the repeat settings above, and alignment.

**Job**: copies of each label, and on Default only: feed margin, cutting, high resolution, and the tape and ink colors used in the preview (they don't change what prints). **Ask before printing more than** sets when a big job asks first.

**Cut** (every job ends with a full cut):

- **Half-cut between labels, one strip**: the whole job comes out as one strip, scored between labels so they peel apart.
- **Cut after each cable's labels**: a cable's labels (its copies, and both ends if both print) are half-cut apart, then the tape is cut. A big batch comes out as one strip per cable, so nothing gets mixed up. The print bar says how many strips, and **Whole job** in the preview marks each cut with a dashed line.
- **Cut every label**: every label is cut off on its own.

## Fonts

The font menu has a **Monospaced** group and a **Proportional** group, with each family's weights from lightest to heaviest.

Bundled (all free to use and share; licenses are in `fonts/`):

- Monospaced: JetBrains Mono, Fira Code, IBM Plex Mono, Source Code Pro (Light to Bold or heavier), DejaVu Sans Mono.
- Proportional: Liberation Sans Narrow, DejaVu Sans, DejaVu Sans Condensed.

Monospaced fonts are wide, so for long cable wraps either lower the size or use **Character width** (at 75%, they all fit at 6.5 pt). For small text, SemiBold or heavier prints much more clearly than Regular or Light. Fira Code's joined characters (ligatures) aren't used; text prints exactly as typed.

The page itself uses IBM Plex Mono and DotGothic16 (for the preview's readouts), served from `static/fonts/` with their licenses, so it never loads anything from the internet. Likewise the tilt in the close-up view comes from [vanilla-tilt.js](https://github.com/micku7zu/vanilla-tilt.js) 1.8.1 (MIT), kept unchanged in `static/vendor/` with its license (npm checksum `sha512-hPB1XUsnh+SIeVSW2beb5RnuFxz4ZNgxjGD78o52F49gS4xaoLeEMh9qrQnJrnEn/vjjBI7IlxrrXmz4tGV0Kw==`).

**Adding fonts:** drop `.ttf`, `.otf` or Type 1 (`.pfb`, with its `.afm` file beside it for spacing) files into `fonts/` and restart the app. In Docker, rebuild instead: `docker compose up -d --build`.

**Matching the printer's own font:** the PT-E550W's monospaced built-in font is **Letter Gothic** (it shows as `LGO` on the printer's screen). The original is commercial. URW's version is free for non-commercial use under the Aladdin Free Public License: download `lettergothic.zip` from ctan.org/pkg/lettergothic and copy its `.pfb` and `.afm` files into `fonts/`. Because of that license, those files aren't included here and shouldn't be committed to a public copy of this app. URW's version is narrower and lighter than the printer's: its Bold strokes print about one dot wide at 6 pt, and every cable wrap fits at 5.75 pt at full width (7.75 pt at 75% width).

## Print quality

The print head has 180 dots per inch across the tape and nothing can change that. Along the tape the printer can do 180, or 360 in high-resolution mode (on by default, a little slower).

For rotated cable wraps, the width of each letter runs across the tape, the coarse direction. At 6 pt a letter is only about 7–9 dots wide, so small text looks pixelated up close. The preview draws every dot as a square so you see exactly what will print; on tape each dot is about 0.14 mm and looks smoother. To get crisper small text:

- Use a bold or SemiBold weight. Regular-weight strokes are a single dot wide.
- Use a narrow font (Liberation Sans Narrow) or a narrower **Character width**, so long labels fit at a bigger size.

Text is drawn with FreeType's hinting directly onto the printer's dot grid, rather than drawn large and scaled down, which is why it stays sharp at 6 pt.

## Security

Primo has no login, so it's built to be reachable only from the computer it runs on:

- It listens on `127.0.0.1` (this computer only) unless you start it with `--host`, and then it requires the access code printed at start-up.
- In Docker, `compose.yaml` publishes the port on `127.0.0.1` only, which does the same job. The container runs as an ordinary user, not root, and can only write to its presets volume.
- It only answers requests addressed to `localhost`, `127.0.0.1` or `[::1]`. Open it at `http://localhost:8000`; your computer's network name or IP won't work unless you used `--host`. This blocks *DNS rebinding*, a trick where a hostile website points its own domain at your computer to talk to Primo.
- Actions such as printing or saving presets are refused unless they come from Primo's own page, so another website open in your browser can't trigger them. Other sites can't show Primo inside a frame either.
- The server caps sizes and numbers it receives (2,000 cables per request, 200 pt text, 1 m labels, 50 presets), and exported CSV cells that would open as spreadsheet formulas are made plain text.

The printer is the more exposed part: anyone on the same network can send it print jobs on port 9100, which has no login. Keep it on a network only you use, keep its firmware up to date, and set an admin password in its web page.

## Limitations

- **Status is checked before printing, not during.** If the tape runs out partway through a job, the printer stops and shows it on its own screen, but the app still reports the job as sent. If your printer doesn't answer status requests over Wi-Fi, even the check before printing is skipped.
- The printer's own label modes (Cable Wrap and so on) can't be triggered from a computer: it only accepts raster images. The app draws the same layouts itself.
- One tape width per print job.
- The cable list is kept in this browser only. Another browser, or a private window, starts empty; use **More → Export cable list (CSV)** to keep a copy elsewhere.

## Development

Run the tests:

```sh
pip install pytest httpx
python -m pytest tests -q
```

`pytest` runs the tests and `httpx` lets them call the web API without starting a server.

`-q` (quiet) prints a short summary instead of every test name. One test renders every cable in a real schematic, encodes the print job, decodes it back and checks it matches the rendered labels dot for dot. It uses the first PDF in `test_schematic/`, or the file named by the `LABELAPP_SAMPLE_PDF` environment variable, and is skipped if there's none.

### Publishing the Docker image

`.github/workflows/docker.yml` builds the image for Intel/AMD and ARM (`linux/amd64`, `linux/arm64`) and publishes it to GitHub's container registry as `ghcr.io/argentii/primo`, after the tests pass. It runs:

- on every push to `main`: tag `latest`;
- on a version tag: `git tag v1.0.0` then `git push origin v1.0.0` publishes tags `1.0.0` and `1.0` (`git tag` names the current commit; `git push origin <tag>` sends that tag to GitHub);
- by hand from the **Actions** tab (**Publish Docker image → Run workflow**) on any branch: tag named after the branch.

Every image also gets a `sha-<commit>` tag. The workflow builds from the repository's files, so fonts that aren't committed (Letter Gothic) are never in the published image.

The first publish creates the package as **private**, matching a private repository. To let anyone run it without logging in, open the package (the repository's page → **Packages** → **primo**) → **Package settings** → **Change visibility** → **Public**. A public image contains Primo's code, so anyone can read that code even if the repository stays private. To use a private package instead, each person needs access to it and runs `docker login ghcr.io` once, with their GitHub username and a personal access token that has the `read:packages` scope as the password.

Files:

```
labelapp/__main__.py  starts the server (python -m labelapp)
labelapp/app.py       web API (FastAPI)
labelapp/extract.py   PDF -> cable list (text, wire tracing, color key)
labelapp/lucid_csv.py Lucid "CSV of Shape Data" -> cable list (names, notes, guessed types, pages)
labelapp/render.py    label layout, sizing, wrapping and rendering
labelapp/text.py      hinted 1-bit text at separate across/along resolutions (FreeType)
labelapp/presets.py   presets: storage, upgrades, matching cables to presets
labelapp/printer.py   print job encoding and sending
static/               the web page (static/fonts: its fonts; static/vendor: vanilla-tilt.js; each with its license)
fonts/                label fonts and their licenses
tests/                tests
Dockerfile            how the Docker image is built
compose.yaml          runs the image: port, presets volume, restart policy
.github/workflows/docker.yml  tests, then builds and publishes the image to ghcr.io
.dockerignore         files kept out of the image (tests, your presets, .git, .venv)
```

Printer protocol handling uses the open-source [`ptouch`](https://github.com/nbuchwitz/ptouch) library (LGPL-2.1), with the PT-E550W layout from Brother's Raster Command Reference.

**Updating packages:** Primo's own needs are in `requirements.in`; `requirements.txt` is generated from it with exact versions and checksums. To move to newer versions on purpose:

```sh
pip install pip-tools
pip-compile --generate-hashes --allow-unsafe --strip-extras --upgrade requirements.in
python -m pytest tests -q
```

`--generate-hashes` records each file's checksum, `--allow-unsafe` also pins pip's own tools if any package needs them, `--strip-extras` keeps the file plain, and `--upgrade` picks the newest versions allowed instead of keeping the current ones. Run the tests before committing the new `requirements.txt`.

Keep this README up to date: when a feature is added or changed, update the matching section here in the same change.
