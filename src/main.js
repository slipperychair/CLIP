const historyList = document.querySelector("#history-list");
const searchInput = document.querySelector("#search-input");
const itemCount = document.querySelector("#item-count");
const filterRow = document.querySelector("#filter-row");
const panelTitle = document.querySelector("#panel-title");
const panelEyebrow = document.querySelector("#panel-eyebrow");
const newCollectionButton = document.querySelector("#new-collection");
const clearHistoryButton = document.querySelector("#clear-history");
const backToCollectionsButton = document.querySelector("#back-to-collections");
const detailActions = document.querySelector("#detail-actions");
const collectionActionButton = document.querySelector("#collection-action-button");
const collectionDialog = document.querySelector("#collection-dialog");
const collectionDialogTitle = document.querySelector("#collection-dialog-title");
const collectionDialogEyebrow = document.querySelector("#collection-dialog-eyebrow");
const collectionDialogBody = document.querySelector("#collection-dialog-body");
const collectionDialogConfirm = document.querySelector("#collection-dialog-confirm");
const workspace = document.querySelector(".workspace");
const settingsPage = document.querySelector("#settings-page");
const menuPopover = document.querySelector("#menu-popover");
const toastElement = document.querySelector("#toast");

const detailTitle = document.querySelector("#detail-title");
const detailContent = document.querySelector("#detail-content");
const detailSource = document.querySelector("#detail-source");
const detailTime = document.querySelector("#detail-time");
const detailType = document.querySelector("#detail-type");
const copyButton = document.querySelector("#copy-button");
const pinButton = document.querySelector("#pin-button");
const deleteButton = document.querySelector("#delete-button");
const sortButton = document.querySelector("#sort-button");
const sortLabel = document.querySelector("#sort-label");
const listDescription = document.querySelector("#list-description");
const statusMessage = document.querySelector("#status-message");
const startupToggle = document.querySelector('[data-setting="startup"]');
const backgroundMonitoringToggle = document.querySelector('[data-setting="background"]');
const closeBehaviourSelect = document.querySelector("#close-behaviour");

let appPreferences = {
  closeBehavior: "hide",
  backgroundMonitoring: true,
};

let activeFilter = "all";
let sortMode = "newest";
let selectedId = null;
let panelMode = "history";
let selectedCollectionId = null;
let collections = [];
let activeCollectionItems = [];
let collectionDialogMode = null;
let collectionDialogTargetId = null;
let collectionDialogItemId = null;
let initialMembershipIds = new Set();
let pendingMembershipItemId = null;
let toastTimeout;
let activeMenu = null;
const pendingDetailLoads = new Map();
let searchMatchIds = null;
let searchRequestSequence = 0;
let searchDebounceTimer = null;
let windowIsVisible = true;

// Clipboard entries are supplied by the Rust backend.
let historyItems = [];
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

function normalizeClipboardItem(item) {
  const timestamp = Number(item.timestampMs);
  const date = Number.isFinite(timestamp) ? new Date(timestamp) : new Date();
  const now = new Date();

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  const sameDay = (a, b) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();

  let dayLabel;

  if (sameDay(date, now)) {
    dayLabel = "TODAY";
  } else if (sameDay(date, yesterday)) {
    dayLabel = "YESTERDAY";
  } else {
    dayLabel = date
      .toLocaleDateString([], {
        day: "numeric",
        month: "short",
        year: "numeric",
      })
      .toUpperCase();
  }

  // History and collection APIs return metadata summaries. Full content,
  // file paths and image data are fetched only when an entry is selected.
  const hasDetails = Object.prototype.hasOwnProperty.call(item, "content");

  return {
    id: item.id,
    type: item.type,
    app: item.app,
    sourceMark: item.sourceMark,
    timestampMs: Number.isFinite(timestamp) ? timestamp : date.getTime(),
    time: date.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    }),
    date: date.toISOString(),
    dayLabel,
    preview: item.preview,
    content: hasDetails ? item.content : "",
    pinned: item.pinned,
    imageDataUrl: item.imageDataUrl ?? null,
    files: Array.isArray(item.files) ? item.files : [],
    fileCount: Number(item.fileCount ?? item.files?.length ?? 0),
    detailLoaded: hasDetails,
  };
}

