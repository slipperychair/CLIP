use base64::{ engine::general_purpose::STANDARD as BASE64, Engine as _ };
use serde::Serialize;

use std::{
    collections::VecDeque,
    path::Path,
    ptr::{ null, null_mut },
    sync::Mutex,
    thread,
    time::{ SystemTime, UNIX_EPOCH },
};

use tauri::{ AppHandle, Emitter, Manager, State };

use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::{
        DataExchange::{
            AddClipboardFormatListener,
            CloseClipboard,
            GetClipboardData,
            GetClipboardOwner,
            OpenClipboard,
            RemoveClipboardFormatListener,
        },
        LibraryLoader::GetModuleHandleW,
        Memory::{ GlobalLock, GlobalSize, GlobalUnlock },
        Threading::{
            GetCurrentProcessId,
            OpenProcess,
            QueryFullProcessImageNameW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
    UI::WindowsAndMessaging::{
        CreateWindowExW,
        DefWindowProcW,
        DestroyWindow,
        DispatchMessageW,
        GetMessageW,
        GetWindowLongPtrW,
        GetWindowThreadProcessId,
        RegisterClassW,
        SetWindowLongPtrW,
        TranslateMessage,
        CREATESTRUCTW,
        GWLP_USERDATA,
        HWND_MESSAGE,
        MSG,
        WM_CLIPBOARDUPDATE,
        WM_NCCREATE,
        WNDCLASSW,
    },
};

// Standard Windows clipboard formats.
const CF_UNICODETEXT: u32 = 13;
const CF_DIB: u32 = 8;
const CF_DIBV5: u32 = 17;
const CF_HDROP: u32 = 15;

// Bounded-memory policy. Images remain raw BMP bytes in Rust; Base64 is
// generated only for the selected preview and sent to the frontend on demand.
const MAX_HISTORY_ITEMS: usize = 100;
const MAX_TEXT_BYTES: usize = 256 * 1024;
const MAX_IMAGE_DIB_BYTES: usize = 12 * 1024 * 1024;
const MAX_FILE_LIST_BYTES: usize = 256 * 1024;
const MAX_FILES_PER_ITEM: usize = 100;
const MAX_HISTORY_MEMORY_BYTES: usize = 40 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardItem {
    pub id: String,

    #[serde(rename = "type")]
    pub kind: String,

    pub app: String,
    pub source_mark: String,
    pub timestamp_ms: u64,
    pub preview: String,
    pub content: String,
    pub pinned: bool,

    // Raw bitmap bytes stay in the Rust history. They are converted to a
    // data URL only when the user explicitly opens the image preview.
    #[serde(skip)]
    image_data: Option<Vec<u8>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,

    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardItemSummary {
    pub id: String,

    #[serde(rename = "type")]
    pub kind: String,

    pub app: String,
    pub source_mark: String,
    pub timestamp_ms: u64,
    pub preview: String,
    pub pinned: bool,
    pub file_count: usize,
}

#[derive(Default)]
struct InsertResult {
    item: Option<ClipboardItemSummary>,
    evicted_ids: Vec<String>,
}

#[derive(Default)]
pub struct ClipboardHistory {
    items: VecDeque<ClipboardItem>,
    next_id: u64,
}

pub struct ClipboardSettings {
    advanced_capture_enabled: bool,
    // When false, clipboard updates are ignored while the main window is hidden.
    pub background_monitoring: bool,
}

impl Default for ClipboardSettings {
    fn default() -> Self {
        Self {
            advanced_capture_enabled: false,
            background_monitoring: true,
        }
    }
}

impl ClipboardItem {
    fn memory_size(&self) -> usize {
        // Capacity is a better estimate of allocated string/vector storage
        // than length alone. This remains an estimate, not an OS RSS reading.
        std::mem::size_of::<Self>() +
            self.id.capacity() +
            self.app.capacity() +
            self.source_mark.capacity() +
            self.preview.capacity() +
            self.content.capacity() +
            self.image_data.as_ref().map_or(0, Vec::capacity) +
            self.image_data_url.as_ref().map_or(0, String::capacity) +
            self.files.capacity() * std::mem::size_of::<String>() +
            self.files.iter().map(String::capacity).sum::<usize>()
    }

    fn has_same_payload(&self, other: &Self) -> bool {
        self.kind == other.kind &&
            self.content == other.content &&
            self.image_data == other.image_data &&
            self.files == other.files
    }

    fn summary(&self) -> ClipboardItemSummary {
        ClipboardItemSummary {
            id: self.id.clone(),
            kind: self.kind.clone(),
            app: self.app.clone(),
            source_mark: self.source_mark.clone(),
            timestamp_ms: self.timestamp_ms,
            preview: self.preview.clone(),
            pinned: self.pinned,
            file_count: self.files.len(),
        }
    }
}

impl ClipboardHistory {
    fn make_item(
        &mut self,
        kind: &str,
        app_name: String,
        preview: String,
        content: String,
        image_data: Option<Vec<u8>>,
        files: Vec<String>
    ) -> ClipboardItem {
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        self.next_id = self.next_id.wrapping_add(1);
        let id = format!("{}-{}", timestamp_ms, self.next_id);

        ClipboardItem {
            id,
            kind: kind.to_string(),
            source_mark: make_source_mark(&app_name),
            app: app_name,
            timestamp_ms,
            preview,
            content,
            pinned: false,
            image_data,
            image_data_url: None,
            files,
        }
    }

    fn total_memory_size(&self) -> usize {
        self.items.iter().map(ClipboardItem::memory_size).sum()
    }

    fn insert_item(&mut self, item: ClipboardItem) -> InsertResult {
        if item.memory_size() > MAX_HISTORY_MEMORY_BYTES {
            return InsertResult::default();
        }

        if self.items.front().is_some_and(|latest| latest.has_same_payload(&item)) {
            return InsertResult::default();
        }

        let inserted_id = item.id.clone();
        // Move the payload into history instead of cloning it. This is
        // particularly important for multi-megabyte clipboard images.
        self.items.push_front(item);
        let mut evicted_ids = Vec::new();

        // Calculate the bounded history footprint once, then update the
        // running total as entries are evicted.
        let mut total_bytes = self.total_memory_size();

        // Evict the oldest unpinned entries first. If pinned entries alone
        // consume the budget, the newest unpinned entry may be discarded.
        while self.items.len() > MAX_HISTORY_ITEMS || total_bytes > MAX_HISTORY_MEMORY_BYTES {
            let oldest_unpinned = self.items.iter().rposition(|entry| !entry.pinned);

            if let Some(index) = oldest_unpinned {
                if let Some(evicted) = self.items.remove(index) {
                    total_bytes = total_bytes.saturating_sub(evicted.memory_size());
                    evicted_ids.push(evicted.id);
                }
            } else {
                break;
            }
        }

        let inserted_summary = self.items
            .front()
            .filter(|entry| entry.id == inserted_id)
            .map(ClipboardItem::summary);

        InsertResult {
            item: inserted_summary,
            evicted_ids,
        }
    }

    fn insert_text(&mut self, content: String, app_name: String) -> InsertResult {
        if content.trim().is_empty() || content.len() > MAX_TEXT_BYTES {
            return InsertResult::default();
        }

        let preview: String = content
            .chars()
            .map(|character| {
                match character {
                    '\n' | '\r' => ' ',
                    other => other,
                }
            })
            .take(120)
            .collect();

        let trimmed = content.trim_start();
        let kind = if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
            "link"
        } else {
            "text"
        };

        let item = self.make_item(kind, app_name, preview, content, None, Vec::new());
        self.insert_item(item)
    }

    fn insert_image(
        &mut self,
        image_data: Vec<u8>,
        width: u32,
        height: u32,
        app_name: String
    ) -> InsertResult {
        let preview = format!("Clipboard image · {} × {}", width, height);
        let item = self.make_item(
            "image",
            app_name,
            preview,
            String::new(),
            Some(image_data),
            Vec::new()
        );
        self.insert_item(item)
    }

    fn insert_files(&mut self, files: Vec<String>, app_name: String) -> InsertResult {
        if files.is_empty() {
            return InsertResult::default();
        }

        let first_name = Path::new(&files[0])
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| files[0].clone());

        let preview = if files.len() == 1 {
            first_name
        } else {
            format!("{} · +{} more", first_name, files.len() - 1)
        };

        // Store paths once. The separate `files` vector is the authoritative
        // representation; do not also join it into `content`.
        let item = self.make_item("file", app_name, preview, String::new(), None, files);
        self.insert_item(item)
    }

    fn snapshot_summaries(&self) -> Vec<ClipboardItemSummary> {
        self.items.iter().map(ClipboardItem::summary).collect()
    }

    fn get_item_detail(&self, id: &str) -> Option<ClipboardItem> {
        let stored = self.items.iter().find(|item| item.id == id)?;

        let image_data_url = stored.image_data
            .as_ref()
            .map(|bytes| { format!("data:image/bmp;base64,{}", BASE64.encode(bytes)) });

        Some(ClipboardItem {
            id: stored.id.clone(),
            kind: stored.kind.clone(),
            app: stored.app.clone(),
            source_mark: stored.source_mark.clone(),
            timestamp_ms: stored.timestamp_ms,
            preview: stored.preview.clone(),
            content: stored.content.clone(),
            pinned: stored.pinned,
            // Do not clone the retained raw bitmap when producing IPC detail.
            image_data: None,
            image_data_url,
            files: stored.files.clone(),
        })
    }

    fn delete(&mut self, id: &str) -> bool {
        let previous_len = self.items.len();
        self.items.retain(|item| item.id != id);
        self.items.len() != previous_len
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }

    fn toggle_pin(&mut self, id: &str) -> Option<bool> {
        let item = self.items.iter_mut().find(|item| item.id == id)?;
        item.pinned = !item.pinned;
        Some(item.pinned)
    }

    fn contains_item(&self, id: &str) -> bool {
        self.items.iter().any(|item| item.id == id)
    }

    fn summary_for_ids(&self, ids: &[String]) -> Vec<ClipboardItemSummary> {
        ids.iter()
            .filter_map(|id| self.items.iter().find(|item| &item.id == id))
            .map(ClipboardItem::summary)
            .collect()
    }

    fn search_ids(&self, query: &str) -> Vec<String> {
        let query = query.trim().to_lowercase();
        if query.is_empty() {
            return Vec::new();
        }

        self.items
            .iter()
            .filter(|item| {
                item.app.to_lowercase().contains(&query) ||
                    item.kind.to_lowercase().contains(&query) ||
                    item.preview.to_lowercase().contains(&query) ||
                    item.content.to_lowercase().contains(&query) ||
                    item.files.iter().any(|path| path.to_lowercase().contains(&query))
            })
            .map(|item| item.id.clone())
            .collect()
    }
}

