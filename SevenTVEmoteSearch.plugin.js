/**
 * @name 7TV Emote Search
 * @author NotSoHealthy
 * @version 0.9.11
 * @description Adds a 7TV button next to the GIF button that opens an anchored popout with emote search + infinite scrolling.
 * @source https://github.com/NotSoHealthy/7TVEmoteSearch
 * @updateUrl https://raw.githubusercontent.com/NotSoHealthy/7TVEmoteSearch/main/SevenTVEmoteSearch.plugin.js
 */

const PLUGIN_NAME = "7TV Emote Search";
const SEVENTV_GQL_ENDPOINT = "https://7tv.io/v3/gql";
// 7TV caps a single response at 100 items; use the max so fewer requests are
// needed while scrolling.
const DEFAULT_PAGE_SIZE = 100;
// Start fetching the next page this many pixels before the user reaches the
// bottom, so a page is normally ready before it is needed.
const SEARCH_PREFETCH_DISTANCE = 800;
const FAVORITES_STORAGE_KEY = "seventv_favorites";
const POPOUT_WIDTH_STORAGE_KEY = "seventv_popout_width";
const POPOUT_MIN_WIDTH = 498; // native expression picker minimum
const POPOUT_MAX_HEIGHT = 600; // native expression picker default height
const GRID_DESIRED_ITEM_WIDTH = 90;
const GRID_MAX_COLUMNS = 10;