async function initializeClipboardBridge() {
  try {
    // Subscribe first so changes are not missed during initial loading.
    await listen("clipboard-item-added", async (event) => {
      const item = normalizeClipboardItem(event.payload);

      const alreadyExists = historyItems.some(
        (existing) => existing.id === item.id,
      );

      if (alreadyExists) {
        return;
      }

      historyItems.unshift(item);

      const hasSearchQuery = Boolean(searchInput.value.trim());

      if (hasSearchQuery) {
        handleSearchInput();
      }

      if (panelMode === "history" && !hasSearchQuery) {
        selectItem(item.id);
      } else if (selectedCollectionId) {
        try {
          await refreshCollectionItems(selectedCollectionId);
          renderCurrentPanel();
          renderDetail();
        } catch (error) {
          console.error("[CLIP] Could not refresh the active collection:", error);
        }
      } else if (panelMode === "collections") {
        await refreshCollections();
        renderCurrentPanel();
      } else {
        renderCurrentPanel();
      }

      statusMessage.textContent = `Captured from ${item.app}`;
    });

    // Rust is authoritative for the memory/entry limits. It reports exact
    // evictions so the WebView does not re-encode every retained payload.
    await listen("clipboard-items-evicted", async (event) => {
      const evictedIds = new Set(Array.isArray(event.payload) ? event.payload : []);
      if (evictedIds.size === 0) return;

      historyItems = historyItems.filter((item) => !evictedIds.has(item.id));
      activeCollectionItems = activeCollectionItems.filter(
        (item) => !evictedIds.has(item.id),
      );

      if (selectedId && evictedIds.has(selectedId)) {
        selectedId = null;
      }

      try {
        await refreshCollections();
        if (selectedCollectionId) {
          await refreshCollectionItems(selectedCollectionId);
        }

        if (!selectedId) {
          const visible = getFilteredItems();
          selectedId = visible[0]?.id ?? null;
        }

        renderCurrentPanel();
        renderDetail();
      } catch (error) {
        console.error("[CLIP] Could not reconcile evicted entries:", error);
      }
    });

    // Release selected clipboard payloads while hidden, then reload only the
    // selected detail when the native window is shown again.
    await listen("main-window-hidden", () => {
      windowIsVisible = false;
      releaseItemDetail(getSelectedItem());
      detailContent.replaceChildren();
    });

    await listen("main-window-shown", () => {
      windowIsVisible = true;
      if (settingsPage.hidden && selectedId) {
        renderDetail();
      }
    });

    // Retrieve entries already captured by Rust.
    const advancedCaptureToggle = document.querySelector("#advanced-capture-enabled");
    advancedCaptureToggle.checked = await invoke("get_advanced_capture_enabled");

    const existingItems = await invoke("get_clipboard_history");

    for (const rawItem of existingItems) {
      const item = normalizeClipboardItem(rawItem);

      const alreadyExists = historyItems.some(
        (existing) => existing.id === item.id,
      );

      if (!alreadyExists) {
        historyItems.push(item);
      }
    }

    if (!selectedId && historyItems.length > 0) {
      selectedId = historyItems[0].id;
    }

    await refreshCollections();
    renderCurrentPanel();
    renderDetail();

    statusMessage.textContent = "Clipboard monitoring active";
    console.log("[CLIP] Connected to Rust clipboard engine.");
  } catch (error) {
    console.error("[CLIP] Backend connection failed:", error);
    statusMessage.textContent = "Clipboard connection failed";
    showToast("Could not connect to the clipboard engine.");
  }
}
async function initializeAppPreferences() {
  // Read persisted window preferences and the Windows startup registration.
  try {
    appPreferences = await invoke("get_app_preferences");
    closeBehaviourSelect.value = appPreferences.closeBehavior;
    backgroundMonitoringToggle.checked = appPreferences.backgroundMonitoring;
  } catch (error) {
    console.error("[CLIP] Could not load application preferences:", error);
    showToast("Could not load saved preferences.");
  }

  try {
    startupToggle.checked = await invoke("get_start_with_windows");
  } catch (error) {
    console.error("[CLIP] Could not read Windows startup state:", error);
    startupToggle.checked = false;
    showToast("Could not read the Windows startup setting.");
  }
}

async function saveWindowPreferences() {
  const previous = { ...appPreferences };
  const requested = {
    closeBehavior: closeBehaviourSelect.value,
    backgroundMonitoring: backgroundMonitoringToggle.checked,
  };

  closeBehaviourSelect.disabled = true;
  backgroundMonitoringToggle.disabled = true;

  try {
    appPreferences = await invoke("set_app_preferences", {
      closeBehavior: requested.closeBehavior,
      backgroundMonitoring: requested.backgroundMonitoring,
    });

    showToast("Preferences saved.");
  } catch (error) {
    console.error("[CLIP] Could not save preferences:", error);
    closeBehaviourSelect.value = previous.closeBehavior;
    backgroundMonitoringToggle.checked = previous.backgroundMonitoring;
    showToast("Could not save preferences.");
  } finally {
    closeBehaviourSelect.disabled = false;
    backgroundMonitoringToggle.disabled = false;
  }
}

async function updateWindowsStartup() {
  const requested = startupToggle.checked;
  startupToggle.disabled = true;

  try {
    await invoke("set_start_with_windows", { enabled: requested });
    showToast(
      requested
        ? "CLIP will start when you sign in to Windows."
        : "CLIP removed from Windows startup.",
    );
  } catch (error) {
    console.error("[CLIP] Could not update Windows startup:", error);

    try {
      startupToggle.checked = await invoke("get_start_with_windows");
    } catch {
      startupToggle.checked = !requested;
    }

    showToast("Could not update the Windows startup setting.");
  } finally {
    startupToggle.disabled = false;
  }
}

async function exitApplication() {
  closeMenu();

  try {
    await invoke("exit_app");
  } catch (error) {
    console.error("[CLIP] Could not exit:", error);
    showToast("Could not exit CLIP.");
  }
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };

    return entities[character];
  });
}

function getSelectedItem() {
  return historyItems.find((item) => item.id === selectedId) ?? null;
}

function getSelectedCollection() {
  return collections.find((collection) => collection.id === selectedCollectionId) ?? null;
}

async function refreshCollections() {
  collections = await invoke("get_collections");
  if (selectedCollectionId && !collections.some((collection) => collection.id === selectedCollectionId)) {
    selectedCollectionId = null;
    selectedId = null;
    activeCollectionItems = [];
  }
  renderCurrentPanel();
}

async function refreshCollectionItems(collectionId = selectedCollectionId) {
  if (!collectionId) {
    activeCollectionItems = [];
    return;
  }

  const rawItems = await invoke("get_collection_items", { collectionId });
  const normalizedItems = rawItems.map(normalizeClipboardItem);
  collections = await invoke("get_collections");

  activeCollectionItems = normalizedItems.map((item) => {
    const existingIndex = historyItems.findIndex((entry) => entry.id === item.id);
    if (existingIndex >= 0) {
      Object.assign(historyItems[existingIndex], item);
      return historyItems[existingIndex];
    }

    historyItems.push(item);
    return item;
  });

  if (selectedId && !activeCollectionItems.some((item) => item.id === selectedId)) {
    selectedId = null;
  }

  // The collection list reuses the same in-memory frontend objects as History.
}

async function setPanelMode(mode) {
  releaseItemDetail(getSelectedItem());
  searchMatchIds = null;
  searchRequestSequence += 1;
  clearTimeout(searchDebounceTimer);
  panelMode = mode;
  selectedCollectionId = null;
  selectedId = null;
  activeCollectionItems = [];
  searchInput.value = "";

  document.querySelectorAll("[data-panel-mode]").forEach((button) => {
    const active = button.dataset.panelMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });

  await refreshCollections();

  if (mode === "history") {
    selectedId = historyItems[0]?.id ?? null;
  }

  renderCurrentPanel();
  renderDetail();
}