const MAX_COLLECTIONS: usize = 50;
const MAX_COLLECTION_NAME_CHARS: usize = 48;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionSummary {
    pub id: String,
    pub name: String,
    pub item_count: usize,
    pub created_at_ms: u64,
}

struct ClipboardCollection {
    id: String,
    name: String,
    item_ids: Vec<String>,
    created_at_ms: u64,
}

#[derive(Default)]
pub struct ClipboardCollections {
    collections: Vec<ClipboardCollection>,
    next_id: u64,
}

impl ClipboardCollections {
    fn validate_name(&self, name: &str, except_id: Option<&str>) -> Result<String, String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("Collection name cannot be empty.".to_string());
        }
        if trimmed.chars().count() > MAX_COLLECTION_NAME_CHARS {
            return Err(
                format!("Collection names must be {MAX_COLLECTION_NAME_CHARS} characters or fewer.")
            );
        }
        if
            self.collections
                .iter()
                .any(|collection| {
                    Some(collection.id.as_str()) != except_id &&
                        collection.name.eq_ignore_ascii_case(trimmed)
                })
        {
            return Err("A collection with that name already exists.".to_string());
        }
        Ok(trimmed.to_string())
    }

    fn summaries(&self) -> Vec<CollectionSummary> {
        self.collections
            .iter()
            .map(|collection| CollectionSummary {
                id: collection.id.clone(),
                name: collection.name.clone(),
                item_count: collection.item_ids.len(),
                created_at_ms: collection.created_at_ms,
            })
            .collect()
    }

    fn prune_missing_items(&mut self, history: &ClipboardHistory) {
        for collection in &mut self.collections {
            collection.item_ids.retain(|id| history.contains_item(id));
        }
    }

    fn create(&mut self, name: &str) -> Result<CollectionSummary, String> {
        if self.collections.len() >= MAX_COLLECTIONS {
            return Err(format!("CLIP supports up to {MAX_COLLECTIONS} temporary collections."));
        }

        let name = self.validate_name(name, None)?;
        let created_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        self.next_id = self.next_id.wrapping_add(1);
        let collection = ClipboardCollection {
            id: format!("collection-{created_at_ms}-{}", self.next_id),
            name,
            item_ids: Vec::new(),
            created_at_ms,
        };

        let summary = CollectionSummary {
            id: collection.id.clone(),
            name: collection.name.clone(),
            item_count: 0,
            created_at_ms,
        };

        self.collections.push(collection);
        Ok(summary)
    }

    fn rename(&mut self, id: &str, name: &str) -> Result<CollectionSummary, String> {
        let name = self.validate_name(name, Some(id))?;
        let collection = self.collections
            .iter_mut()
            .find(|collection| collection.id == id)
            .ok_or_else(|| "Collection no longer exists.".to_string())?;

        collection.name = name;
        Ok(CollectionSummary {
            id: collection.id.clone(),
            name: collection.name.clone(),
            item_count: collection.item_ids.len(),
            created_at_ms: collection.created_at_ms,
        })
    }

    fn delete(&mut self, id: &str) -> bool {
        let previous_len = self.collections.len();
        self.collections.retain(|collection| collection.id != id);
        self.collections.len() != previous_len
    }

    fn add_item(&mut self, collection_id: &str, item_id: &str) -> Result<bool, String> {
        let collection = self.collections
            .iter_mut()
            .find(|collection| collection.id == collection_id)
            .ok_or_else(|| "Collection no longer exists.".to_string())?;

        if collection.item_ids.iter().any(|existing| existing == item_id) {
            return Ok(false);
        }

        if collection.item_ids.len() >= MAX_HISTORY_ITEMS {
            return Err(format!("A collection can contain up to {MAX_HISTORY_ITEMS} items."));
        }

        collection.item_ids.push(item_id.to_string());
        Ok(true)
    }

    fn remove_item(&mut self, collection_id: &str, item_id: &str) -> bool {
        let Some(collection) = self.collections
            .iter_mut()
            .find(|collection| collection.id == collection_id) else {
            return false;
        };

        let previous_len = collection.item_ids.len();
        collection.item_ids.retain(|existing| existing != item_id);
        previous_len != collection.item_ids.len()
    }

    fn remove_item_from_all(&mut self, item_id: &str) {
        for collection in &mut self.collections {
            collection.item_ids.retain(|existing| existing != item_id);
        }
    }

    fn clear_memberships(&mut self) {
        for collection in &mut self.collections {
            collection.item_ids.clear();
        }
    }

    fn item_collections(&self, item_id: &str) -> Vec<String> {
        self.collections
            .iter()
            .filter(|collection| collection.item_ids.iter().any(|id| id == item_id))
            .map(|collection| collection.id.clone())
            .collect()
    }

    fn items(
        &mut self,
        collection_id: &str,
        history: &ClipboardHistory
    ) -> Option<Vec<ClipboardItemSummary>> {
        let collection = self.collections
            .iter_mut()
            .find(|collection| collection.id == collection_id)?;

        collection.item_ids.retain(|id| history.contains_item(id));
        Some(history.summary_for_ids(&collection.item_ids))
    }
}

