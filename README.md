# CLIP

CLIP is a lightweight, local-first Windows clipboard manager built with Rust, Tauri 2, and vanilla JavaScript.

## Current capabilities

- Captures Unicode text through Windows clipboard-change notifications.
- Recognises plain-text HTTP and HTTPS URLs as links.
- Identifies the source application where Windows exposes a usable clipboard-owner window.
- Keeps history in memory only; clipboard entries are cleared when the process exits.
- Limits history to 100 entries and an approximate 40 MiB in-memory allocation budget. The backend accounts for string/vector capacities and evicts unpinned entries first.
- Supports pinning, deletion, clearing, search, filters, and sorting.
- Optional advanced capture for DIB/DIBV5 images and filesystem file/folder references. Advanced capture is off by default.
- Images are retained as raw BMP bytes in Rust; Base64 conversion and image transfer happen only when an image is selected. History and collection views receive metadata summaries, while full text and file paths are loaded on demand. File contents are not read; only copied paths are held in memory.

## Development

Requirements: Windows, Rust toolchain, Node.js, npm, and the Tauri 2 prerequisites.

```powershell
npm install
npm run tauri dev
```

To check the Rust backend separately:

```powershell
cargo check --manifest-path .\src-tauri\Cargo.toml
```

## Privacy and limits

Clipboard content is not written to a database or uploaded. Advanced capture is controlled from Settings and resets to off when CLIP exits. The current advanced-capture implementation previews clipboard bitmap data and copied filesystem paths; it does not restore images or files to the Windows clipboard yet. Custom application-specific formats, virtual files, and rich HTML/RTF content are not captured.

Source application attribution is best-effort and may be unavailable for some clipboard owners.


## Global shortcut and window lifecycle

- `Ctrl + Alt + Space` shows or focuses the existing CLIP window.
- `Escape` on the History page hides the window; `Escape` on the Settings page returns to History.
- The single-instance plugin forwards a second launch to the first running instance.
- The title-bar close button follows the saved close behaviour: hide to background (default) or exit CLIP.
- `File → Exit` always clears in-memory history and terminates CLIP.
- Background capture can be enabled or paused while the window is hidden. When paused, clipboard notifications are ignored before CLIP reads clipboard data.
- Optional Start with Windows registration is managed through the Tauri autostart plugin.
- Window preferences are stored as a small local preferences file. Clipboard entries are never written to that file or any other persistent store.


## Temporary Collections

- Create up to 50 temporary named collections.
- Add one clipboard entry to multiple collections without copying its content payload.
- Rename and delete collections independently of clipboard history.
- Remove an entry from a collection without deleting it from history.
- Collections support text, links, image previews, and file/folder path references.
- Collection membership is held in memory only and disappears when CLIP exits.
- Each collection is limited to 100 entries. Entries removed from clipboard history are removed from collections automatically, including when history memory limits evict them.
- Clearing clipboard history clears collection memberships but keeps collection names until the application exits.


## Performance and memory behaviour

- The Rust history is the source of truth for the 100-item and approximate 40 MiB limits.
- The WebView receives metadata-only history/collection summaries; full text, file paths and image data are fetched only for the selected item.
- The WebView releases the previously selected item's full payload when selection changes or the window is hidden. Pending detail requests are discarded if they finish after the window is hidden.
- Clipboard images are retained as raw BMP bytes in Rust. DIB-to-BMP conversion reuses the copied buffer where capacity permits, and Base64 expansion is created only for the selected image preview.
- File paths are stored once rather than both as a joined content string and as a path list.
- History evictions are sent to the WebView as IDs, so the frontend does not repeatedly encode every retained entry to estimate memory usage.
- Search runs against the Rust history and returns matching IDs; the WebView does not need every full text payload to search.
- Search requests are debounced to avoid scanning the history for every intermediate keystroke.
- The listener remains event-driven through Windows clipboard change notifications. This project does not use a periodic clipboard polling loop.

The memory limit is an application-level estimate, not a guarantee of total process RAM usage. WebView2, decoded image surfaces, Tauri and Windows runtime allocations are additional. Actual RAM and CPU usage must be measured on the target Windows machine.