// BetterDiscord's built-in addon updater only checks plugins that are listed
// in its official addon store; it ignores `@updateUrl`. So the plugin checks
// its own update URL and offers to install new versions itself.
//
// Every mirror can lag behind `main` at different times: raw.githubusercontent.com
// caches aggressively, the GitHub contents API can serve a stale blob for a
// while after a push, and jsDelivr sometimes keeps an old branch build. So all
// sources are queried and the copy reporting the highest version wins instead
// of trusting whichever mirror happens to answer first.
const PLUGIN_UPDATE_SOURCES = [
  {
    url: "https://api.github.com/repos/NotSoHealthy/7TVEmoteSearch/contents/SevenTVEmoteSearch.plugin.js?ref=main",
    headers: { Accept: "application/vnd.github.raw" },
  },
  {
    url: "https://cdn.jsdelivr.net/gh/NotSoHealthy/7TVEmoteSearch@main/SevenTVEmoteSearch.plugin.js",
    headers: {},
  },
  {
    url: "https://raw.githubusercontent.com/NotSoHealthy/7TVEmoteSearch/main/SevenTVEmoteSearch.plugin.js",
    headers: {},
  },
];
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const UPDATE_INITIAL_DELAY_MS = 3000;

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
    this._popoutUI = null;
    this._lastAnchor = null;
    this._popoutResizeObserver = null;
    this._debounceTimer = null;
    this._requestSeq = 0;

    this._searchState = {
      query: "",
      page: 0,
      limit: DEFAULT_PAGE_SIZE,
      count: 0,
      maxPage: 1,
      items: [],
      loading: false,
      loadingMore: false,
      error: null,
      loadMoreError: null,
    };
    this._renderedCount = 0;
    this._searchObserver = null;
    this._searchSentinel = null;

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

    this.injectStyles();
    this.startThemeObserver();

    // DOM fallback (works even when Webpack modules can't be found)
    this.startDomFallback();

    this.startUpdateChecker();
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

  startUpdateChecker() {
    const check = () => this.checkForUpdates();

    const initial = setTimeout(check, UPDATE_INITIAL_DELAY_MS);
    const interval = setInterval(check, UPDATE_CHECK_INTERVAL_MS);

    this._cleanup.push(() => {
      clearTimeout(initial);
      clearInterval(interval);
    });
  }

  getSelfAddon() {
    try {
      return (
        BdApi.Plugins.get(PLUGIN_NAME) ||
        BdApi.Plugins.getAll().find((addon) => addon.name === PLUGIN_NAME)
      );
    } catch {
      return null;
    }
  }

  // BetterDiscord stores plugin data in `plugins/<plugin file name>.config.json`
  // on disk, which (unlike localStorage) is guaranteed to survive restarts.
  getPluginDataName() {
    const filename = this.getSelfAddon()?.filename;
    if (filename) {
      const base = String(filename).replace(/\.plugin\.js$/i, "");
      if (base) return base;
    }
    return "SevenTVEmoteSearch";
  }

  parseVersionFromSource(source) {
    const match = String(source).match(
      /@version\s+([0-9]+(?:\.[0-9]+)*(?:[-+][0-9A-Za-z.-]+)?)/,
    );
    return match?.[1] ?? null;
  }

  compareVersions(a, b) {
    const toParts = (value) =>
      String(value)
        .trim()
        .replace(/^v/i, "")
        .split(/[.+-]/)
        .map((part) => {
          const num = Number.parseInt(part, 10);
          return Number.isNaN(num) ? 0 : num;
        });

    const left = toParts(a);
    const right = toParts(b);
    const length = Math.max(left.length, right.length);

    for (let i = 0; i < length; i += 1) {
      const l = left[i] ?? 0;
      const r = right[i] ?? 0;
      if (l !== r) return l > r ? 1 : -1;
    }

    return 0;
  }

  async fetchUpdateSource() {
    const candidates = [];
    let lastError = null;

    await Promise.all(
      PLUGIN_UPDATE_SOURCES.map(async (source) => {
        try {
          const res = await fetch(source.url, {
            cache: "no-store",
            headers: source.headers,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const text = await res.text();
          const version = this.parseVersionFromSource(text);
          if (!version) throw new Error("Response did not contain a version");
          candidates.push({ text, version });
        } catch (e) {
          lastError = e;
        }
      }),
    );

    if (!candidates.length) {
      throw lastError ?? new Error("No update sources available");
    }

    // Use the newest copy; mirrors can each lag behind the latest push.
    candidates.sort((a, b) => this.compareVersions(b.version, a.version));
    return candidates[0].text;
  }

  async checkForUpdates() {
    const addon = this.getSelfAddon();
    if (!addon?.version) return;

    try {
      const source = await this.fetchUpdateSource();
      const remoteVersion = this.parseVersionFromSource(source);
      if (!remoteVersion) throw new Error("Could not parse remote version");

      if (this.compareVersions(remoteVersion, addon.version) <= 0) return;

      this._updatePromptedVersions ??= new Set();
      if (this._updatePromptedVersions.has(remoteVersion)) return;
      this._updatePromptedVersions.add(remoteVersion);

      this.promptUpdate(remoteVersion, addon.version);
    } catch (e) {
      this.log("Update check failed:", e);
    }
  }

  promptUpdate(remoteVersion, localVersion) {
    try {
      BdApi.UI.showConfirmationModal(
        "7TV Emote Search Update",
        `Version ${remoteVersion} is available (you have ${localVersion}). Update now?`,
        {
          confirmText: "Update Now",
          cancelText: "Later",
          onConfirm: () => this.applyUpdate(remoteVersion),
        },
      );
    } catch (e) {
      this.log("Failed to show update prompt:", e);
    }
  }

  async applyUpdate(expectedVersion) {
    try {
      const source = await this.fetchUpdateSource();
      const remoteVersion = this.parseVersionFromSource(source);

      if (!remoteVersion) throw new Error("Downloaded file has no version");
      if (this.compareVersions(remoteVersion, expectedVersion) < 0) {
        throw new Error("Downloaded update is older than expected");
      }
      if (
        !/@name\s+7TV Emote Search/.test(source) ||
        !/module\.exports\s*=/.test(source)
      ) {
        throw new Error("Downloaded file does not look like this plugin");
      }

      const addon = this.getSelfAddon();
      const filename = addon?.filename || "SevenTVEmoteSearch.plugin.js";
      const folder = BdApi.Plugins.folder;

      if (!folder) throw new Error("Could not locate plugins folder");

      // Loaded lazily so the plugin still starts if Node access is disabled.
      const path = require("path");
      const fs = require("fs");
      const target = path.join(folder, filename);

      // Keep a backup of the previous file in case the new one has issues.
      if (fs.existsSync(target)) {
        fs.writeFileSync(`${target}.bak`, fs.readFileSync(target));
      }
      fs.writeFileSync(target, source, "utf8");

      BdApi.UI.showToast(`Updated to v${remoteVersion}. Reloading…`, {
        type: "success",
      });

      setTimeout(() => {
        try {
          BdApi.Plugins.reload(PLUGIN_NAME);
        } catch (e) {
          this.log("Reload after update failed:", e);
        }
      }, 750);
    } catch (e) {
      this.log("Update failed:", e);
      try {
        BdApi.UI.showToast("Update failed. Check the console for details.", {
          type: "error",
        });
      } catch {
        // ignore
      }
    }
  }

  injectStyles() {
    const styleId = "seventv-emote-search-styles";
    document.getElementById(styleId)?.remove();

    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
      /* Theme tokens mirroring the native GIF picker (Discord's current
         design tokens) with older token names as fallbacks for older builds. */
      .seventv-popout {
        --stv-bg: var(--background-surface-high, var(--background-floating, var(--background-primary, #2b2d31)));
        --stv-surface: var(--background-surface-higher, var(--background-secondary, var(--background-primary, #232428)));
        --stv-control: var(--input-background-default, var(--background-secondary, var(--background-tertiary, #1e1f22)));
        --stv-control-hover: var(--control-secondary-background-hover, var(--interactive-background-hover, var(--background-modifier-hover, rgba(255, 255, 255, 0.08))));
        --stv-control-active: var(--control-secondary-background-active, var(--interactive-background-active, var(--background-modifier-active, rgba(255, 255, 255, 0.16))));
        --stv-border: var(--border-subtle, var(--background-modifier-accent, rgba(255, 255, 255, 0.08)));
        --stv-border-strong: var(--border-normal, var(--background-modifier-accent, rgba(255, 255, 255, 0.16)));
        --stv-text: var(--text-default, var(--text-normal, #dbdee1));
        --stv-text-muted: var(--text-muted, #a0a3a8);
        --stv-interactive: var(--interactive-text-default, var(--interactive-normal, #b5bac1));
        --stv-interactive-hover: var(--interactive-text-hover, var(--interactive-hover, #dbdee1));
        --stv-brand: var(--text-brand, var(--brand-500, #5865f2));
        --stv-radius: var(--radius-lg, 16px);
        --stv-radius-cell: var(--radius-sm, 8px);
        --stv-radius-sm: var(--radius-xs, 4px);
        --stv-scrollbar: var(--scrollbar-thin-thumb, rgba(255, 255, 255, 0.2));
        --stv-scrollbar-track: var(--scrollbar-thin-track, transparent);
        --stv-shadow-border: 0 0 0 1px var(--stv-border);
        --stv-shadow: var(--shadow-high, var(--elevation-high, 0 8px 24px rgba(0, 0, 0, 0.24)));

        position: fixed;
        z-index: 9999;
        display: flex;
        flex-direction: column;
        box-sizing: border-box;
        width: 498px;
        min-width: 498px;
        max-width: calc(100vw - 16px);
        /* Native picker defaults to 600px tall, capped above the composer. */
        height: 600px;
        max-height: calc(100vh - 16px);
        overflow: hidden;
        padding: 10px;
        background: var(--stv-bg);
        border-radius: var(--stv-radius);
        box-shadow: var(--stv-shadow-border), var(--stv-shadow);
        color: var(--stv-text);
      }

      /* The GIF picker can be widened by dragging its inner edge. */
      .seventv-resize-handle {
        position: absolute;
        top: 0;
        left: 0;
        width: 10px;
        height: 100%;
        cursor: ew-resize;
        touch-action: none;
        z-index: 2;
      }

      .seventv-resize-handle::after {
        content: "";
        position: absolute;
        top: 50%;
        left: 3px;
        width: 4px;
        height: 32px;
        margin-top: -16px;
        border-radius: 2px;
        background: var(--stv-border-strong);
        opacity: 0;
        transition: opacity 0.15s;
      }

      .seventv-popout:hover .seventv-resize-handle::after,
      .seventv-resize-handle:hover::after {
        opacity: 0.8;
      }

      .seventv-tabs {
        display: flex;
        gap: 8px;
        margin-bottom: 12px;
        border-bottom: 1px solid var(--stv-border);
      }

      .seventv-tab {
        margin-bottom: -1px;
        padding: 8px 16px;
        border: none;
        border-bottom: 2px solid transparent;
        border-radius: var(--stv-radius-sm) var(--stv-radius-sm) 0 0;
        background: transparent;
        color: var(--stv-interactive);
        cursor: pointer;
        font-weight: 600;
        transition: color 0.15s, background-color 0.15s, border-color 0.15s;
      }

      .seventv-tab:hover {
        background: var(--stv-control-hover);
        color: var(--stv-interactive-hover);
      }

      .seventv-tab.seventv-tab-active {
        border-bottom-color: var(--stv-brand);
        color: var(--stv-text);
      }

      .seventv-input {
        box-sizing: border-box;
        width: 100%;
        padding: 8px;
        border: 1px solid var(--input-border-default, var(--stv-border));
        border-radius: var(--stv-radius-sm);
        outline: none;
        background: var(--stv-control);
        color: var(--input-text-default, var(--stv-text));
      }

      .seventv-input::placeholder {
        color: var(--input-placeholder-text-default, var(--stv-text-muted));
      }

      .seventv-input:focus {
        border-color: var(--input-border-active, var(--stv-border-strong));
      }

      .seventv-status {
        margin-top: 8px;
        font-size: 12px;
        color: var(--stv-text-muted);
      }

      .seventv-results {
        display: grid;
        /* Overridden with a computed column count as the popout is resized.
           minmax(0, 1fr) is important: a plain 1fr track has an automatic
           min-content floor, so a single long emote name could widen its
           column and push the whole grid into horizontal overflow. */
        grid-template-columns: repeat(5, minmax(0, 1fr));
        grid-auto-rows: max-content;
        align-content: start;
        gap: 8px;
        flex: 1 1 auto;
        min-height: 0;
        margin-top: 10px;
        overflow-x: hidden;
        overflow-y: auto;
        scrollbar-color: var(--stv-scrollbar) var(--stv-scrollbar-track);
        scrollbar-width: thin;
      }

      .seventv-empty {
        grid-column: 1 / -1;
        display: flex;
        align-items: center;
        justify-content: center;
        min-height: 100%;
        padding: 24px 12px;
        box-sizing: border-box;
        color: var(--stv-text-muted);
        font-size: 14px;
        text-align: center;
      }

      .seventv-results::-webkit-scrollbar {
        width: 8px;
      }

      .seventv-results::-webkit-scrollbar-thumb {
        border-radius: 4px;
        background: var(--stv-scrollbar);
      }

      .seventv-results::-webkit-scrollbar-track {
        background: var(--stv-scrollbar-track);
      }

      .seventv-load-more {
        grid-column: 1 / -1;
        display: flex;
        align-items: center;
        justify-content: center;
        min-height: 24px;
        color: var(--stv-text-muted);
        font-size: 12px;
        text-align: center;
      }

      .seventv-load-more[data-retry="true"] {
        cursor: pointer;
        color: var(--stv-brand);
      }

      .seventv-load-more[data-retry="true"]:hover {
        text-decoration: underline;
      }

      .seventv-emote-cell {
        position: relative;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        min-width: 0;
        padding: 6px;
        border: 1px solid var(--stv-border);
        border-radius: var(--stv-radius-cell);
        background: var(--stv-surface);
        user-select: none;
        overflow: hidden;
        transition: background-color 0.15s, border-color 0.15s;
      }

      .seventv-emote-cell[data-clickable="true"] {
        cursor: pointer;
      }

      .seventv-emote-cell[data-clickable="true"]:hover {
        border-color: var(--stv-border-strong);
        background: var(--stv-control-hover);
      }

      .seventv-star {
        position: absolute;
        top: 4px;
        right: 4px;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        padding: 0;
        border: none;
        border-radius: var(--stv-radius-sm);
        background: var(--background-scrim, rgba(0, 0, 0, 0.6));
        color: var(--interactive-icon-default, #888);
        cursor: pointer;
        font-size: 14px;
        line-height: 1;
      }

      .seventv-star:hover {
        color: var(--interactive-icon-hover, var(--interactive-hover, #dbdee1));
      }

      .seventv-star.seventv-star-active {
        color: var(--text-feedback-warning, var(--status-warning-text, #f0b232));
      }

      .seventv-emote-img {
        display: block;
        width: 100%;
        max-width: 100%;
        height: auto;
        aspect-ratio: 1 / 1;
        object-fit: contain;
      }

      .seventv-emote-name {
        width: 100%;
        min-width: 0;
        max-width: 100%;
        overflow: hidden;
        color: var(--stv-text);
        font-size: 11px;
        text-align: center;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    `;

    document.head.appendChild(style);
    this._cleanup.push(() => style.remove());
  }

  getThemeInfo() {
    const themeClassPattern = /^theme-(dark|light|darker|midnight|brand)$/;
    const readClasses = (host) =>
      Array.from(host?.classList ?? []).filter((c) =>
        themeClassPattern.test(c),
      );

    // If the theme class is on <html> or <body>, the popout inherits the
    // theme's variables naturally. Adding the class again would override any
    // custom-theme values that are set higher in the cascade.
    for (const host of [document.documentElement, document.body]) {
      const classes = readClasses(host);
      if (classes.length) return { classes, local: false };
    }

    // Older/alternate builds scope the theme class inside the app mount.
    const mount = document.getElementById("app-mount");
    const mountClasses = readClasses(mount);
    if (mountClasses.length) return { classes: mountClasses, local: true };

    const host = document.querySelector(
      ".theme-dark, .theme-light, .theme-darker, .theme-midnight, .theme-brand",
    );
    return { classes: readClasses(host), local: true };
  }

  startThemeObserver() {
    const sync = () => {
      const pop = this._popoutEl;
      if (!pop) return;

      for (const c of Array.from(pop.classList)) {
        if (c.startsWith("theme-")) pop.classList.remove(c);
      }

      const theme = this.getThemeInfo();
      if (theme.local) {
        for (const c of theme.classes) pop.classList.add(c);
      }
    };

    const mo = new MutationObserver(sync);
    const options = { attributes: true, attributeFilter: ["class"] };

    mo.observe(document.documentElement, options);
    mo.observe(document.body, options);

    const mount = document.getElementById("app-mount");
    if (mount) mo.observe(mount, options);

    this._cleanup.push(() => mo.disconnect());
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
    // Give theme tokens a local scope even on builds where the theme class
    // lives on #app-mount instead of <body>. When the theme is already set on
    // <html>/<body>, the popout inherits it and we deliberately add nothing.
    const theme = this.getThemeInfo();
    if (theme.local) {
      for (const themeClass of theme.classes) pop.classList.add(themeClass);
    }

    // Native picker width is remembered between opens; mirror that behavior.
    let savedWidth = this.readStoredPopoutWidth();
    // Fall back to the in-memory width (e.g. if storage is unavailable).
    if (!Number.isFinite(savedWidth)) savedWidth = this._popoutWidth;

    if (Number.isFinite(savedWidth)) {
      const clamped = Math.min(
        Math.max(savedWidth, POPOUT_MIN_WIDTH),
        window.innerWidth - 16,
      );
      pop.style.width = `${clamped}px`;
    }

    const resizeHandle = document.createElement("div");
    resizeHandle.className = "seventv-resize-handle";
    resizeHandle.title = "Drag to resize";
    resizeHandle.addEventListener("pointerdown", (e) =>
      this.startPopoutResize(e),
    );
    pop.appendChild(resizeHandle);

    const tabsContainer = document.createElement("div");
    tabsContainer.className = "seventv-tabs";

    const searchTab = document.createElement("button");
    searchTab.type = "button";
    searchTab.className = "seventv-tab";
    searchTab.textContent = "Search";

    const favoritesTab = document.createElement("button");
    favoritesTab.type = "button";
    favoritesTab.className = "seventv-tab";
    favoritesTab.textContent = `Favorites (${Object.keys(this._favorites).length})`;

    tabsContainer.appendChild(searchTab);
    tabsContainer.appendChild(favoritesTab);

    const input = document.createElement("input");
    input.type = "text";
    input.className = "seventv-input";
    input.placeholder = "Search 7TV emotes";

    const searchStatus = document.createElement("div");
    searchStatus.className = "seventv-status";

    const favoritesStatus = document.createElement("div");
    favoritesStatus.className = "seventv-status";
    favoritesStatus.style.display = "none";

    const searchResults = document.createElement("div");
    searchResults.className = "seventv-results";

    // Each tab gets its own scroll container. Keeping both alive means switching
    // tabs does not rebuild the list, so the scroll position is preserved.
    const favoritesResults = document.createElement("div");
    favoritesResults.className = "seventv-results";
    favoritesResults.style.display = "none";

    pop.appendChild(tabsContainer);
    pop.appendChild(input);
    pop.appendChild(searchStatus);
    pop.appendChild(favoritesStatus);
    pop.appendChild(searchResults);
    pop.appendChild(favoritesResults);

    document.body.appendChild(pop);
    this._popoutEl = pop;
    this._popoutUI = {
      statusEl: searchStatus,
      resultsEl: searchResults,
      favoritesStatusEl: favoritesStatus,
      favoritesEl: favoritesResults,
    };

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

    // Keep the composer-relative placement correct when the window resizes.
    this._popoutWindowResizeHandler = () => {
      requestAnimationFrame(() => this.positionPopout());
    };
    window.addEventListener("resize", this._popoutWindowResizeHandler);

    // Infinite scroll: a sentinel at the end of the grid loads the next page
    // before it becomes visible. This is the conventional replacement for the
    // old Prev/Next pager and keeps a buffer of off-screen emotes ready.
    this._searchSentinel = document.createElement("div");
    this._searchSentinel.className = "seventv-load-more";
    this._searchSentinel.setAttribute("aria-live", "polite");
    this._searchSentinel.addEventListener("click", () => {
      if (this._searchSentinel?.dataset.retry !== "true") return;
      this.loadMoreSearchResults(this._popoutUI ?? {});
    });
    searchResults.appendChild(this._searchSentinel);

    try {
      this._searchObserver = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          if (this._currentTab !== "search" || !this._popoutEl) return;
          this.loadMoreSearchResults(this._popoutUI ?? {});
        },
        {
          root: searchResults,
          rootMargin: `0px 0px ${SEARCH_PREFETCH_DISTANCE}px 0px`,
          threshold: 0,
        },
      );
      this._searchObserver.observe(this._searchSentinel);
    } catch {
      this._searchObserver = null;
    }

    // Wire UI handlers
    const updateTabUI = () => {
      searchTab.classList.toggle(
        "seventv-tab-active",
        this._currentTab === "search",
      );
      favoritesTab.classList.toggle(
        "seventv-tab-active",
        this._currentTab === "favorites",
      );
      favoritesTab.textContent = `Favorites (${Object.keys(this._favorites).length})`;

      const isSearch = this._currentTab === "search";
      input.style.display = isSearch ? "block" : "none";
      searchStatus.style.display = isSearch ? "" : "none";
      favoritesStatus.style.display = isSearch ? "none" : "";
      searchResults.style.display = isSearch ? "" : "none";
      favoritesResults.style.display = isSearch ? "none" : "";

      if (isSearch) {
        // Only fetch the first page once. Coming back from Favorites simply
        // reveals the existing grid, preserving its scroll offset.
        this.updateSearchStatus(searchStatus);
        if (this._searchState.page === 0 && !this._searchState.loading) {
          this.refreshSearchResults({
            statusEl: searchStatus,
            resultsEl: searchResults,
          });
        }
      } else {
        // Re-render favorites so star changes made in Search are reflected,
        // but restore the tab's previous scroll offset afterwards.
        const scrollTop = favoritesResults.scrollTop;
        this.renderFavorites({
          favoritesStatusEl: favoritesStatus,
          favoritesEl: favoritesResults,
        });
        requestAnimationFrame(() => {
          favoritesResults.scrollTop = scrollTop;
        });
      }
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
    };

    const debouncedSearch = () => {
      if (this._debounceTimer) clearTimeout(this._debounceTimer);
      this._debounceTimer = setTimeout(() => {
        this.refreshSearchResults({
          statusEl: searchStatus,
          resultsEl: searchResults,
        });
      }, 250);
    };

    input.value = this._searchState.query;
    input.addEventListener("input", () => {
      setQuery(input.value);
      debouncedSearch();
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
    const { statusEl, resultsEl } = ui;
    const state = this._searchState;
    const seq = ++this._requestSeq;

    // A fresh search replaces the accumulated results and cancels any in-flight
    // "load more" request via the request sequence check below.
    state.loading = true;
    state.loadingMore = false;
    state.error = null;
    state.loadMoreError = null;
    state.page = 0;
    state.count = 0;
    state.maxPage = 1;
    state.items = [];
    this._renderedCount = 0;
    this.renderSearchUI({ statusEl, resultsEl });

    try {
      const data = await this.querySevenTvEmotes({
        query: state.query ?? "",
        page: 1,
        limit: state.limit,
      });

      // Ignore stale responses
      if (seq !== this._requestSeq) return;

      state.page = 1;
      state.count = data?.count ?? 0;
      state.maxPage = data?.max_page ?? 1;
      state.items = Array.isArray(data?.items) ? data.items : [];
      state.loading = false;
      state.error = null;
      this.renderSearchUI({ statusEl, resultsEl });
    } catch (e) {
      if (seq !== this._requestSeq) return;
      state.loading = false;
      state.items = [];
      state.error = e?.message || "Failed to fetch";
      this.renderSearchUI({ statusEl, resultsEl });
    }
  }

  async loadMoreSearchResults(ui) {
    const { statusEl, resultsEl } = ui;
    const state = this._searchState;

    if (this._currentTab !== "search") return;
    if (state.loading || state.loadingMore) return;
    if (!state.items.length) return;
    if (state.page >= (state.maxPage || 1)) return;

    // Keep using the sequence of the current search; if the query changes while
    // this request is in flight, the response is discarded.
    const seq = this._requestSeq;
    const nextPage = state.page + 1;

    state.loadingMore = true;
    state.loadMoreError = null;
    this.renderSearchUI({ statusEl, resultsEl }, { append: true });

    try {
      const data = await this.querySevenTvEmotes({
        query: state.query ?? "",
        page: nextPage,
        limit: state.limit,
      });

      if (seq !== this._requestSeq) return;

      state.page = nextPage;
      state.count = data?.count ?? state.count;
      state.maxPage = data?.max_page ?? state.maxPage;

      // Defensive de-duplication: 7TV's popularity ordering can shift between
      // page requests if emotes are added/removed while scrolling.
      const seen = new Set(
        state.items.map((item) => item?.id).filter(Boolean),
      );
      const beforeCount = state.items.length;
      const newItems = Array.isArray(data?.items) ? data.items : [];
      for (const item of newItems) {
        if (item?.id) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
        }
        state.items.push(item);
      }

      // If a page comes back empty (or entirely duplicates) there is nothing
      // more to append, so stop rather than re-triggering the sentinel.
      if (!newItems.length || state.items.length === beforeCount) {
        state.maxPage = state.page;
      }

      state.loadingMore = false;
      this.renderSearchUI({ statusEl, resultsEl }, { append: true });
    } catch (e) {
      if (seq !== this._requestSeq) return;
      state.loadingMore = false;
      state.loadMoreError = e?.message || "Failed to fetch";
      this.renderSearchUI({ statusEl, resultsEl }, { append: true });
    }
  }

  async renderFavorites(ui) {
    const { favoritesStatusEl, favoritesEl } = ui;
    if (!favoritesStatusEl || !favoritesEl) return;

    const favArray = Object.values(this._favorites);

    if (favArray.length === 0) {
      favoritesStatusEl.textContent = "Favorites";
      favoritesEl.innerHTML = "";

      const empty = document.createElement("div");
      empty.className = "seventv-empty";
      empty.textContent = "No favorites yet — star an emote in Search to save it here.";
      favoritesEl.appendChild(empty);
      return;
    }

    favoritesStatusEl.textContent = `${favArray.length} favorite${favArray.length === 1 ? "" : "s"}`;

    // Render favorites grid
    favoritesEl.innerHTML = "";
    for (const emoteData of favArray) {
      this.renderEmoteCell(favoritesEl, emoteData);
    }
  }

  updateSearchStatus(statusEl) {
    if (!statusEl) return;
    const state = this._searchState;

    if (state.loading) {
      statusEl.textContent = "Loading…";
    } else if (state.error) {
      statusEl.textContent = `Error: ${state.error}`;
    } else {
      const q = (state.query || "").trim();
      const labelQ = q.length ? `“${q}”` : "(all)";
      statusEl.textContent = `${state.count} result${state.count === 1 ? "" : "s"} for ${labelQ}`;
    }
  }

  renderSearchUI(ui, { append = false } = {}) {
    const { statusEl, resultsEl } = ui;
    if (!statusEl || !resultsEl) return;
    const state = this._searchState;

    this.updateSearchStatus(statusEl);

    // Results grid. On a fresh search the grid is cleared; on "load more" only
    // the newly appended items are rendered, so existing images never reload.
    if (!append) {
      resultsEl.innerHTML = "";
      this._renderedCount = 0;
    }

    for (let i = this._renderedCount; i < state.items.length; i++) {
      this.renderEmoteCell(resultsEl, state.items[i]);
    }
    this._renderedCount = state.items.length;

    if (
      !state.loading &&
      !state.error &&
      state.items.length === 0
    ) {
      const empty = document.createElement("div");
      empty.className = "seventv-empty";
      empty.textContent = "No emotes found.";
      resultsEl.appendChild(empty);
    }

    // Keep the infinite-scroll sentinel as the last grid item.
    if (this._searchSentinel) {
      resultsEl.appendChild(this._searchSentinel);
      this.updateSearchSentinel();
    }
  }

  updateSearchSentinel() {
    const sentinel = this._searchSentinel;
    if (!sentinel) return;
    const state = this._searchState;
    const hasMore = state.page > 0 && state.page < (state.maxPage || 1);

    if (state.loadingMore) {
      sentinel.textContent = "Loading more…";
      sentinel.dataset.retry = "";
    } else if (state.loadMoreError) {
      sentinel.textContent = "Couldn't load more. Click to retry.";
      sentinel.dataset.retry = "true";
    } else {
      // No text at rest; the element only exists as a scroll trigger.
      sentinel.textContent = "";
      sentinel.dataset.retry = "";
      sentinel.dataset.more = hasMore ? "true" : "";
    }
  }

  renderEmoteCell(container, emote) {
    const cell = document.createElement("div");
    cell.className = "seventv-emote-cell";

    const id = emote?.id;

    // Star button for favorites
    if (id) {
      const starBtn = document.createElement("button");
      starBtn.type = "button";
      starBtn.className = "seventv-star";

      const updateStar = () => {
        const active = this.isFavorite(id);
        starBtn.textContent = active ? "★" : "☆";
        starBtn.classList.toggle("seventv-star-active", active);
        starBtn.title = active ? "Remove from favorites" : "Add to favorites";
      };

      updateStar();

      starBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleFavorite(id, emote);
        updateStar();

        // Keep the favorites tab count in sync while the popout is open.
        const favoritesTab = this._popoutEl?.querySelector(
          ".seventv-tab:nth-child(2)",
        );
        if (favoritesTab) {
          favoritesTab.textContent = `Favorites (${Object.keys(this._favorites).length})`;
        }

        // If we're on the favorites tab and unfavorited, refresh the display
        // while keeping the user's scroll position.
        if (this._currentTab === "favorites" && !this.isFavorite(id)) {
          const favoritesEl = this._popoutUI?.favoritesEl;
          const scrollTop = favoritesEl?.scrollTop ?? 0;
          this.renderFavorites(this._popoutUI ?? {});
          if (favoritesEl) {
            requestAnimationFrame(() => {
              favoritesEl.scrollTop = scrollTop;
            });
          }
        }
      });

      cell.appendChild(starBtn);
    }

    const img = document.createElement("img");
    img.className = "seventv-emote-img";
    img.loading = "lazy";
    img.alt = emote?.name ?? "";
    img.src = id ? `https://cdn.7tv.app/emote/${id}/2x.webp` : "";

    if (id) {
      cell.dataset.clickable = "true";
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
    name.className = "seventv-emote-name";
    name.textContent = emote?.name ?? "";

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
    // End an in-flight resize first so listeners/cursor don't leak.
    try {
      this._stopPopoutResize?.();
    } catch {
      // ignore
    }

    try {
      if (this._popoutResizeObserver) {
        this._popoutResizeObserver.disconnect();
        this._popoutResizeObserver = null;
      }
    } catch {
      // ignore
    }

    if (this._popoutWindowResizeHandler) {
      window.removeEventListener("resize", this._popoutWindowResizeHandler);
      this._popoutWindowResizeHandler = null;
    }

    try {
      this._searchObserver?.disconnect();
    } catch {
      // ignore
    }
    this._searchObserver = null;
    this._searchSentinel = null;

    if (this._popoutEl) {
      // Remember the width even if the pointerup that ended the drag was lost.
      this.savePopoutWidth();
      this._popoutEl.remove();
      this._popoutEl = null;
    }
    this._popoutUI = null;
    this._lastAnchor = null;
  }

  readStoredPopoutWidth() {
    // Prefer BetterDiscord's on-disk data store: localStorage can be reset by
    // the client, which loses the width after a restart.
    try {
      const stored = BdApi.Data.load(
        this.getPluginDataName(),
        POPOUT_WIDTH_STORAGE_KEY,
      );
      const width =
        typeof stored === "number" ? stored : Number.parseInt(stored, 10);
      if (Number.isFinite(width) && width > 0) return width;
    } catch {
      // ignore
    }

    try {
      const width = Number.parseInt(
        localStorage.getItem(POPOUT_WIDTH_STORAGE_KEY),
        10,
      );
      if (Number.isFinite(width) && width > 0) return width;
    } catch {
      // ignore
    }

    return null;
  }

  savePopoutWidth() {
    const pop = this._popoutEl;
    if (!pop) return;

    try {
      const width = Math.round(
        pop.getBoundingClientRect().width || pop.offsetWidth || 0,
      );
      if (width > 0) {
        this._popoutWidth = width;
        try {
          BdApi.Data.save(
            this.getPluginDataName(),
            POPOUT_WIDTH_STORAGE_KEY,
            width,
          );
        } catch {
          // ignore
        }
        try {
          localStorage.setItem(POPOUT_WIDTH_STORAGE_KEY, String(width));
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  startPopoutResize(e) {
    const pop = this._popoutEl;
    if (!pop) return;

    e.preventDefault();
    e.stopPropagation();

    // Capture the pointer so the drag keeps working and `pointerup` is still
    // delivered if the cursor leaves the window.
    const handle = e.currentTarget;
    try {
      handle?.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore
    }

    const startX = e.clientX;
    const startWidth = pop.getBoundingClientRect().width;
    const maxWidth = Math.max(POPOUT_MIN_WIDTH, window.innerWidth - 16);
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    let saveTimer = null;

    const scheduleSave = () => {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        this.savePopoutWidth();
      }, 200);
    };

    const onMove = (event) => {
      // Handle lives on the left edge; dragging left widens the popout.
      const next = Math.min(
        maxWidth,
        Math.max(POPOUT_MIN_WIDTH, startWidth + (startX - event.clientX)),
      );
      pop.style.width = `${next}px`;
      this.positionPopout();
      scheduleSave();
    };

    const finish = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);

      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }

      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      this._stopPopoutResize = null;
      this.savePopoutWidth();
    };

    this._stopPopoutResize = finish;
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
  }

  updateGridLayout(popWidth) {
    const pop = this._popoutEl;
    const grids = pop?.querySelectorAll(".seventv-results");
    if (!grids?.length) return;

    // 20px horizontal padding + ~8px scrollbar, matching the native picker's
    // "desired item width / max columns" approach to responsive grids.
    const available = Math.max(0, popWidth - 28);
    const columns = Math.max(
      1,
      Math.min(
        GRID_MAX_COLUMNS,
        Math.floor(available / GRID_DESIRED_ITEM_WIDTH) || 1,
      ),
    );
    for (const grid of grids) {
      grid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
    }
  }

  // Find the message composer box that Discord itself anchors the native
  // expression picker to. The popout is appended to <body>, so this walks up
  // from the 7TV button until it reaches the first ancestor that also contains
  // the message editor (the rounded input box), not the whole channel.
  findComposerRect(anchorEl) {
    try {
      const editorSelector =
        '[role="textbox"], [data-slate-editor="true"], [contenteditable="true"]';
      let node = anchorEl?.parentElement;
      let wrapperRect = null;

      while (node && node !== document.body) {
        const rect = node.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          node.querySelector?.(editorSelector)
        ) {
          // The composer is short; a taller ancestor is a channel wrapper.
          if (rect.height <= 400) return rect;
          wrapperRect ??= rect;
        }
        node = node.parentElement;
      }

      return wrapperRect;
    } catch {
      return null;
    }
  }

  positionPopout() {
    const pop = this._popoutEl;
    const anchorEl = this._lastAnchor;
    if (!pop || !anchorEl) return;

    const anchorRect = anchorEl.getBoundingClientRect();
    const composerRect = this.findComposerRect(anchorEl);
    const margin = 8;
    const topMargin = 16;

    // Mirror the native expression picker exactly: it targets the message
    // composer with position "top", align "right", and 8px spacing. So the
    // right edge is flush with the composer's right edge, the bottom edge sits
    // 8px above the composer, and the height is clamped to the space above it.
    const rightEdge = composerRect?.right ?? anchorRect.right;
    const composerTop = composerRect?.top ?? anchorRect.top;

    const availableHeight = Math.max(0, composerTop - margin - topMargin);
    const targetHeight = Math.min(POPOUT_MAX_HEIGHT, availableHeight);
    pop.style.height = `${targetHeight}px`;

    // Measure current size (after content/images load)
    const popRect = pop.getBoundingClientRect();
    const popW = popRect.width || pop.offsetWidth;
    const popH = popRect.height || pop.offsetHeight;

    this.updateGridLayout(popW);

    let top = composerTop - margin - popH;
    let left = rightEdge - popW;

    // If there isn't enough space above, place it below the composer instead.
    if (top < topMargin) top = (composerRect?.bottom ?? anchorRect.bottom) + margin;

    // Clamp to viewport
    left = Math.max(margin, Math.min(left, window.innerWidth - popW - margin));
    top = Math.max(margin, Math.min(top, window.innerHeight - popH - margin));

    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  loadFavorites() {
    // Prefer BetterDiscord's on-disk data store so favorites survive restarts.
    // Existing installs keep working via the localStorage fallback.
    try {
      const stored = BdApi.Data.load(
        this.getPluginDataName(),
        FAVORITES_STORAGE_KEY,
      );
      if (stored && typeof stored === "object" && Object.keys(stored).length) {
        this.log(`Loaded ${Object.keys(stored).length} favorites from BD data`);
        return stored;
      }
    } catch (e) {
      this.log("Failed to load favorites from BD data:", e);
    }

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
    const favorites = this._favorites ?? {};

    try {
      BdApi.Data.save(
        this.getPluginDataName(),
        FAVORITES_STORAGE_KEY,
        favorites,
      );
    } catch (e) {
      this.log("Failed to save favorites to BD data:", e);
    }

    try {
      const json = JSON.stringify(favorites);
      localStorage.setItem(FAVORITES_STORAGE_KEY, json);
      this.log(
        `Saved ${Object.keys(favorites).length} favorites to storage`,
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