fn make_source_mark(app_name: &str) -> String {
    let initials: String = app_name
        .split_whitespace()
        .filter_map(|word| word.chars().next())
        .take(2)
        .map(|character| character.to_ascii_uppercase())
        .collect();

    if initials.is_empty() {
        "??".to_string()
    } else {
        initials
    }
}

fn read_clipboard_text() -> Option<String> {
    unsafe {
        if OpenClipboard(null_mut()) == 0 {
            return None;
        }

        let data = GetClipboardData(CF_UNICODETEXT);
        let result = if data.is_null() {
            None
        } else {
            let size = GlobalSize(data);

            if size < 2 || size > MAX_TEXT_BYTES {
                None
            } else {
                let pointer = GlobalLock(data) as *const u16;

                if pointer.is_null() {
                    None
                } else {
                    let unit_count = size / std::mem::size_of::<u16>();
                    let wide_text = std::slice::from_raw_parts(pointer, unit_count);
                    let end = wide_text
                        .iter()
                        .position(|unit| *unit == 0)
                        .unwrap_or(unit_count);
                    let text = String::from_utf16_lossy(&wide_text[..end]);

                    let _ = GlobalUnlock(data);
                    Some(text)
                }
            }
        };

        let _ = CloseClipboard();
        result
    }
}