async function openCollection(collectionId) {
  const collection = collections.find((entry) => entry.id === collectionId);
  if (!collection) return;

  releaseItemDetail(getSelectedItem());
  searchMatchIds = null;
  searchRequestSequence += 1;
  clearTimeout(searchDebounceTimer);
  panelMode = "collections";
  selectedCollectionId = collectionId;
  selectedId = null;
  activeFilter = "all";
  searchInput.value = "";

  filterRow.querySelectorAll(".filter-button").forEach((button) => {
    button.classList.toggle("active", button.dataset.filter === "all");
  });

  document.querySelectorAll("[data-panel-mode]").forEach((button) => {
    const active = button.dataset.panelMode === "collections";
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });

  try {
    await refreshCollectionItems(collectionId);
    renderCurrentPanel();
    renderDetail();
  } catch (error) {
    console.error("[CLIP] Could not open collection:", error);
    showToast("Could not open this collection.");
  }
}

function renderCollectionList() {
  const query = searchInput.value.trim().toLowerCase();
  const filtered = collections.filter((collection) =>
    collection.name.toLowerCase().includes(query)
  );

  itemCount.textContent = String(filtered.length);
  panelTitle.textContent = "Collections";
  panelEyebrow.textContent = "TEMPORARY GROUPS";
  listDescription.textContent = "YOUR COLLECTIONS";
  clearHistoryButton.hidden = true;
  newCollectionButton.hidden = false;
  filterRow.hidden = true;
  sortButton.hidden = true;
  backToCollectionsButton.hidden = true;
  searchInput.placeholder = "Search collections...";
  statusMessage.textContent = `${filtered.length} collections`;

  if (filtered.length === 0) {
    historyList.innerHTML = `
      <div class="no-results">
        ${collections.length === 0
          ? "No collections yet.<br />Create one to organise copied items."
          : "No matching collections."}
      </div>
    `;
    return;
  }

  historyList.innerHTML = filtered.map((collection) => `
    <article class="collection-card" data-collection-id="${escapeHTML(collection.id)}" tabindex="0" role="button" aria-label="Open collection ${escapeHTML(collection.name)}">
      <div class="collection-card-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4.2l2 2H19A1.5 1.5 0 0 1 20.5 9.5v8A1.5 1.5 0 0 1 19 19H5A1.5 1.5 0 0 1 3.5 17.5z"/></svg>
      </div>
      <div class="collection-card-copy">
        <strong>${escapeHTML(collection.name)}</strong>
        <small>${collection.itemCount} ${collection.itemCount === 1 ? "item" : "items"}</small>
      </div>
      <span class="collection-card-arrow" aria-hidden="true">›</span>
    </article>
  `).join("");
}

function renderCurrentPanel() {
  if (panelMode === "collections" && !selectedCollectionId) {
    renderCollectionList();
  } else {
    renderHistory();
  }
}

function showToast(message) {
  clearTimeout(toastTimeout);

  toastElement.textContent = message;
  toastElement.classList.add("visible");

  toastTimeout = setTimeout(() => {
    toastElement.classList.remove("visible");
  }, 2400);
}

function closeCollectionDialog() {
  collectionDialog.hidden = true;
  collectionDialogMode = null;
  collectionDialogTargetId = null;
  collectionDialogItemId = null;
  initialMembershipIds = new Set();
}

function cancelCollectionDialog() {
  pendingMembershipItemId = null;
  closeCollectionDialog();
}

function openCollectionNameDialog(mode, collectionId = null) {
  const collection = collectionId
    ? collections.find((entry) => entry.id === collectionId)
    : null;

  collectionDialogMode = mode;
  collectionDialogTargetId = collectionId;
  collectionDialogItemId = null;

  const isRename = mode === "rename";
  collectionDialogEyebrow.textContent = "TEMPORARY COLLECTIONS";
  collectionDialogTitle.textContent = isRename ? "Rename collection" : "Create collection";
  collectionDialogConfirm.textContent = isRename ? "Save changes" : "Create";

  collectionDialogBody.innerHTML = `
    <label class="collection-name-field">
      <span>Collection name</span>
      <input id="collection-name-input" type="text" maxlength="48" autocomplete="off" placeholder="e.g. College Research" value="${escapeHTML(collection?.name ?? "")}" />
    </label>
    <p class="collection-dialog-hint">Collection names and memberships exist only while CLIP is running.</p>
  `;

  collectionDialog.hidden = false;
  requestAnimationFrame(() => {
    const input = document.querySelector("#collection-name-input");
    input?.focus();
    input?.select();
  });
}

async function openMembershipDialog(item) {
  if (!item) return;

  try {
    await refreshCollections();
    const assigned = await invoke("get_item_collections", { itemId: item.id });
    initialMembershipIds = new Set(assigned);
    collectionDialogMode = "memberships";
    collectionDialogTargetId = null;
    collectionDialogItemId = item.id;

    collectionDialogEyebrow.textContent = "ORGANISE CLIPBOARD ITEM";
    collectionDialogTitle.textContent = "Add to collections";
    collectionDialogConfirm.textContent = "Apply";

    if (collections.length === 0) {
      collectionDialogBody.innerHTML = `
        <div class="collection-dialog-empty">
          <p>You haven't created any collections yet.</p>
          <button class="action-button primary-action" data-dialog-action="create" type="button">Create a collection</button>
        </div>
      `;
    } else {
      collectionDialogBody.innerHTML = `
        <p class="collection-dialog-hint">Choose every collection this item should belong to. Removing a checkmark only removes the association, not the clipboard entry.</p>
        <div class="collection-membership-list">
          ${collections.map((collection) => `
            <label class="collection-check-row">
              <input type="checkbox" data-collection-membership value="${escapeHTML(collection.id)}" ${initialMembershipIds.has(collection.id) ? "checked" : ""} />
              <span class="collection-check-copy">
                <strong>${escapeHTML(collection.name)}</strong>
                <small>${collection.itemCount} ${collection.itemCount === 1 ? "item" : "items"}</small>
              </span>
            </label>
          `).join("")}
        </div>
        <button class="dialog-text-button" data-dialog-action="create" type="button">＋ Create another collection</button>
      `;
    }

    collectionDialog.hidden = false;
  } catch (error) {
    console.error("[CLIP] Could not open collection membership dialog:", error);
    showToast("Could not load collections.");
  }
}

