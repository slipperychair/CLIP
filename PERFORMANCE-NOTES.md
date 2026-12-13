# CLIP performance review

This update focuses on avoiding duplicate clipboard payloads rather than claiming a fixed RAM figure.

## Changes

1. **Metadata-first history**
   - `get_clipboard_history` and `get_collection_items` return item summaries.
   - Full text, file paths and image previews are fetched only for the selected item.
   - The frontend releases the previous selection's detail payload when selection changes.

2. **Raw image retention**
   - Rust retains BMP bytes rather than a Base64 data URL.
   - Base64 encoding occurs only when `get_clipboard_item` is requested for an image.
   - The insert path moves the image buffer into history instead of cloning it.

3. **Single file-path representation**
   - File paths remain in the file list.
   - They are no longer also copied into a joined `content` string.
   - Rust search scans the path list when needed.

4. **Authoritative memory eviction**
   - Rust measures the retained entries and emits exact evicted IDs.
   - The frontend no longer re-encodes each item with `TextEncoder` on every clipboard event.
   - Collection memberships are pruned when their referenced history items are evicted.

5. **Search and UI work**
   - Search runs in Rust and returns IDs, not clipboard bodies.
   - The frontend debounces search requests by 140 ms.
   - Sorting uses the numeric timestamp already stored on each item.

## Test plan on Windows

Run the app in development mode and compare Task Manager measurements before and after this update. Do not treat the figures as guaranteed targets; record the same conditions for each run.

1. **Idle:** launch CLIP, wait 60 seconds, record CLIP and WebView2 memory.
2. **Text history:** copy 30 short and 10 long text entries; record memory.
3. **Images:** enable Advanced capture, copy 3 large images, leave the list unselected, record memory; select an image, then select a text entry and record memory again.
4. **Files:** copy a folder containing multiple files; verify filenames render when selected.
5. **Search:** search a term near the beginning and near the end of a long copied text; verify both match.
6. **Eviction:** add enough data to exceed the history budget; verify old unpinned entries disappear and collection counts update.
7. **Collections:** add an entry, then force its eviction; verify the collection no longer contains a stale reference.
8. **Background:** hide the window and compare idle CPU after 60 seconds. Clipboard monitoring should remain message-driven, not polling-driven.

## Limits

- This update does not measure WebView2's own runtime memory.
- Selecting a large image still temporarily transfers an encoded image preview to the WebView and causes image decoding there.
- Windows, WebView2, Tauri and graphics allocations are outside the Rust history budget.
- A Rust compile and runtime regression test on Windows are required before treating this build as release-ready.

6. **Image conversion and hidden-window cleanup**
   - DIB-to-BMP conversion reuses the copied vector allocation for the 14-byte BMP header, avoiding a separate second full-size image vector in the common case.
   - If the window is hidden while a detail request is in flight, the returned payload is immediately released and is not rendered until the window is shown again.