fn copy_clipboard_global_format(format: u32, max_bytes: usize) -> Option<Vec<u8>> {
    unsafe {
        if OpenClipboard(null_mut()) == 0 {
            return None;
        }

        let data = GetClipboardData(format);
        let result = if data.is_null() {
            None
        } else {
            let size = GlobalSize(data);

            if size == 0 || size > max_bytes {
                None
            } else {
                let pointer = GlobalLock(data) as *const u8;

                if pointer.is_null() {
                    None
                } else {
                    // Reserve room for the BMP file header as well. DIB
                    // conversion can then prepend its 14-byte header in the
                    // same allocation instead of retaining two image buffers.
                    let mut bytes = Vec::with_capacity(size.saturating_add(14));
                    bytes.extend_from_slice(std::slice::from_raw_parts(pointer, size));
                    let _ = GlobalUnlock(data);
                    Some(bytes)
                }
            }
        };

        let _ = CloseClipboard();
        result
    }
}

fn read_u16(data: &[u8], offset: usize) -> Option<u16> {
    let bytes: [u8; 2] = data
        .get(offset..offset + 2)?
        .try_into()
        .ok()?;
    Some(u16::from_le_bytes(bytes))
}

fn read_u32(data: &[u8], offset: usize) -> Option<u32> {
    let bytes: [u8; 4] = data
        .get(offset..offset + 4)?
        .try_into()
        .ok()?;
    Some(u32::from_le_bytes(bytes))
}

