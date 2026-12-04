/**
 * @name 7TV Emote Search
 * @author NotSoHealthy
 * @version 0.7.1
 * @description Adds a 7TV button next to the GIF button that opens an anchored popout with emote search + pagination.
 * @source https://github.com/NotSoHealthy/7TVEmoteSearch
 * @updateUrl https://raw.githubusercontent.com/NotSoHealthy/7TVEmoteSearch/main/SevenTVEmoteSearch.plugin.js
 */

const PLUGIN_NAME = "7TV Emote Search";
const SEVENTV_GQL_ENDPOINT = "https://7tv.io/v3/gql";
const DEFAULT_PAGE_SIZE = 30;
const FAVORITES_STORAGE_KEY = "seventv_favorites";

module.exports = class SevenTVEmoteSearch {
  start() {
    // If two copies of this plugin are loaded (e.g. two files), keep only one active.
    try {
      const prev = globalThis.__SevenTVEmoteSearchInstance;
      if (prev && prev !== this) prev.stop?.();
      globalThis.__SevenTVEmoteSearchInstance = this;
    } catch {
      // ignore
    }

    this._cleanup = [];
    this._popoutEl = null;
    this._lastAnchor = null;
    this._popoutResizeObserver = null;
    this._debounceTimer = null;
    this._requestSeq = 0;

    this._searchState = {
      query: "",
      page: 1,
      limit: DEFAULT_PAGE_SIZE,
      count: 0,
      maxPage: 1,
      items: [],
      loading: false,
      error: null,
    };

    this._currentTab = "search"; // "search" or "favorites"
    this._favorites = this.loadFavorites();

    this.log("Starting…");

    // Clean up any leftover UI from previous reloads/crashes.
    try {
      document.querySelectorAll(".seventv-popout").forEach((el) => el.remove());
      document
        .querySelectorAll(".seventv-expression-picker-container")
        .forEach((el) => el.remove());
    } catch {
      // ignore
    }

    // DOM fallback (works even when Webpack modules can't be found)
    this.startDomFallback();
  }

  stop() {
    this.log("Stopping…");
    try {
      for (const fn of this._cleanup ?? []) fn();
    } finally {
      this._cleanup = [];
      this.closePopout();
      BdApi.Patcher.unpatchAll(PLUGIN_NAME);

      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }

      try {
        if (globalThis.__SevenTVEmoteSearchInstance === this) {
          delete globalThis.__SevenTVEmoteSearchInstance;
        }
      } catch {
        // ignore
      }

      // Best-effort cleanup of injected containers.
      try {
        document
          .querySelectorAll(".seventv-expression-picker-container")
          .forEach((el) => el.remove());
      } catch {
        // ignore
      }
    }
  }

  log(...args) {
    // keep it simple; shows up in DevTools console
    console.log(`[${PLUGIN_NAME}]`, ...args);
  }

  startDomFallback() {
    this.log("Using DOM injection.");

    const inject = () => {
      const gifRoleBtn = this.findGifRoleButton();
      if (!gifRoleBtn) {
        // Don't spam the console.
        return;
      }

      const gifContainer = gifRoleBtn.closest(
        ".expression-picker-chat-input-button",
      );
      if (!gifContainer) {
        return;
      }

      // Already injected next to this GIF container?
      if (
        gifContainer.nextElementSibling &&
        gifContainer.nextElementSibling.classList?.contains(
          "seventv-expression-picker-container",
        )
      ) {
        return;
      }

      const sevenTvContainer = this.buildSevenTvContainerLike(gifContainer);
      gifContainer.insertAdjacentElement("afterend", sevenTvContainer);

      this.log("Injected 7TV button.");
    };

    // Initial attempt + observe future mounts/rerenders
    inject();

    const mo = new MutationObserver(() => inject());
    mo.observe(document.body, { childList: true, subtree: true });

    this._cleanup.push(() => mo.disconnect());
  }

  findGifRoleButton() {
    // Matches your DOM: <div role="button" aria-label="Open GIF picker" ...>
    const candidates = Array.from(
      document.querySelectorAll(
        '[role="button"][aria-label], [role="button"][title]',
      ),
    );

    // Prefer a VISIBLE GIF button in the composer area.
    const gifCandidates = candidates
      .map((el) => ({
        el,
        label: (
          el.getAttribute("aria-label") ||
          el.getAttribute("title") ||
          ""
        ).toLowerCase(),
      }))
      .filter((x) => x.label.includes("gif"))
      .filter((x) => {
        const rect = x.el.getBoundingClientRect();
        if (
          !(
            x.el instanceof HTMLElement &&
            x.el.offsetParent !== null &&
            x.el.closest?.(".expression-picker-chat-input-button")
          )
        ) {
          return false;
        }

        return (
          rect.width > 0 &&
          rect.height > 0 &&
          x.el instanceof HTMLElement &&
          x.el.offsetParent !== null
        );
      })
      .map((x) => ({
        el: x.el,
        rect: x.el.getBoundingClientRect(),
      }));

    // Bottom-most tends to be the message composer.
    gifCandidates.sort((a, b) => b.rect.bottom - a.rect.bottom);

    return gifCandidates[0]?.el ?? null;
  }

  buildSevenTvContainerLike(gifContainer) {
    const clone = gifContainer.cloneNode(true);
    clone.classList.add("seventv-expression-picker-container");
    clone.removeAttribute?.("aria-describedby");

    // Find the clickable role button inside the clone. On some Discord builds
    // the container itself carries role="button", so handle both shapes.
    const roleBtn = clone.matches('[role="button"]')
      ? clone
      : clone.querySelector('[role="button"]');

    if (roleBtn) {
      roleBtn.setAttribute("aria-label", "Open 7TV emote search");
      roleBtn.setAttribute("aria-haspopup", "dialog");
      roleBtn.setAttribute("aria-expanded", "false");
      roleBtn.removeAttribute("aria-controls");

      // Drop any handlers copied from the original GIF button. A freshly
      // cloned node has none, so only descendant buttons need replacement.
      let clickTarget = roleBtn;
      if (roleBtn !== clone) {
        clickTarget = roleBtn.cloneNode(true);
        roleBtn.replaceWith(clickTarget);
      }

      const toggle = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.togglePopout(clickTarget);
      };

      clickTarget.addEventListener("click", toggle);

      clickTarget.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") toggle(e);
      });
    }

    // Replace the icon with an inline 7TV logo.
    // The previous external favicon (https://7tv.app/favicon.ico) returns 404,
    // and third-party images can also be blocked by Discord's CSP. An inline
    // SVG always renders, and currentColor adapts to the active theme.
    let iconHost =
      clone.querySelector('[class*="lottieIcon"]') ??
      clone.querySelector("svg")?.parentElement ??
      clone;

    // Never append markup inside an <svg> element - it won't be rendered.
    if (iconHost instanceof SVGElement) {
      iconHost = iconHost.parentElement ?? clone;
    }

    iconHost.innerHTML = "";

    const logo = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    logo.setAttribute("viewBox", "0 0 28 20");
    logo.setAttribute("width", "20");
    logo.setAttribute("height", "20");
    logo.setAttribute("fill", "currentColor");
    logo.setAttribute("aria-hidden", "true");
    logo.setAttribute("focusable", "false");
    logo.style.display = "block";
    logo.innerHTML = [
      '<g>',
      '<path d="M20.7465 5.48825L21.9799 3.33745L22.646 2.20024L21.4125 0.0494437V0H14.8259L17.2928 4.3016L17.9836 5.48825H20.7465Z"/>',
      '<path d="M7.15395 19.9258L14.5546 7.02104L15.4673 5.43884L13.0004 1.13724L12.3097 0.0247596H1.8995L0.666057 2.17556L0 3.31276L1.23344 5.46356V5.51301H9.12745L2.96025 16.267L2.09685 17.7998L3.33029 19.9506V20H7.15395"/>',
      '<path d="M17.4655 19.9257H21.2398L26.1736 11.3225L27.037 9.83924L25.8036 7.68844V7.63899H22.0046L19.5377 11.9406L19.365 12.262L16.8981 7.96038L16.7255 7.63899L14.2586 11.9406L13.5679 13.1272L17.2682 19.5796L17.4655 19.9257Z"/>',
      "</g>",
    ].join("");

    iconHost.appendChild(logo);

    return clone;
  }

  togglePopout(anchorEl) {
    if (this._popoutEl && this._lastAnchor === anchorEl) {
      this.closePopout();
      return;
    }
    this.openPopout(anchorEl);
  }

  openPopout(anchorEl) {
    this.closePopout();

    this._lastAnchor = anchorEl;

    const pop = document.createElement("div");
    pop.className = "seventv-popout";
    pop.style.position = "fixed";
    pop.style.zIndex = "9999";

    // Make the popout large enough to avoid scrollbars for a page of results,
    // while still staying within the viewport.
    const maxHeightPx = Math.min(720, Math.floor(window.innerHeight * 0.8));
    pop.style.width = "520px";
    pop.style.maxHeight = `${maxHeightPx}px`;
    pop.style.overflow = "hidden";
    pop.style.background = "var(--background-floating, #18191c)";
    pop.style.border =
      "1px solid var(--background-modifier-accent, rgba(255,255,255,0.06))";
    pop.style.borderRadius = "8px";
    pop.style.boxShadow = "0 8px 24px rgba(0,0,0,0.35)";
    pop.style.padding = "10px";

    // Tabs container
    const tabsContainer = document.createElement("div");
    tabsContainer.style.display = "flex";
    tabsContainer.style.gap = "8px";
    tabsContainer.style.marginBottom = "12px";
    tabsContainer.style.borderBottom =
      "1px solid var(--background-modifier-accent, rgba(255,255,255,0.06))";

    const searchTab = document.createElement("button");
    searchTab.type = "button";
    searchTab.textContent = "Search";
    searchTab.style.padding = "8px 16px";
    searchTab.style.border = "none";
    searchTab.style.background = "transparent";
    searchTab.style.color = "var(--text-normal, #dbdee1)";
    searchTab.style.cursor = "pointer";
    searchTab.style.fontWeight = "600";
    searchTab.style.borderBottom =
      this._currentTab === "search"
        ? "2px solid var(--brand-500, #5865f2)"
        : "2px solid transparent";

    const favoritesTab = document.createElement("button");
    favoritesTab.type = "button";
    favoritesTab.textContent = `Favorites (${Object.keys(this._favorites).length})`;
    favoritesTab.style.padding = "8px 16px";
    favoritesTab.style.border = "none";
    favoritesTab.style.background = "transparent";
    favoritesTab.style.color = "var(--text-normal, #dbdee1)";
    favoritesTab.style.cursor = "pointer";
    favoritesTab.style.fontWeight = "600";
    favoritesTab.style.borderBottom =
      this._currentTab === "favorites"
        ? "2px solid var(--brand-500, #5865f2)"
        : "2px solid transparent";

    tabsContainer.appendChild(searchTab);
    tabsContainer.appendChild(favoritesTab);

    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "Search 7TV emotes";
    input.style.width = "100%";
    input.style.boxSizing = "border-box";
    input.style.padding = "8px";
    input.style.borderRadius = "6px";
    input.style.border =
      "1px solid var(--background-modifier-accent, rgba(255,255,255,0.06))";
    input.style.background = "var(--background-secondary, #2b2d31)";
    input.style.color = "var(--text-normal, #dbdee1)";

    const status = document.createElement("div");
    status.style.marginTop = "8px";
    status.style.fontSize = "12px";
    status.style.color = "var(--text-muted, #a0a3a8)";

    const results = document.createElement("div");
    results.style.marginTop = "10px";
    results.style.display = "grid";
    results.style.gridTemplateColumns = "repeat(5, 1fr)";
    results.style.gap = "8px";
    results.style.overflowY = "auto";
    // Reserve space for title/input/status/footer + padding
    results.style.maxHeight = `${Math.max(200, maxHeightPx - 170)}px`;

    const footer = document.createElement("div");
    footer.style.marginTop = "10px";
    footer.style.display = "flex";
    footer.style.alignItems = "center";
    footer.style.justifyContent = "space-between";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.textContent = "Prev";
    prevBtn.style.padding = "6px 10px";
    prevBtn.style.borderRadius = "6px";
    prevBtn.style.border =
      "1px solid var(--background-modifier-accent, rgba(255,255,255,0.06))";
    prevBtn.style.background = "var(--background-secondary, #2b2d31)";
    prevBtn.style.color = "var(--text-normal, #dbdee1)";
    prevBtn.style.cursor = "pointer";

    const pageLabel = document.createElement("div");
    pageLabel.style.fontSize = "12px";
    pageLabel.style.color = "var(--text-muted, #a0a3a8)";

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.textContent = "Next";
    nextBtn.style.padding = "6px 10px";
    nextBtn.style.borderRadius = "6px";
    nextBtn.style.border =
      "1px solid var(--background-modifier-accent, rgba(255,255,255,0.06))";
    nextBtn.style.background = "var(--background-secondary, #2b2d31)";
    nextBtn.style.color = "var(--text-normal, #dbdee1)";
    nextBtn.style.cursor = "pointer";

    footer.appendChild(prevBtn);
    footer.appendChild(pageLabel);
    footer.appendChild(nextBtn);

    pop.appendChild(tabsContainer);
    pop.appendChild(input);
    pop.appendChild(status);
    pop.appendChild(results);
    pop.appendChild(footer);

    document.body.appendChild(pop);
    this._popoutEl = pop;

    // Keep the popout within the viewport as its content loads/resizes.
    // This fixes the "small at first, then clips under screen" issue.
    try {
      this._popoutResizeObserver = new ResizeObserver(() => {
        // Use rAF to avoid layout thrash during rapid image loads.
        requestAnimationFrame(() => this.positionPopout());
      });
      this._popoutResizeObserver.observe(pop);
    } catch {
      // ignore
    }

    // Wire UI handlers
    const updateTabUI = () => {
      searchTab.style.borderBottom =
        this._currentTab === "search"
          ? "2px solid var(--brand-500, #5865f2)"
          : "2px solid transparent";
      favoritesTab.style.borderBottom =
        this._currentTab === "favorites"
          ? "2px solid var(--brand-500, #5865f2)"
          : "2px solid transparent";
      favoritesTab.textContent = `Favorites (${Object.keys(this._favorites).length})`;

      // Show/hide elements based on tab
      const isSearch = this._currentTab === "search";
      input.style.display = isSearch ? "block" : "none";
      footer.style.display = isSearch ? "flex" : "none";

      this.renderCurrentTab({
        statusEl: status,
        resultsEl: results,
        pageLabelEl: pageLabel,
        prevBtnEl: prevBtn,
        nextBtnEl: nextBtn,
      });
    };

    searchTab.addEventListener("click", () => {
      this._currentTab = "search";
      updateTabUI();
    });

    favoritesTab.addEventListener("click", () => {
      this._currentTab = "favorites";
      updateTabUI();
    });

    const setQuery = (q) => {
      this._searchState.query = q;
      this._searchState.page = 1;
    };

    const debouncedSearch = () => {
      if (this._debounceTimer) clearTimeout(this._debounceTimer);
      this._debounceTimer = setTimeout(() => {
        this.refreshSearchResults({
          statusEl: status,
          resultsEl: results,
          pageLabelEl: pageLabel,
          prevBtnEl: prevBtn,
          nextBtnEl: nextBtn,
        });
      }, 250);
    };

    input.value = this._searchState.query;
    input.addEventListener("input", () => {
      setQuery(input.value);
      debouncedSearch();
    });

    prevBtn.addEventListener("click", () => {
      if (this._searchState.loading) return;
      if (this._searchState.page <= 1) return;
      this._searchState.page -= 1;
      this.refreshSearchResults({
        statusEl: status,
        resultsEl: results,
        pageLabelEl: pageLabel,
        prevBtnEl: prevBtn,
        nextBtnEl: nextBtn,
      });
    });

    nextBtn.addEventListener("click", () => {
      if (this._searchState.loading) return;
      if (this._searchState.page >= (this._searchState.maxPage || 1)) return;
      this._searchState.page += 1;
      this.refreshSearchResults({
        statusEl: status,
        resultsEl: results,
        pageLabelEl: pageLabel,
        prevBtnEl: prevBtn,
        nextBtnEl: nextBtn,
      });
    });

    // Initial load
    updateTabUI();

    // Position near anchor (like picker)
    this.positionPopout();

    // Close on outside click / Escape
    const onDocMouseDown = (e) => {
      if (!this._popoutEl) return;
      if (this._popoutEl.contains(e.target)) return;
      // allow clicking the anchor to toggle
      if (
        this._lastAnchor &&
        (e.target === this._lastAnchor || this._lastAnchor.contains(e.target))
      )
        return;
      this.closePopout();
    };

    const onKeyDown = (e) => {
      if (e.key === "Escape") this.closePopout();
    };

    document.addEventListener("mousedown", onDocMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);

    this._cleanup.push(() =>
      document.removeEventListener("mousedown", onDocMouseDown, true),
    );
    this._cleanup.push(() =>
      document.removeEventListener("keydown", onKeyDown, true),
    );
  }

  async refreshSearchResults(ui) {
    const { statusEl, resultsEl, pageLabelEl, prevBtnEl, nextBtnEl } = ui;
    const seq = ++this._requestSeq;

    this._searchState.loading = true;
    this._searchState.error = null;
    this.renderSearchUI({
      statusEl,
      resultsEl,
      pageLabelEl,
      prevBtnEl,
      nextBtnEl,
    });

    try {
      const data = await this.querySevenTvEmotes({
        query: this._searchState.query ?? "",
        page: this._searchState.page,
        limit: this._searchState.limit,
      });

      // Ignore stale responses
      if (seq !== this._requestSeq) return;

      this._searchState.count = data.count ?? 0;
      this._searchState.maxPage = data.max_page ?? 1;
      this._searchState.items = Array.isArray(data.items) ? data.items : [];
      this._searchState.loading = false;
      this._searchState.error = null;
      this.renderSearchUI({
        statusEl,
        resultsEl,
        pageLabelEl,
        prevBtnEl,
        nextBtnEl,
      });
    } catch (e) {
      if (seq !== this._requestSeq) return;
      this._searchState.loading = false;
      this._searchState.items = [];
      this._searchState.error = e?.message || "Failed to fetch";
      this.renderSearchUI({
        statusEl,
        resultsEl,
        pageLabelEl,
        prevBtnEl,
        nextBtnEl,
      });
    }
  }

  renderCurrentTab(ui) {
    if (this._currentTab === "search") {
      this.refreshSearchResults(ui);
    } else if (this._currentTab === "favorites") {
      this.renderFavorites(ui);
    }
  }

  async renderFavorites(ui) {
    const { statusEl, resultsEl } = ui;
    if (!statusEl || !resultsEl) return;

    const favArray = Object.values(this._favorites);

    if (favArray.length === 0) {
      statusEl.textContent = "No favorites yet";
      resultsEl.innerHTML = "";
      return;
    }

    statusEl.textContent = `${favArray.length} favorite${favArray.length === 1 ? "" : "s"}`;

    // Render favorites grid
    resultsEl.innerHTML = "";
    for (const emoteData of favArray) {
      this.renderEmoteCell(resultsEl, emoteData);
    }
  }

  renderSearchUI(ui) {
    const { statusEl, resultsEl, pageLabelEl, prevBtnEl, nextBtnEl } = ui;
    if (!statusEl || !resultsEl) return;

    // Status line
    if (this._searchState.loading) {
      statusEl.textContent = "Loading…";
    } else if (this._searchState.error) {
      statusEl.textContent = `Error: ${this._searchState.error}`;
    } else {
      const q = (this._searchState.query || "").trim();
      const labelQ = q.length ? `“${q}”` : "(all)";
      statusEl.textContent = `${this._searchState.count} results for ${labelQ}`;
    }

    // Page + buttons
    const max = Math.max(1, this._searchState.maxPage || 1);
    const page = Math.min(Math.max(1, this._searchState.page || 1), max);
    this._searchState.page = page;
    if (pageLabelEl) pageLabelEl.textContent = `Page ${page} / ${max}`;

    const disablePrev = this._searchState.loading || page <= 1;
    const disableNext = this._searchState.loading || page >= max;
    if (prevBtnEl) {
      prevBtnEl.disabled = disablePrev;
      prevBtnEl.style.opacity = disablePrev ? "0.5" : "1";
      prevBtnEl.style.cursor = disablePrev ? "not-allowed" : "pointer";
    }
    if (nextBtnEl) {
      nextBtnEl.disabled = disableNext;
      nextBtnEl.style.opacity = disableNext ? "0.5" : "1";
      nextBtnEl.style.cursor = disableNext ? "not-allowed" : "pointer";
    }

    // Results grid
    resultsEl.innerHTML = "";
    for (const emote of this._searchState.items) {
      this.renderEmoteCell(resultsEl, emote);
    }
  }

  renderEmoteCell(container, emote) {
    const cell = document.createElement("div");
    cell.style.position = "relative";
    cell.style.display = "flex";
    cell.style.flexDirection = "column";
    cell.style.alignItems = "center";
    cell.style.gap = "6px";
    cell.style.padding = "6px";
    cell.style.borderRadius = "8px";
    cell.style.background = "var(--background-secondary, #2b2d31)";
    cell.style.border =
      "1px solid var(--background-modifier-accent, rgba(255,255,255,0.06))";
    cell.style.userSelect = "none";

    const id = emote?.id;

    // Star button for favorites
    if (id) {
      const starBtn = document.createElement("button");
      starBtn.type = "button";
      starBtn.textContent = this.isFavorite(id) ? "★" : "☆";
      starBtn.style.position = "absolute";
      starBtn.style.top = "4px";
      starBtn.style.right = "4px";
      starBtn.style.width = "20px";
      starBtn.style.height = "20px";
      starBtn.style.padding = "0";
      starBtn.style.border = "none";
      starBtn.style.background = "rgba(0, 0, 0, 0.6)";
      starBtn.style.color = this.isFavorite(id) ? "#ffc83d" : "#888";
      starBtn.style.borderRadius = "4px";
      starBtn.style.cursor = "pointer";
      starBtn.style.fontSize = "14px";
      starBtn.style.lineHeight = "1";
      starBtn.style.display = "flex";
      starBtn.style.alignItems = "center";
      starBtn.style.justifyContent = "center";
      starBtn.title = this.isFavorite(id)
        ? "Remove from favorites"
        : "Add to favorites";

      starBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleFavorite(id, emote);
        starBtn.textContent = this.isFavorite(id) ? "★" : "☆";
        starBtn.style.color = this.isFavorite(id) ? "#ffc83d" : "#888";
        starBtn.title = this.isFavorite(id)
          ? "Remove from favorites"
          : "Add to favorites";

        // Update favorites tab count if the popout is open
        const favTab = this._popoutEl?.querySelector("button:nth-child(2)");
        if (favTab) {
          favTab.textContent = `Favorites (${Object.keys(this._favorites).length})`;
        }

        // If we're on the favorites tab and unfavorited, refresh the display
        if (this._currentTab === "favorites" && !this.isFavorite(id)) {
          const ui = {
            statusEl: this._popoutEl?.querySelector(
              "div[style*='fontSize: 12px']",
            ),
            resultsEl: this._popoutEl?.querySelector("div[style*='grid']"),
          };
          this.renderFavorites(ui);
        }
      });

      cell.appendChild(starBtn);
    }

    const img = document.createElement("img");
    img.width = 48;
    img.height = 48;
    img.loading = "lazy";
    img.alt = emote?.name ?? "";
    img.src = id ? `https://cdn.7tv.app/emote/${id}/2x.webp` : "";

    if (id) {
      cell.style.cursor = "pointer";
      cell.title = "Click to attach emote";
      cell.addEventListener("click", async (e) => {
        // Don't trigger if clicking the star button
        if (e.target.tagName === "BUTTON") return;

        e.preventDefault();
        e.stopPropagation();
        await this.attachEmoteToMessage({
          id,
          name: emote?.name ?? "emote",
          animated: !!emote?.animated,
        });
        this.closePopout();
      });
    }

    const name = document.createElement("div");
    name.textContent = emote?.name ?? "";
    name.style.fontSize = "11px";
    name.style.maxWidth = "100%";
    name.style.overflow = "hidden";
    name.style.textOverflow = "ellipsis";
    name.style.whiteSpace = "nowrap";
    name.style.color = "var(--text-normal, #dbdee1)";

    cell.appendChild(img);
    cell.appendChild(name);
    container.appendChild(cell);
  }

  async attachEmoteToMessage({ id, name, animated }) {
    if (!id) return false;

    // Try multiple formats: GIF for animated, WebP/PNG for static
    const candidates = [
      `https://cdn.7tv.app/emote/${id}/4x.gif`,
      `https://cdn.7tv.app/emote/${id}/3x.gif`,
      `https://cdn.7tv.app/emote/${id}/4x.webp`,
      `https://cdn.7tv.app/emote/${id}/3x.webp`,
      `https://cdn.7tv.app/emote/${id}/4x.png`,
      `https://cdn.7tv.app/emote/${id}/4x.avif`,
    ];

    let blob = null;
    let usedUrl = null;
    for (const url of candidates) {
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        blob = await res.blob();
        usedUrl = url;
        break;
      } catch {
        // try next
      }
    }

    if (!blob) {
      this.log("Failed to fetch emote for upload.");
      return false;
    }

    const ext = this.guessFileExtension(blob.type, usedUrl);
    const safeName = String(name || "emote").replace(/[^a-z0-9_\-]+/gi, "_");
    const fileName = `${safeName}.${ext}`;

    // Create a proper File object with all necessary properties
    let file;
    try {
      file = new File([blob], fileName, {
        type: blob.type || "application/octet-stream",
        lastModified: Date.now(),
      });
    } catch {
      // Fallback: create a blob with File-like properties
      file = new Blob([blob], {
        type: blob.type || "application/octet-stream",
      });
      Object.defineProperty(file, "name", {
        value: fileName,
        writable: false,
        enumerable: true,
      });
      Object.defineProperty(file, "lastModified", {
        value: Date.now(),
        writable: false,
        enumerable: true,
      });
    }

    // Try using the file input element
    try {
      const fileInput = document.querySelector('input[type="file"][multiple]');
      if (fileInput) {
        const dt = new DataTransfer();
        dt.items.add(file);
        fileInput.files = dt.files;

        const changeEvent = new Event("change", { bubbles: true });
        fileInput.dispatchEvent(changeEvent);

        return true;
      }
    } catch (e) {
      this.log("File input method failed:", e);
    }

    this.log("All upload methods failed.");
    return false;
  }

  guessFileExtension(mime, url) {
    const m = String(mime || "").toLowerCase();
    if (m.includes("webp")) return "webp";
    if (m.includes("png")) return "png";
    if (m.includes("gif")) return "gif";
    if (m.includes("avif")) return "avif";

    const u = String(url || "").toLowerCase();
    if (u.includes(".webp") || u.endsWith("webp")) return "webp";
    if (u.includes(".png") || u.endsWith("png")) return "png";
    if (u.includes(".gif") || u.endsWith("gif")) return "gif";
    if (u.includes(".avif") || u.endsWith("avif")) return "avif";
    return "bin";
  }

  async sendToChat(text) {
    // Primary: send directly in the currently selected channel.
    const channelId = this.getCurrentChannelId();
    const Webpack = globalThis.BdApi?.Webpack;
    if (!channelId) {
      this.log("No channel id detected; falling back to paste.");
    }
    const MessageActionsModule = Webpack?.getModule?.(
      (m) =>
        typeof m?.sendMessage === "function" &&
        typeof m?.receiveMessage === "function",
      { searchExports: true },
    );

    const MessageActions = MessageActionsModule?.default?.sendMessage
      ? MessageActionsModule.default
      : MessageActionsModule;

    if (channelId && typeof MessageActions?.sendMessage === "function") {
      const msg = {
        content: text,
        tts: false,
        nonce: this.generateNonce(),
      };

      const trySend = async (...args) =>
        await Promise.resolve(MessageActions.sendMessage(...args));

      try {
        // Most common signature
        await trySend(channelId, msg);
        return;
      } catch (e1) {
        try {
          // Some builds accept an extra "options" arg
          await trySend(channelId, msg, {});
          return;
        } catch (e2) {
          try {
            // Last-ditch: sometimes a plain string works
            await trySend(channelId, text);
            return;
          } catch (e3) {
            this.log("Direct send failed; falling back to paste.", e3);
          }
        }
      }
    }

    // Fallback: copy to clipboard + paste into composer (best-effort)
    try {
      await navigator.clipboard?.writeText?.(text);
    } catch {
      // ignore
    }

    const inserted = this.insertTextIntoComposer(text, { replace: true });
    if (inserted) {
      // Best-effort auto-send. If the user's setting requires Ctrl+Enter,
      // this tries Enter first (common) then Ctrl+Enter.
      this.attemptSendFromComposer();
    }
  }

  insertTextIntoComposer(text, { replace = false } = {}) {
    const textbox = document.querySelector('div[role="textbox"]');
    const editor =
      textbox?.querySelector?.(
        '[data-slate-editor="true"][contenteditable="true"]',
      ) ??
      document.querySelector('div[role="textbox"][contenteditable="true"]');

    if (!(editor instanceof HTMLElement)) return false;

    // Best path: update Discord's draft state so the UI doesn't get overwritten
    // (fixes "placeholder behind text" and "typing clears it").
    try {
      const channelId = this.getCurrentChannelId();
      const Webpack = globalThis.BdApi?.Webpack;
      const DraftActions = Webpack?.getModule?.(
        (m) =>
          typeof m?.saveDraft === "function" &&
          typeof m?.clearDraft === "function",
        { searchExports: true },
      );

      if (channelId && DraftActions?.saveDraft) {
        // Some builds take (channelId, text, type), others (channelId, text)
        try {
          DraftActions.saveDraft(channelId, text);
        } catch {
          DraftActions.saveDraft(channelId, text, 0);
        }

        // Keep DOM focus/caret consistent
        editor.focus();
        return true;
      }
    } catch {
      // ignore
    }

    editor.focus();

    const sel = window.getSelection?.();
    if (!sel) return false;

    // Place caret at end (or select all for replace)
    try {
      const range = document.createRange();
      range.selectNodeContents(editor);
      if (replace) {
        // Select all existing content
      } else {
        range.collapse(false);
      }
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {
      // ignore
    }

    // Try letting Slate handle it via beforeinput (preferred in many builds)
    try {
      const ev = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: replace ? "insertFromPaste" : "insertText",
        data: text,
      });
      editor.dispatchEvent(ev);
      if (ev.defaultPrevented) return true;
    } catch {
      // ignore
    }

    // Next: execCommand (works on many Electron builds)
    try {
      if (replace) document.execCommand("selectAll", false, null);
      const ok = document.execCommand("insertText", false, text);
      if (ok) {
        try {
          editor.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              inputType: "insertText",
              data: text,
            }),
          );
        } catch {
          editor.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return true;
      }
    } catch {
      // ignore
    }

    // Fallback: manually mutate the contenteditable DOM
    try {
      if (replace) editor.textContent = "";

      const range = sel.rangeCount ? sel.getRangeAt(0) : null;
      const node = document.createTextNode(text);
      if (range) {
        range.deleteContents();
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      } else {
        editor.appendChild(node);
      }

      // Notify Discord that draft changed
      try {
        editor.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertText",
            data: text,
          }),
        );
      } catch {
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return true;
    } catch {
      return false;
    }
  }

  attemptSendFromComposer() {
    const textbox = document.querySelector('div[role="textbox"]');
    const editor =
      textbox?.querySelector?.(
        '[data-slate-editor="true"][contenteditable="true"]',
      ) ??
      document.querySelector('div[role="textbox"][contenteditable="true"]');
    if (!(editor instanceof HTMLElement)) return false;

    const fire = (type, init) => {
      try {
        editor.dispatchEvent(new KeyboardEvent(type, init));
      } catch {
        // ignore
      }
    };

    // Try regular Enter
    fire("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      code: "Enter",
      which: 13,
      keyCode: 13,
    });
    fire("keypress", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      code: "Enter",
      which: 13,
      keyCode: 13,
    });
    fire("keyup", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      code: "Enter",
      which: 13,
      keyCode: 13,
    });

    // If user has "Ctrl+Enter to send", try that too.
    fire("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
      which: 13,
      keyCode: 13,
    });
    fire("keypress", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
      which: 13,
      keyCode: 13,
    });
    fire("keyup", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
      which: 13,
      keyCode: 13,
    });

    return true;
  }

  generateNonce() {
    // Discord nonces are generally snowflake-like strings; uniqueness matters more than format.
    try {
      const arr = new Uint32Array(2);
      crypto.getRandomValues(arr);
      return `${Date.now()}${arr[0]}${arr[1]}`;
    } catch {
      return `${Date.now()}${Math.floor(Math.random() * 1e9)}`;
    }
  }

  getCurrentChannelId() {
    const Webpack = globalThis.BdApi?.Webpack;
    if (Webpack?.getModule) {
      const candidates = [
        // Typical SelectedChannelStore
        Webpack.getModule(
          (m) =>
            typeof m?.getChannelId === "function" &&
            typeof m?.getVoiceChannelId === "function",
          { searchExports: true },
        ),
        // Variants seen across builds
        Webpack.getModule(
          (m) => typeof m?.getCurrentlySelectedChannelId === "function",
          { searchExports: true },
        ),
        Webpack.getModule(
          (m) => typeof m?.getLastSelectedChannelId === "function",
          { searchExports: true },
        ),
      ].filter(Boolean);

      for (const store of candidates) {
        try {
          const id =
            (typeof store.getChannelId === "function" &&
              store.getChannelId()) ||
            (typeof store.getCurrentlySelectedChannelId === "function" &&
              store.getCurrentlySelectedChannelId()) ||
            (typeof store.getLastSelectedChannelId === "function" &&
              store.getLastSelectedChannelId());
          if (id) return String(id);
        } catch {
          // ignore
        }
      }
    }

    // URL fallback (works even when stores/modules change):
    // /channels/<guildId|@me>/<channelId>[/<threadId>]
    try {
      const parts = String(window.location?.pathname || "")
        .split("/")
        .filter(Boolean);
      const channelsIdx = parts.indexOf("channels");
      if (channelsIdx !== -1) {
        const after = parts.slice(channelsIdx + 1);
        // Pick the last numeric segment (channel or thread)
        for (let i = after.length - 1; i >= 0; i--) {
          if (/^\d{5,}$/.test(after[i])) return after[i];
        }
      }
    } catch {
      // ignore
    }

    return null;
  }

  async querySevenTvEmotes({ query, page, limit }) {
    const gql = `
      query Emotes($query: String!, $page: Int, $limit: Int) {
        emotes(query: $query, page: $page, limit: $limit,
        filter: { category: TOP, exact_match: false }
        sort: { value: "popularity", order: DESCENDING }) {
          count
          max_page
          items {
            id
            name
            animated
          }
        }
      }
    `;

    const body = {
      query: gql,
      variables: {
        query: query ?? "",
        page: page ?? 1,
        limit: limit ?? DEFAULT_PAGE_SIZE,
      },
    };

    const res = await fetch(SEVENTV_GQL_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const json = await res.json();
    if (json?.errors?.length) {
      throw new Error(json.errors[0]?.message || "GraphQL error");
    }

    return json?.data?.emotes;
  }

  closePopout() {
    try {
      if (this._popoutResizeObserver) {
        this._popoutResizeObserver.disconnect();
        this._popoutResizeObserver = null;
      }
    } catch {
      // ignore
    }

    if (this._popoutEl) {
      this._popoutEl.remove();
      this._popoutEl = null;
    }
    this._lastAnchor = null;
  }

  positionPopout() {
    const pop = this._popoutEl;
    const anchorEl = this._lastAnchor;
    if (!pop || !anchorEl) return;

    const r = anchorEl.getBoundingClientRect();
    const margin = 8;

    // Measure current size (after content/images load)
    const popRect = pop.getBoundingClientRect();
    const popW = popRect.width || pop.offsetWidth;
    const popH = popRect.height || pop.offsetHeight;

    // Prefer above; if not enough room, prefer below.
    const spaceAbove = r.top - margin;
    const spaceBelow = window.innerHeight - r.bottom - margin;

    const placeBelow = spaceBelow > spaceAbove;
    let top = placeBelow ? r.bottom + margin : r.top - popH - margin;
    let left = r.right - popW;

    // Clamp to viewport
    left = Math.max(margin, Math.min(left, window.innerWidth - popW - margin));
    top = Math.max(margin, Math.min(top, window.innerHeight - popH - margin));

    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  loadFavorites() {
    try {
      const data = localStorage.getItem(FAVORITES_STORAGE_KEY);
      this.log("Loading favorites from storage:", data);
      if (!data) return {};
      const obj = JSON.parse(data);
      this.log(`Loaded ${Object.keys(obj).length} favorites`);
      return obj || {};
    } catch (e) {
      this.log("Failed to load favorites:", e);
      return {};
    }
  }

  saveFavorites() {
    try {
      const json = JSON.stringify(this._favorites);
      localStorage.setItem(FAVORITES_STORAGE_KEY, json);
      this.log(
        `Saved ${Object.keys(this._favorites).length} favorites to storage`,
      );
    } catch (e) {
      this.log("Failed to save favorites:", e);
    }
  }

  toggleFavorite(emoteId, emoteData = null) {
    if (this._favorites[emoteId]) {
      delete this._favorites[emoteId];
    } else {
      this._favorites[emoteId] = emoteData || {
        id: emoteId,
        name: emoteId,
        animated: false,
      };
    }
    this.saveFavorites();
  }

  isFavorite(emoteId) {
    return !!this._favorites[emoteId];
  }

  async querySevenTvEmote(emoteId) {
    const gql = `
      query Emote($id: String!) {
        emote(id: $id) {
          id
          name
          flags
          lifecycle
          tags
          animated
          owner_id
          trending
          personal_use
          created_at
        }
      }
    `;

    const body = {
      query: gql,
      variables: { id: emoteId },
    };

    const res = await fetch(SEVENTV_GQL_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const json = await res.json();
    if (json?.errors?.length) {
      throw new Error(json.errors[0]?.message || "GraphQL error");
    }

    return json?.data?.emote;
  }
};