async function submitCollectionDialog() {
  if (collectionDialogMode === "create" || collectionDialogMode === "rename") {
    const input = document.querySelector("#collection-name-input");
    const name = input?.value.trim() ?? "";

    if (!name) {
      showToast("Enter a collection name.");
      input?.focus();
      return;
    }

    collectionDialogConfirm.disabled = true;

    try {
      if (collectionDialogMode === "create") {
        await invoke("create_collection", { name });
        await refreshCollections();
        closeCollectionDialog();

        if (pendingMembershipItemId) {
          const item = historyItems.find((entry) => entry.id === pendingMembershipItemId);
          pendingMembershipItemId = null;
          if (item) {
            await openMembershipDialog(item);
          }
        } else {
          renderCurrentPanel();
          showToast("Collection created.");
        }
      } else {
        await invoke("rename_collection", {
          id: collectionDialogTargetId,
          name,
        });
        await refreshCollections();
        closeCollectionDialog();
        renderCurrentPanel();
        renderDetail();
        showToast("Collection renamed.");
      }
    } catch (error) {
      console.error("[CLIP] Collection name operation failed:", error);
      showToast(error?.toString?.() || "Could not save collection.");
    } finally {
      collectionDialogConfirm.disabled = false;
    }

    return;
  }

  if (collectionDialogMode === "memberships") {
    const itemId = collectionDialogItemId;
    const selected = new Set(
      [...collectionDialogBody.querySelectorAll("[data-collection-membership]:checked")]
        .map((input) => input.value)
    );

    collectionDialogConfirm.disabled = true;

    try {
      for (const collectionId of selected) {
        if (!initialMembershipIds.has(collectionId)) {
          await invoke("add_item_to_collection", { collectionId, itemId });
        }
      }

      for (const collectionId of initialMembershipIds) {
        if (!selected.has(collectionId)) {
          await invoke("remove_item_from_collection", { collectionId, itemId });
        }
      }

      closeCollectionDialog();
      await refreshCollections();

      if (selectedCollectionId) {
        await refreshCollectionItems(selectedCollectionId);
        if (!activeCollectionItems.some((entry) => entry.id === selectedId)) {
          selectedId = null;
        }
      }

      renderCurrentPanel();
      renderDetail();
      showToast("Collection membership updated.");
    } catch (error) {
      console.error("[CLIP] Could not update collection membership:", error);
      showToast(error?.toString?.() || "Could not update collections.");
    } finally {
      collectionDialogConfirm.disabled = false;
    }
  }
}

async function handleCollectionDetailAction(action) {
  const collection = getSelectedCollection();
  if (!collection) return;

  if (action === "rename") {
    openCollectionNameDialog("rename", collection.id);
    return;
  }

  if (action === "delete") {
    const confirmed = window.confirm(`Delete "${collection.name}"? The clipboard entries themselves will remain in History.`);
    if (!confirmed) return;

    try {
      await invoke("delete_collection", { id: collection.id });
      selectedCollectionId = null;
      selectedId = null;
      activeCollectionItems = [];
      await refreshCollections();
      renderCurrentPanel();
      renderDetail();
      showToast("Collection deleted.");
    } catch (error) {
      console.error("[CLIP] Could not delete collection:", error);
      showToast("Could not delete collection.");
    }
  }
}

function getTypeLabel(type) {
  const labels = {
    text: "Text",
    link: "Link",
    image: "Image",
    file: "File",
  };

  return labels[type] ?? "Other";
}

function getFilteredItems() {
  const query = searchInput.value.trim().toLowerCase();

  const sourceItems =
    panelMode === "collections" && selectedCollectionId
      ? activeCollectionItems
      : historyItems;

  let filtered = sourceItems.filter((item) => {
    const matchesFilter = activeFilter === "all" || item.type === activeFilter;

    const matchesSearch =
      query.length === 0 || Boolean(searchMatchIds?.has(item.id));

    return matchesFilter && matchesSearch;
  });

  filtered.sort((a, b) => {
    // Keep pinned entries at the top.
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }

    if (sortMode === "oldest") {
      return a.timestampMs - b.timestampMs;
    }

    if (sortMode === "application") {
      const appComparison = a.app.localeCompare(b.app);

      if (appComparison !== 0) {
        return appComparison;
      }

      return b.timestampMs - a.timestampMs;
    }

    return b.timestampMs - a.timestampMs;
  });

  return filtered;
}

function renderSearchResults() {
  const visibleItems = getFilteredItems();

  if (selectedId && !visibleItems.some((item) => item.id === selectedId)) {
    releaseItemDetail(getSelectedItem());
    selectedId = visibleItems[0]?.id ?? null;
  } else if (!selectedId && visibleItems.length > 0) {
    selectedId = visibleItems[0].id;
  }

  renderCurrentPanel();
  renderDetail();
}

function renderHistoryItem(item) {
  const selectedClass = item.id === selectedId ? "selected" : "";
  const pinLabel = item.pinned
    ? '<span class="pin-indicator">PINNED</span>'
    : "";

  return `
    <article
      class="history-item ${selectedClass}"
      data-id="${escapeHTML(item.id)}"
      tabindex="0"
      role="button"
      aria-label="${escapeHTML(item.type)} from ${escapeHTML(item.app)}"
      aria-pressed="${item.id === selectedId}"
    >
      <div class="source-mark">${escapeHTML(item.sourceMark)}</div>

      <div class="item-main">
        <div class="item-topline">
          <span class="item-app">${escapeHTML(item.app)}</span>
          <span class="item-time">${escapeHTML(item.time)}</span>
        </div>

        <div class="item-preview">${escapeHTML(item.preview)}</div>

        <div class="item-bottomline">
          <span class="type-tag">${escapeHTML(getTypeLabel(item.type))}</span>
          ${pinLabel}
        </div>
      </div>
    </article>
  `;
}