fn read_i32(data: &[u8], offset: usize) -> Option<i32> {
    let bytes: [u8; 4] = data
        .get(offset..offset + 4)?
        .try_into()
        .ok()?;
    Some(i32::from_le_bytes(bytes))
}

fn dib_to_bmp(mut dib: Vec<u8>) -> Option<(Vec<u8>, u32, u32)> {
    // BITMAPINFOHEADER and BITMAPV5HEADER are at least 40 bytes.
    if dib.len() < 40 {
        return None;
    }

    let header_size = read_u32(&dib, 0)? as usize;
    if !(40..=124).contains(&header_size) || header_size > dib.len() {
        return None;
    }

    let width = read_i32(&dib, 4)?;
    let signed_height = read_i32(&dib, 8)?;
    let bit_count = read_u16(&dib, 14)?;
    let compression = read_u32(&dib, 16)?;
    let colors_used = read_u32(&dib, 32)? as usize;

    if width <= 0 || signed_height == 0 {
        return None;
    }

    let width = width as u32;
    let height = signed_height.unsigned_abs();

    if width > 12_000 || height > 12_000 || (width as u64) * (height as u64) > 32_000_000 {
        return None;
    }

    if !matches!(bit_count, 1 | 4 | 8 | 16 | 24 | 32) {
        return None;
    }

    // BI_RGB, BI_RLE8, BI_RLE4, BI_BITFIELDS, BI_ALPHABITFIELDS.
    if !matches!(compression, 0 | 1 | 2 | 3 | 6) {
        return None;
    }

    let palette_entries = if colors_used > 0 {
        colors_used
    } else if bit_count <= 8 {
        1usize << bit_count
    } else {
        0
    };

    let palette_bytes = palette_entries.checked_mul(4)?;
    let masks_bytes = if header_size == 40 {
        match compression {
            3 => 12,
            6 => 16,
            _ => 0,
        }
    } else {
        0
    };

    let pixel_offset_in_dib = header_size.checked_add(palette_bytes)?.checked_add(masks_bytes)?;

    if pixel_offset_in_dib > dib.len() {
        return None;
    }

    let dib_len = dib.len();
    let file_size = (14usize).checked_add(dib_len)?;
    let file_size_u32 = u32::try_from(file_size).ok()?;
    let pixel_offset_u32 = u32::try_from((14usize).checked_add(pixel_offset_in_dib)?).ok()?;

    // The source Vec reserved 14 extra bytes when it was copied from the
    // clipboard. Grow its logical length, shift DIB bytes right in-place,
    // and write the BMP header without allocating a second image-sized Vec.
    dib.reserve(14);
    dib.resize(file_size, 0);
    dib.copy_within(0..dib_len, 14);
    dib[0..2].copy_from_slice(b"BM");
    dib[2..6].copy_from_slice(&file_size_u32.to_le_bytes());
    dib[6..10].fill(0);
    dib[10..14].copy_from_slice(&pixel_offset_u32.to_le_bytes());

    Some((dib, width, height))
}

fn read_clipboard_image() -> Option<(Vec<u8>, u32, u32)> {
    // Retain compact raw BMP bytes. Base64 encoding is deferred until the
    // selected image is requested by the frontend.
    let dib = copy_clipboard_global_format(CF_DIBV5, MAX_IMAGE_DIB_BYTES).or_else(||
        copy_clipboard_global_format(CF_DIB, MAX_IMAGE_DIB_BYTES)
    )?;

    let (bmp, width, height) = dib_to_bmp(dib)?;
    Some((bmp, width, height))
}

fn read_clipboard_files() -> Option<Vec<String>> {
    let data = copy_clipboard_global_format(CF_HDROP, MAX_FILE_LIST_BYTES)?;

    // DROPFILES: pFiles (DWORD), POINT (8 bytes), fNC (BOOL), fWide (BOOL).
    if data.len() < 20 {
        return None;
    }

    let file_names_offset = read_u32(&data, 0)? as usize;
    let is_wide = read_i32(&data, 16)? != 0;

    if
        !is_wide ||
        file_names_offset < 20 ||
        file_names_offset >= data.len() ||
        file_names_offset % 2 != 0
    {
        return None;
    }

    let unit_count = (data.len() - file_names_offset) / 2;
    let mut cursor = 0usize;
    let mut total_path_bytes = 0usize;
    let mut files = Vec::new();

    while cursor < unit_count && files.len() < MAX_FILES_PER_ITEM {
        let start = cursor;

        while cursor < unit_count {
            let offset = file_names_offset + cursor * 2;
            let unit = read_u16(&data, offset)?;
            if unit == 0 {
                break;
            }
            cursor += 1;
            if cursor - start > 32_768 {
                return None;
            }
        }

        if cursor == start {
            break;
        }

        let mut path_units = Vec::with_capacity(cursor - start);
        for index in start..cursor {
            path_units.push(read_u16(&data, file_names_offset + index * 2)?);
        }

        let path = String::from_utf16_lossy(&path_units);
        total_path_bytes = total_path_bytes.checked_add(path.len())?;
        if total_path_bytes > MAX_FILE_LIST_BYTES {
            return None;
        }
        files.push(path);

        // Move past this path's terminating NUL. The next NUL ends the list.
        cursor += 1;
    }

    if files.is_empty() {
        None
    } else {
        Some(files)
    }
}

fn source_application_name() -> String {
    unsafe {
        let owner = GetClipboardOwner();
        if owner.is_null() {
            return "Unknown application".to_string();
        }

        let mut process_id = 0u32;
        GetWindowThreadProcessId(owner, &mut process_id);
        if process_id == 0 {
            return "Unknown application".to_string();
        }

        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id);
        if process.is_null() {
            return "Unknown application".to_string();
        }

        let mut buffer = vec![0u16; 2_048];
        let mut length = buffer.len() as u32;
        let success = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length);
        let _ = CloseHandle(process);

        if success == 0 || length == 0 {
            return "Unknown application".to_string();
        }

        let full_path = String::from_utf16_lossy(&buffer[..length as usize]);
        let executable = Path::new(&full_path)
            .file_stem()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();

        friendly_application_name(&executable)
    }
}

fn friendly_application_name(executable: &str) -> String {
    match executable.to_ascii_lowercase().as_str() {
        "code" => "Visual Studio Code".to_string(),
        "msedge" => "Microsoft Edge".to_string(),
        "chrome" => "Google Chrome".to_string(),
        "notepad" => "Notepad".to_string(),
        "explorer" => "File Explorer".to_string(),
        "devenv" => "Visual Studio".to_string(),
        "windowsterminal" => "Windows Terminal".to_string(),
        "powershell" => "Windows PowerShell".to_string(),
        "pwsh" => "PowerShell".to_string(),
        "applicationframehost" => "Windows application".to_string(),
        "" => "Unknown application".to_string(),
        other => other.to_string(),
    }
}

fn emit_insert_result(app: &AppHandle, result: InsertResult) {
    if !result.evicted_ids.is_empty() {
        if let Ok(mut collections) = app.state::<Mutex<ClipboardCollections>>().lock() {
            for id in &result.evicted_ids {
                collections.remove_item_from_all(id);
            }
        }

        if let Err(error) = app.emit("clipboard-items-evicted", &result.evicted_ids) {
            eprintln!("[CLIP] Could not emit history eviction event: {error}");
        }
    }

    if let Some(item) = result.item {
        println!("[CLIP] Captured {} from: {}", item.kind, item.app);

        // Event payloads contain metadata only. Clipboard content and image
        // bytes are fetched lazily when the user selects an entry.
        if let Err(error) = app.emit("clipboard-item-added", &item) {
            eprintln!("[CLIP] Could not emit clipboard event: {error}");
        }
    }
}