function renderHistory() {
  const visibleItems = getFilteredItems();
  const inCollection = panelMode === "collections" && Boolean(selectedCollectionId);
  const collection = inCollection ? getSelectedCollection() : null;

  itemCount.textContent = String(visibleItems.length);
  panelTitle.textContent = collection?.name ?? "History";
  panelEyebrow.textContent = collection ? "TEMPORARY COLLECTION" : "YOUR CLIPBOARD";
  filterRow.hidden = false;
  sortButton.hidden = false;
  backToCollectionsButton.hidden = !inCollection;
  clearHistoryButton.hidden = panelMode !== "history";
  newCollectionButton.hidden = panelMode !== "collections";
  searchInput.placeholder = collection ? "Search this collection..." : "Search history...";

  if (inCollection) {
    listDescription.textContent = "COLLECTION ITEMS";
  } else if (sortMode === "application") {
    listDescription.textContent = "GROUPED BY APP";
  } else {
    listDescription.textContent = "RECENT ITEMS";
  }

  if (visibleItems.length === 0) {
    const message =
      inCollection && activeCollectionItems.length === 0
        ? "This collection is empty.<br />Add items from your clipboard history."
        : historyItems.length === 0
          ? "No clipboard entries yet.<br />Copy some text in another application."
          : "No matching entries.<br />Try another search or filter.";

    historyList.innerHTML = `
    <div class="no-results">
      ${message}
    </div>
  `;

    statusMessage.textContent =
      inCollection && activeCollectionItems.length === 0
        ? "Empty collection"
        : historyItems.length === 0
          ? "Waiting for clipboard activity"
          : "No matching entries";

    return;
  }

  const groups = new Map();

  for (const item of visibleItems) {
    const groupName = sortMode === "application" ? item.app : item.dayLabel;

    if (!groups.has(groupName)) {
      groups.set(groupName, []);
    }

    groups.get(groupName).push(item);
  }

  historyList.innerHTML = Array.from(groups.entries())
    .map(([groupName, items]) => {
      const entries = items.map(renderHistoryItem).join("");

      return `
        <section class="history-group">
          <div class="group-label">
            <span>${escapeHTML(groupName)}</span>
            <span>${items.length}</span>
          </div>
          ${entries}
        </section>
      `;
    })
    .join("");

  statusMessage.textContent = `${visibleItems.length} entries`;
}

function releaseItemDetail(item) {
  if (!item || !item.detailLoaded) return;

  // Keep only the selected entry's full payload in the WebView.
  item.content = "";
  item.imageDataUrl = null;
  item.files = [];
  item.detailLoaded = false;
}

async function ensureItemDetail(id) {
  const item = historyItems.find((entry) => entry.id === id);
  if (!item) return null;
  if (item.detailLoaded) return item;

  const pending = pendingDetailLoads.get(id);
  if (pending) return pending;

  const request = (async () => {
    const fullItem = await invoke("get_clipboard_item", { id });
    if (!fullItem) {
      throw new Error("Clipboard item is no longer available.");
    }

    const details = normalizeClipboardItem(fullItem);
    Object.assign(item, details);
    item.detailLoaded = true;

    // If selection moved or the window was hidden while IPC was in flight,
    // release the payload immediately instead of retaining it in the WebView.
    if (selectedId !== id || !windowIsVisible) {
      releaseItemDetail(item);
    }

    return item;
  })();

  pendingDetailLoads.set(id, request);

  try {
    return await request;
  } finally {
    if (pendingDetailLoads.get(id) === request) {
      pendingDetailLoads.delete(id);
    }
  }
}