fn process_clipboard_update(app: &AppHandle) {
    // When hidden capture is disabled, return before reading clipboard data.
    let window_is_visible = app
        .get_webview_window("main")
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(true);

    if !window_is_visible {
        let background_monitoring_enabled = app
            .state::<Mutex<ClipboardSettings>>()
            .lock()
            .map(|settings| settings.background_monitoring)
            .unwrap_or(true);

        if !background_monitoring_enabled {
            return;
        }
    }

    let app_name = source_application_name();

    if let Some(text) = read_clipboard_text() {
        if !text.trim().is_empty() {
            let result = {
                let history_state = app.state::<Mutex<ClipboardHistory>>();
                let Ok(mut history) = history_state.lock() else {
                    return;
                };
                history.insert_text(text, app_name)
            };

            emit_insert_result(app, result);
            return;
        }
    }

    let advanced_enabled = app
        .state::<Mutex<ClipboardSettings>>()
        .lock()
        .map(|settings| settings.advanced_capture_enabled)
        .unwrap_or(false);

    if !advanced_enabled {
        return;
    }

    if let Some((image_data, width, height)) = read_clipboard_image() {
        let result = {
            let history_state = app.state::<Mutex<ClipboardHistory>>();
            let Ok(mut history) = history_state.lock() else {
                return;
            };
            history.insert_image(image_data, width, height, app_name.clone())
        };

        emit_insert_result(app, result);
        return;
    }

    if let Some(files) = read_clipboard_files() {
        let result = {
            let history_state = app.state::<Mutex<ClipboardHistory>>();
            let Ok(mut history) = history_state.lock() else {
                return;
            };
            history.insert_files(files, app_name)
        };

        emit_insert_result(app, result);
    }
}

unsafe extern "system" fn clipboard_window_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    message: u32,
    wparam: usize,
    lparam: isize
) -> isize {
    match message {
        WM_NCCREATE => unsafe {
            let create_data = lparam as *const CREATESTRUCTW;
            if !create_data.is_null() {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, (*create_data).lpCreateParams as isize);
            }
            1
        }
        WM_CLIPBOARDUPDATE => unsafe {
            let app_pointer = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const AppHandle;
            if let Some(app) = app_pointer.as_ref() {
                process_clipboard_update(app);
            }
            0
        }
        _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
    }
}

fn run_listener(app: AppHandle) {
    unsafe {
        let instance = GetModuleHandleW(null());
        if instance.is_null() {
            eprintln!("[CLIP] Could not get application instance.");
            return;
        }

        let class_name_string = format!("CLIPClipboardListener_{}", GetCurrentProcessId());
        let class_name: Vec<u16> = class_name_string
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();

        let window_class = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(clipboard_window_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: null_mut(),
            hCursor: null_mut(),
            hbrBackground: null_mut(),
            lpszMenuName: null(),
            lpszClassName: class_name.as_ptr(),
        };

        if RegisterClassW(&window_class) == 0 {
            eprintln!("[CLIP] Could not register listener window.");
            return;
        }

        let app_pointer = Box::into_raw(Box::new(app));
        let hwnd = CreateWindowExW(
            0,
            class_name.as_ptr(),
            class_name.as_ptr(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            null_mut(),
            instance,
            app_pointer as *const std::ffi::c_void
        );

        if hwnd.is_null() {
            eprintln!("[CLIP] Could not create listener window.");
            drop(Box::from_raw(app_pointer));
            return;
        }

        if AddClipboardFormatListener(hwnd) == 0 {
            eprintln!("[CLIP] Could not register clipboard listener.");
            DestroyWindow(hwnd);
            drop(Box::from_raw(app_pointer));
            return;
        }

        println!("[CLIP] Windows clipboard listener is active.");

        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }

        RemoveClipboardFormatListener(hwnd);
        DestroyWindow(hwnd);
        drop(Box::from_raw(app_pointer));
    }
}

pub fn start_listener(app: AppHandle) {
    let result = thread::Builder
        ::new()
        .name("clip-clipboard-listener".to_string())
        .spawn(move || run_listener(app));

    if let Err(error) = result {
        eprintln!("[CLIP] Could not start clipboard thread: {error}");
    }
}