function renderDetail() {
  const item = getSelectedItem();
  const selectedCollection = getSelectedCollection();

  if (panelMode === "collections" && !selectedCollectionId) {
    detailActions.hidden = true;
    detailTitle.textContent = "Organise your clips";
    detailContent.innerHTML = `
      <div class="empty-state collection-empty-state">
        <div class="empty-symbol">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4.2l2 2H19A1.5 1.5 0 0 1 20.5 9.5v8A1.5 1.5 0 0 1 19 19H5A1.5 1.5 0 0 1 3.5 17.5z"/></svg>
        </div>
        <h3>Temporary collections.</h3>
        <p>Group useful text, links, images and file references without duplicating their clipboard data.</p>
        <button class="action-button primary-action" data-create-collection type="button">Create collection</button>
      </div>
    `;
    return;
  }

  if (panelMode === "collections" && selectedCollection && !item) {
    detailActions.hidden = true;
    detailTitle.textContent = selectedCollection.name;
    detailContent.innerHTML = `
      <div class="collection-overview">
        <div class="collection-overview-icon">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4.2l2 2H19A1.5 1.5 0 0 1 20.5 9.5v8A1.5 1.5 0 0 1 19 19H5A1.5 1.5 0 0 1 3.5 17.5z"/></svg>
        </div>
        <p class="eyebrow">COLLECTION</p>
        <h3>${escapeHTML(selectedCollection.name)}</h3>
        <p class="collection-overview-description">${selectedCollection.itemCount} ${selectedCollection.itemCount === 1 ? "item" : "items"} · Temporary, in-memory group</p>
        <div class="collection-overview-actions">
          <button class="action-button" data-collection-detail-action="rename" type="button">Rename</button>
          <button class="action-button danger-outline" data-collection-detail-action="delete" type="button">Delete collection</button>
        </div>
        <p class="collection-overview-note">Select an item from the left to inspect it. Add more items using the Collections action in the item preview.</p>
      </div>
    `;
    return;
  }

  detailActions.hidden = false;

  if (!item) {
    detailTitle.textContent = "Select an item";
    detailContent.innerHTML = `
      <div class="empty-state">
        <div class="empty-symbol">CLIP</div>
        <h3>Your clipboard, organised.</h3>
        <p>Select an item from your history to inspect its contents.</p>
      </div>
    `;

    detailSource.textContent = "—";
    detailTime.textContent = "—";
    detailType.textContent = "—";
    copyButton.disabled = true;
    pinButton.disabled = true;
    deleteButton.disabled = true;
    collectionActionButton.disabled = true;
    return;
  }

  detailTitle.textContent = `${getTypeLabel(item.type)} from ${item.app}`;
  detailSource.textContent = item.app;
  detailTime.textContent = item.time;
  detailType.textContent = getTypeLabel(item.type);

  if (!item.detailLoaded) {
    copyButton.disabled = true;
    detailContent.innerHTML = `
      <div class="empty-state">
        <h3>Loading clipboard item…</h3>
        <p>Content is fetched only when selected to reduce background memory use.</p>
      </div>
    `;

    ensureItemDetail(item.id)
      .then((loaded) => {
        if (loaded && windowIsVisible && selectedId === item.id) {
          renderDetail();
        }
      })
      .catch((error) => {
        console.error("[CLIP] Could not load clipboard item:", error);
        if (selectedId === item.id) {
          detailContent.innerHTML = `
            <div class="empty-state">
              <h3>Preview unavailable.</h3>
              <p>CLIP could not retrieve this clipboard entry.</p>
            </div>
          `;
          copyButton.disabled = true;
        }
      });

    return;
  }

  collectionActionButton.disabled = false;
  collectionActionButton.hidden = false;
  copyButton.disabled = false;
  pinButton.disabled = false;
  deleteButton.disabled = false;

  detailTitle.textContent = `${getTypeLabel(item.type)} from ${item.app}`;
  detailSource.textContent = item.app;
  detailTime.textContent = item.time;
  detailType.textContent = getTypeLabel(item.type);

  pinButton.innerHTML = item.pinned
    ? `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m16 4 4 4-4 4v4l-4-4-4 8-1-1 8-8-4-4h4z" />
      </svg>
      <span>Unpin</span>
    `
    : `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m16 4 4 4-4 4v4l-4-4-4 8-1-1 8-8-4-4h4z" />
      </svg>
      <span>Pin</span>
    `;

  if (item.type === "text") {
    detailContent.innerHTML = `
      <p class="content-label">TEXT CONTENT</p>
      <pre class="text-preview">${escapeHTML(item.content)}</pre>
    `;
  } else if (item.type === "link") {
    detailContent.innerHTML = `
      <p class="content-label">LINK CONTENT</p>
      <div class="link-preview">
        <div class="preview-symbol">↗</div>
        <div class="preview-information">
          <strong>Web address</strong>
          <p>${escapeHTML(item.content)}</p>
        </div>
      </div>
    `;
  } else if (item.type === "image") {
    const imageUrl = typeof item.imageDataUrl === "string" &&
      item.imageDataUrl.startsWith("data:image/bmp;base64,")
      ? escapeHTML(item.imageDataUrl)
      : null;

    detailContent.innerHTML = imageUrl
      ? `
        <p class="content-label">IMAGE PREVIEW</p>
        <div class="image-preview">
          <img class="clipboard-image" src="${imageUrl}" alt="Copied clipboard image" />
        </div>
        <p class="image-caption">${escapeHTML(item.preview)}</p>
      `
      : `
        <p class="content-label">IMAGE PREVIEW</p>
        <div class="image-preview image-loading">Loading image preview…</div>
      `;

  } else if (item.type === "file") {
    const files = item.files ?? [];
    const fileRows = files.map((filePath) => {
      const fileName = filePath.replace(/\\/g, "/").split("/").pop() || filePath;
      return `
        <div class="file-entry">
          <div class="preview-symbol">▤</div>
          <div class="preview-information">
            <strong>${escapeHTML(fileName)}</strong>
            <p>${escapeHTML(filePath)}</p>
          </div>
        </div>
      `;
    }).join("");

    detailContent.innerHTML = `
      <p class="content-label">FILES AND FOLDERS · ${files.length}</p>
      <div class="file-list">
        ${fileRows || `<p class="image-caption">No file paths available.</p>`}
      </div>
      <p class="image-caption">CLIP stores the references only. It does not read the files.</p>
    `;
  }
}

function selectItem(id) {
  const item = historyItems.find((entry) => entry.id === id);

  if (!item) {
    return;
  }

  const previous = getSelectedItem();
  if (previous && previous.id !== id) {
    releaseItemDetail(previous);
  }

  selectedId = id;
  renderCurrentPanel();
  renderDetail();
}

function setSortMode(mode) {
  sortMode = mode;

  const labels = {
    newest: "Newest",
    oldest: "Oldest",
    application: "By app",
  };

  sortLabel.textContent = labels[mode] ?? "Newest";

  renderCurrentPanel();
}

function cycleSortMode() {
  const modes = ["newest", "oldest", "application"];
  const currentIndex = modes.indexOf(sortMode);
  const nextMode = modes[(currentIndex + 1) % modes.length];

  setSortMode(nextMode);
}

async function copySelectedItem() {
  let item = getSelectedItem();

  if (!item) {
    return;
  }

  try {
    item = await ensureItemDetail(item.id);
    if (!item || selectedId !== item.id) return;
  } catch (error) {
    console.error("[CLIP] Could not load item for copy:", error);
    showToast("Could not load this clipboard entry.");
    return;
  }

  if (item.type === "image" || item.type === "file") {
    showToast("Image and file capture works; restoring those formats is a later step.");
    return;
  }

  try {
    await navigator.clipboard.writeText(item.content);
    showToast("Copied to clipboard.");
  } catch (error) {
    console.error("Clipboard write failed:", error);
    showToast("Clipboard access is unavailable in this preview.");
  }
}

async function togglePin() {
  const item = getSelectedItem();
  if (!item) return;

  try {
    const pinned = await invoke("toggle_clipboard_pin", { id: item.id });

    if (typeof pinned !== "boolean") {
      showToast("Could not find this entry.");
      return;
    }

    item.pinned = pinned;
    renderHistory();
    renderDetail();
    showToast(pinned ? "Item pinned." : "Item unpinned.");
  } catch (error) {
    console.error("Pin operation failed:", error);
    showToast("Could not update pin.");
  }
}

async function deleteSelectedItem() {
  const item = getSelectedItem();
  if (!item) return;

  try {
    const deleted = await invoke("delete_clipboard_item", { id: item.id });

    if (!deleted) {
      showToast("This entry is no longer in history.");
      return;
    }

    historyItems = historyItems.filter((entry) => entry.id !== item.id);
    activeCollectionItems = activeCollectionItems.filter((entry) => entry.id !== item.id);
    selectedId = null;
    await refreshCollections();
    if (selectedCollectionId) {
      await refreshCollectionItems(selectedCollectionId);
    }
    const visibleItems = getFilteredItems();
    selectedId = visibleItems[0]?.id ?? (panelMode === "history" ? historyItems[0]?.id : null) ?? null;

    renderCurrentPanel();
    renderDetail();
    showToast("Entry deleted.");
  } catch (error) {
    console.error("Delete operation failed:", error);
    showToast("Could not delete entry.");
  }
}