#[tauri::command]
pub fn get_clipboard_history(
    history: State<'_, Mutex<ClipboardHistory>>
) -> Vec<ClipboardItemSummary> {
    history
        .lock()
        .map(|history| history.snapshot_summaries())
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_clipboard_item(
    id: String,
    history: State<'_, Mutex<ClipboardHistory>>
) -> Option<ClipboardItem> {
    history
        .lock()
        .ok()
        .and_then(|history| history.get_item_detail(&id))
}

#[tauri::command]
pub fn search_clipboard_items(
    query: String,
    history: State<'_, Mutex<ClipboardHistory>>
) -> Vec<String> {
    history
        .lock()
        .map(|history| history.search_ids(&query))
        .unwrap_or_default()
}

#[tauri::command]
pub fn delete_clipboard_item(
    id: String,
    history: State<'_, Mutex<ClipboardHistory>>,
    collections: State<'_, Mutex<ClipboardCollections>>
) -> bool {
    let Ok(mut history) = history.lock() else {
        return false;
    };
    let deleted = history.delete(&id);

    if deleted {
        if let Ok(mut collections) = collections.lock() {
            collections.remove_item_from_all(&id);
        }
    }

    deleted
}

#[tauri::command]
pub fn clear_clipboard_history(
    history: State<'_, Mutex<ClipboardHistory>>,
    collections: State<'_, Mutex<ClipboardCollections>>
) {
    if let Ok(mut history) = history.lock() {
        history.clear();
    }
    if let Ok(mut collections) = collections.lock() {
        collections.clear_memberships();
    }
}

#[tauri::command]
pub fn toggle_clipboard_pin(
    id: String,
    history: State<'_, Mutex<ClipboardHistory>>
) -> Option<bool> {
    history
        .lock()
        .ok()
        .and_then(|mut history| history.toggle_pin(&id))
}

#[tauri::command]
pub fn get_advanced_capture_enabled(settings: State<'_, Mutex<ClipboardSettings>>) -> bool {
    settings
        .lock()
        .map(|settings| settings.advanced_capture_enabled)
        .unwrap_or(false)
}

#[tauri::command]
pub fn set_advanced_capture_enabled(
    enabled: bool,
    settings: State<'_, Mutex<ClipboardSettings>>
) -> bool {
    match settings.lock() {
        Ok(mut settings) => {
            settings.advanced_capture_enabled = enabled;
            true
        }
        Err(_) => false,
    }
}

// --------------------------------------------------
// Temporary collections
// --------------------------------------------------

#[tauri::command]
pub fn get_collections(
    history: State<'_, Mutex<ClipboardHistory>>,
    collections: State<'_, Mutex<ClipboardCollections>>
) -> Vec<CollectionSummary> {
    let Ok(history) = history.lock() else {
        return Vec::new();
    };
    let Ok(mut collections) = collections.lock() else {
        return Vec::new();
    };

    collections.prune_missing_items(&history);
    collections.summaries()
}

#[tauri::command]
pub fn create_collection(
    name: String,
    collections: State<'_, Mutex<ClipboardCollections>>
) -> Result<CollectionSummary, String> {
    collections
        .lock()
        .map_err(|_| "Collections are unavailable.".to_string())?
        .create(&name)
}

#[tauri::command]
pub fn rename_collection(
    id: String,
    name: String,
    collections: State<'_, Mutex<ClipboardCollections>>
) -> Result<CollectionSummary, String> {
    collections
        .lock()
        .map_err(|_| "Collections are unavailable.".to_string())?
        .rename(&id, &name)
}

#[tauri::command]
pub fn delete_collection(id: String, collections: State<'_, Mutex<ClipboardCollections>>) -> bool {
    collections
        .lock()
        .map(|mut collections| collections.delete(&id))
        .unwrap_or(false)
}

#[tauri::command]
pub fn get_collection_items(
    collection_id: String,
    history: State<'_, Mutex<ClipboardHistory>>,
    collections: State<'_, Mutex<ClipboardCollections>>
) -> Vec<ClipboardItemSummary> {
    let Ok(history) = history.lock() else {
        return Vec::new();
    };
    let Ok(mut collections) = collections.lock() else {
        return Vec::new();
    };

    collections.items(&collection_id, &history).unwrap_or_default()
}

#[tauri::command]
pub fn get_item_collections(
    item_id: String,
    collections: State<'_, Mutex<ClipboardCollections>>
) -> Vec<String> {
    collections
        .lock()
        .map(|collections| collections.item_collections(&item_id))
        .unwrap_or_default()
}

#[tauri::command]
pub fn add_item_to_collection(
    collection_id: String,
    item_id: String,
    history: State<'_, Mutex<ClipboardHistory>>,
    collections: State<'_, Mutex<ClipboardCollections>>
) -> Result<bool, String> {
    let history = history.lock().map_err(|_| "Clipboard history is unavailable.".to_string())?;

    if !history.contains_item(&item_id) {
        return Err("That clipboard entry is no longer available.".to_string());
    }

    let mut collections = collections
        .lock()
        .map_err(|_| "Collections are unavailable.".to_string())?;

    collections.add_item(&collection_id, &item_id)
}

#[tauri::command]
pub fn remove_item_from_collection(
    collection_id: String,
    item_id: String,
    collections: State<'_, Mutex<ClipboardCollections>>
) -> bool {
    collections
        .lock()
        .map(|mut collections| collections.remove_item(&collection_id, &item_id))
        .unwrap_or(false)
}