async function clearHistory() {
  if (historyItems.length === 0) {
    showToast("History is already empty.");
    return;
  }

  const confirmed = window.confirm("Clear all clipboard history entries?");
  if (!confirmed) return;

  try {
    await invoke("clear_clipboard_history");

    // Re-read Rust state so a clipboard event arriving during the clear
    // operation is not accidentally hidden by a stale frontend array.
    const latestItems = await invoke("get_clipboard_history");
    historyItems = latestItems.map(normalizeClipboardItem);
    searchMatchIds = null;
    searchRequestSequence += 1;
    clearTimeout(searchDebounceTimer);
    selectedId = panelMode === "history" ? (historyItems[0]?.id ?? null) : null;
    activeCollectionItems = [];
    await refreshCollections();

    renderCurrentPanel();
    renderDetail();
    showToast("History cleared.");
  } catch (error) {
    console.error("Clear history failed:", error);
    showToast("Could not clear history.");
  }
}

function openSettings() {
  closeMenu();
  releaseItemDetail(getSelectedItem());
  detailContent.replaceChildren();
  workspace.hidden = true;
  settingsPage.hidden = false;
  document.querySelector('[data-menu="settings"]').classList.add("active");
}

function closeSettings() {
  settingsPage.hidden = true;
  workspace.hidden = false;
  document.querySelector('[data-menu="settings"]').classList.remove("active");
  renderDetail();
}

function closeMenu() {
  menuPopover.hidden = true;
  menuPopover.innerHTML = "";
  activeMenu = null;

  document.querySelectorAll(".menu-button").forEach((button) => {
    button.classList.remove("active");
  });
}

function openMenu(button) {
  const menuName = button.dataset.menu;

  if (activeMenu === menuName && !menuPopover.hidden) {
    closeMenu();
    return;
  }

  closeMenu();

  activeMenu = menuName;
  button.classList.add("active");

  const menuTemplates = {
    file: `
      <button class="menu-option" data-menu-action="clear">
        <span>Clear history</span>
        <kbd>—</kbd>
      </button>
      <div class="menu-separator"></div>
      <button class="menu-option" data-menu-action="exit">
        <span>Exit CLIP</span>
        <kbd>—</kbd>
      </button>
    `,

    view: `
      <button class="menu-option" data-menu-action="newest">
        <span>Newest first</span>
        <kbd>${sortMode === "newest" ? "✓" : ""}</kbd>
      </button>
      <button class="menu-option" data-menu-action="oldest">
        <span>Oldest first</span>
        <kbd>${sortMode === "oldest" ? "✓" : ""}</kbd>
      </button>
      <button class="menu-option" data-menu-action="application">
        <span>Group by application</span>
        <kbd>${sortMode === "application" ? "✓" : ""}</kbd>
      </button>
    `,

  };

  menuPopover.innerHTML = menuTemplates[menuName] ?? "";

  const buttonPosition = button.getBoundingClientRect();

  menuPopover.style.left = `${buttonPosition.left}px`;
  menuPopover.hidden = false;
}

document.querySelectorAll(".menu-button").forEach((button) => {
  button.addEventListener("click", (event) => {
    event.stopPropagation();

    if (button.dataset.menu === "settings") {
      if (settingsPage.hidden) {
        openSettings();
      } else {
        closeSettings();
      }
      return;
    }

    openMenu(button);
  });
});

menuPopover.addEventListener("click", (event) => {
  const option = event.target.closest("[data-menu-action]");

  if (!option) {
    return;
  }

  const action = option.dataset.menuAction;

  closeMenu();

  switch (action) {
    case "clear":
      clearHistory();
      break;
    case "exit":
      exitApplication();
      break;
    case "newest":
      setSortMode("newest");
      break;
    case "oldest":
      setSortMode("oldest");
      break;
    case "application":
      setSortMode("application");
      break;
  }
});

document.addEventListener("click", (event) => {
  if (
    !event.target.closest(".menu-item") &&
    !event.target.closest(".menu-popover")
  ) {
    closeMenu();
  }
});

historyList.addEventListener("click", (event) => {
  const entry = event.target.closest(".history-item");

  if (entry) {
    selectItem(entry.dataset.id);
  }
});

historyList.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    const entry = event.target.closest(".history-item");

    if (entry) {
      event.preventDefault();
      selectItem(entry.dataset.id);
    }
  }
});

function handleSearchInput() {
  const query = searchInput.value.trim();

  clearTimeout(searchDebounceTimer);

  // Collection-name search is small and remains local.
  if (panelMode === "collections" && !selectedCollectionId) {
    searchMatchIds = null;
    searchRequestSequence += 1;
    renderCurrentPanel();
    return;
  }

  const requestSequence = ++searchRequestSequence;

  if (!query) {
    searchMatchIds = null;
    renderSearchResults();
    return;
  }

  searchMatchIds = new Set();
  renderSearchResults();

  // Debounce content searches so every intermediate keystroke does not scan
  // all retained clipboard text on the Rust side.
  searchDebounceTimer = setTimeout(async () => {
    try {
      const ids = await invoke("search_clipboard_items", { query });
      if (requestSequence !== searchRequestSequence) return;

      searchMatchIds = new Set(ids);
      renderSearchResults();
    } catch (error) {
      console.error("[CLIP] Clipboard search failed:", error);
      if (requestSequence === searchRequestSequence) {
        searchMatchIds = new Set();
        renderSearchResults();
        showToast("Could not search clipboard history.");
      }
    }
  }, 140);
}

searchInput.addEventListener("input", handleSearchInput);

filterRow.addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");

  if (!button) {
    return;
  }

  activeFilter = button.dataset.filter;

  filterRow.querySelectorAll(".filter-button").forEach((filterButton) => {
    filterButton.classList.toggle("active", filterButton === button);
  });

  renderCurrentPanel();
});

sortButton.addEventListener("click", cycleSortMode);

document
  .querySelector("#clear-history")
  .addEventListener("click", clearHistory);
deleteButton.addEventListener("click", deleteSelectedItem);
pinButton.addEventListener("click", togglePin);
copyButton.addEventListener("click", copySelectedItem);

document
  .querySelector("#back-to-history")
  .addEventListener("click", closeSettings);

document.querySelectorAll("[data-panel-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    if (button.dataset.panelMode !== panelMode || selectedCollectionId) {
      setPanelMode(button.dataset.panelMode);
    }
  });
});

newCollectionButton.addEventListener("click", () => openCollectionNameDialog("create"));

backToCollectionsButton.addEventListener("click", () => {
  releaseItemDetail(getSelectedItem());
  searchMatchIds = null;
  searchRequestSequence += 1;
  clearTimeout(searchDebounceTimer);
  selectedCollectionId = null;
  selectedId = null;
  activeCollectionItems = [];
  searchInput.value = "";
  renderCurrentPanel();
  renderDetail();
});

collectionActionButton.addEventListener("click", () => {
  openMembershipDialog(getSelectedItem());
});

historyList.addEventListener("click", (event) => {
  const collectionCard = event.target.closest("[data-collection-id]");
  if (collectionCard) {
    openCollection(collectionCard.dataset.collectionId);
    return;
  }
});

historyList.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const collectionCard = event.target.closest("[data-collection-id]");
  if (collectionCard) {
    event.preventDefault();
    openCollection(collectionCard.dataset.collectionId);
  }
});

detailContent.addEventListener("click", (event) => {
  if (event.target.closest("[data-create-collection]")) {
    openCollectionNameDialog("create");
    return;
  }

  const action = event.target.closest("[data-collection-detail-action]");
  if (action) {
    handleCollectionDetailAction(action.dataset.collectionDetailAction);
  }
});

collectionDialogConfirm.addEventListener("click", submitCollectionDialog);
document.querySelector("#collection-dialog-cancel").addEventListener("click", cancelCollectionDialog);
document.querySelector("#collection-dialog-close").addEventListener("click", cancelCollectionDialog);

document.querySelector("#collection-dialog").addEventListener("click", (event) => {
  if (event.target === collectionDialog) cancelCollectionDialog();
});

collectionDialogBody.addEventListener("click", (event) => {
  if (event.target.closest('[data-dialog-action="create"]')) {
    pendingMembershipItemId = collectionDialogItemId;
    openCollectionNameDialog("create");
  }
});

collectionDialogBody.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && event.target.id === "collection-name-input") {
    event.preventDefault();
    submitCollectionDialog();
  }
});

document.addEventListener("keydown", (event) => {
  if (collectionDialog.hidden) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopImmediatePropagation();
    cancelCollectionDialog();
  }
});

const advancedCaptureToggle = document.querySelector("#advanced-capture-enabled");
advancedCaptureToggle.addEventListener("change", async () => {
  const requestedValue = advancedCaptureToggle.checked;
  advancedCaptureToggle.disabled = true;

  try {
    const saved = await invoke("set_advanced_capture_enabled", {
      enabled: requestedValue,
    });

    if (!saved) throw new Error("Could not update advanced capture state.");

    showToast(
      requestedValue
        ? "Advanced capture enabled for this session."
        : "Advanced capture disabled."
    );
  } catch (error) {
    console.error("Advanced capture setting failed:", error);
    advancedCaptureToggle.checked = !requestedValue;
    showToast("Could not update advanced capture.");
  } finally {
    advancedCaptureToggle.disabled = false;
  }
});

closeBehaviourSelect.addEventListener("change", saveWindowPreferences);
backgroundMonitoringToggle.addEventListener("change", saveWindowPreferences);
startupToggle.addEventListener("change", updateWindowsStartup);

// Basic keyboard navigation for the history list.
document.addEventListener("keydown", (event) => {
  const target = event.target;
  const isTyping =
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement;

  if (event.key === "Escape") {
    closeMenu();

    // First Escape leaves the separate Settings page. On the History page,
    // Escape hides the window without stopping the Rust clipboard listener.
    if (!settingsPage.hidden) {
      closeSettings();
      return;
    }

    if (panelMode === "collections" && selectedCollectionId) {
      releaseItemDetail(getSelectedItem());
      searchMatchIds = null;
      searchRequestSequence += 1;
      clearTimeout(searchDebounceTimer);
      selectedCollectionId = null;
      selectedId = null;
      activeCollectionItems = [];
      searchInput.value = "";
      renderCurrentPanel();
      renderDetail();
      return;
    }

    event.preventDefault();
    windowIsVisible = false;
    releaseItemDetail(getSelectedItem());
    detailContent.replaceChildren();
    invoke("hide_main_window").catch((error) => {
      windowIsVisible = true;
      renderDetail();
      console.error("Could not hide CLIP window:", error);
      showToast("Could not hide the CLIP window.");
    });
    return;
  }

  if (isTyping || !settingsPage.hidden) {
    return;
  }

  if (event.key === "/" && target === document.body) {
    event.preventDefault();
    searchInput.focus();
    return;
  }

  const visibleItems = getFilteredItems();
  const currentIndex = visibleItems.findIndex((item) => item.id === selectedId);

  if (event.key === "ArrowDown") {
    event.preventDefault();

    const nextIndex = Math.min(
      currentIndex < 0 ? 0 : currentIndex + 1,
      visibleItems.length - 1,
    );

    if (visibleItems[nextIndex]) {
      selectItem(visibleItems[nextIndex].id);
    }
  }

  if (event.key === "ArrowUp") {
    event.preventDefault();

    const previousIndex = Math.max(currentIndex < 0 ? 0 : currentIndex - 1, 0);

    if (visibleItems[previousIndex]) {
      selectItem(visibleItems[previousIndex].id);
    }
  }

  if (event.key === "Enter" && !isTyping) {
    copySelectedItem();
  }
});

// Initial interface render, then connect to the native clipboard engine.
renderCurrentPanel();
renderDetail();
initializeClipboardBridge();
initializeAppPreferences();
