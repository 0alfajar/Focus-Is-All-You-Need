const STORAGE_KEY = "browsingActivity";
const SESSION_KEY = "browsingActivitySession";
const CHECKPOINT_ALARM = "browsingActivityCheckpoint";
const PERMISSIONS = { permissions: ["tabs", "idle"] };
const DAYS = 7;
const IDLE_SECONDS = 60;
const MAX_GAP_MS = 60_000;

function dateKey(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function recentDates(now) {
  const today = new Date(now);
  return Array.from({ length: DAYS }, (_, i) =>
    dateKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - DAYS + i + 1)),
  );
}

function addSiteTime(sites, hostname, elapsed) {
  const existing = Object.hasOwn(sites, hostname) ? sites[hostname] : 0;
  Object.defineProperty(sites, hostname, {
    value: existing + elapsed, enumerable: true, writable: true, configurable: true,
  });
}

function addInterval(state, { hostname, playback = [], at: from }, to) {
  while (from < to) {
    const date = new Date(from);
    const day = dateKey(date);
    date.setHours(24, 0, 0, 0);
    const end = Math.min(date.getTime(), to);
    const elapsed = end - from;
    if (hostname) addSiteTime(state.days[day] ??= {}, hostname, elapsed);
    if (playback.length) {
      const bucket = state.playbackDays[day] ??= { sites: {}, additionalMs: 0 };
      for (const site of playback) addSiteTime(bucket.sites, site, elapsed);
      // Site rows can overlap. Only playback without focused time extends the total.
      if (!hostname) bucket.additionalMs += elapsed;
    }
    from = end;
  }
}

function tabHostname(tab) {
  if (!tab?.url || tab.incognito) return null;
  const url = new URL(tab.url);
  return ["http:", "https:"].includes(url.protocol) ? url.hostname : null;
}

async function focusedHostname() {
  const window = await chrome.windows.getLastFocused().catch(() => null);
  if (!window?.focused || window.incognito) return null;

  const [tab] = await chrome.tabs.query({ active: true, windowId: window.id });
  return tabHostname(tab);
}

async function observe(playbackEnabled, focusLost, idleState) {
  const idle = idleState ?? await chrome.idle.queryState(IDLE_SECONDS);
  if (idle === "locked") return { hostname: null, playback: [] };
  const hostname = !focusLost && idle === "active" ? await focusedHostname() : null;
  if (!playbackEnabled) return { hostname, playback: [] };

  const tabs = await chrome.tabs.query({ audible: true });
  const playback = new Set();
  for (const tab of tabs) {
    const site = tabHostname(tab);
    if (site && site !== hostname && !tab.mutedInfo?.muted) playback.add(site);
  }
  return { hostname, playback: [...playback] };
}

async function sessionId() {
  const stored = await chrome.storage.session.get(SESSION_KEY);
  if (stored[SESSION_KEY]) return stored[SESSION_KEY];

  const id = crypto.randomUUID();
  await chrome.storage.session.set({ [SESSION_KEY]: id });
  return id;
}

function summarize(state, hasPermission, dates) {
  return {
    enabled: state.enabled,
    hasPermission,
    playbackEnabled: state.playbackEnabled === true,
    days: dates.map((date) => ({
      date,
      sites: state.days[date] ?? {},
      playback: state.playbackDays?.[date] ?? { sites: {}, additionalMs: 0 },
    })),
  };
}

export function registerBrowsingActivity(serialized) {
  let idleEvent;

  const update = async ({ at, enable, enablePlayback, clear = false, focusLost = false, idleState, initialize = false }) => {
    const { [STORAGE_KEY]: stored } = await chrome.storage.local.get(STORAGE_KEY);
    if (!stored && enable !== true) {
      const hasPermission = await chrome.permissions.contains(PERMISSIONS);
      return summarize({ enabled: false, days: {} }, hasPermission, recentDates(at));
    }

    const state = { enabled: false, days: {}, playbackDays: {}, checkpoint: null, ...stored };
    const hasPermission = await chrome.permissions.contains(PERMISSIONS);
    const wasEnabled = state.enabled;
    if (enable !== undefined) state.enabled = enable;
    state.enabled = state.enabled && hasPermission;
    if (enablePlayback !== undefined && hasPermission) state.playbackEnabled = enablePlayback;

    const previous = state.checkpoint;
    const id = state.enabled || previous ? await sessionId() : null;
    // Events timestamped while a message was being processed can arrive just
    // before its checkpoint. Keep the boundary monotonic within that interval.
    const sameSession = previous && previous.session === id;
    const now = sameSession && previous.at - at <= MAX_GAP_MS
      ? Math.max(at, previous.at)
      : at;
    if (!clear && wasEnabled && hasPermission && sameSession && now - previous.at <= MAX_GAP_MS) {
      addInterval(state, previous, now);
    }

    const dates = recentDates(now);
    const expired = new Set([...Object.keys(state.days), ...Object.keys(state.playbackDays)]
      .filter((day) => !dates.includes(day)));
    for (const day of expired) {
      delete state.days[day];
      delete state.playbackDays[day];
    }
    if (clear) {
      state.days = {};
      state.playbackDays = {};
    }

    const observed = state.enabled ? await observe(state.playbackEnabled, focusLost, idleState) : null;
    state.checkpoint = observed && (observed.hostname || observed.playback.length)
      ? { ...observed, at: now, session: id }
      : null;
    if (state.enabled || wasEnabled || previous || clear || enable !== undefined || enablePlayback !== undefined || expired.size) {
      await chrome.storage.local.set({ [STORAGE_KEY]: state });
    }

    if (state.enabled && (initialize || !wasEnabled)) {
      listenForIdle();
      if (!await chrome.alarms.get(CHECKPOINT_ALARM)) {
        await chrome.alarms.create(CHECKPOINT_ALARM, { periodInMinutes: 0.5 });
      }
    } else if (!state.enabled && wasEnabled) {
      await chrome.alarms.clear(CHECKPOINT_ALARM);
    }
    return summarize(state, hasPermission, dates);
  };

  function refresh(options = {}) {
    const at = Date.now();
    return serialized(() => update({ ...options, at })).catch((error) => {
      console.warn("Could not update browsing activity", error);
    });
  }

  function listenForIdle() {
    // Chrome exposes optional APIs once their permissions are granted.
    const event = chrome.idle?.onStateChanged;
    if (event && event !== idleEvent) {
      event.addListener((idleState) => refresh({ idleState }));
      idleEvent = event;
    }
  }

  listenForIdle();
  chrome.tabs.onActivated.addListener(() => refresh());
  chrome.tabs.onUpdated.addListener((_id, changes, tab) => {
    const playbackChanged = changes.audible !== undefined || changes.mutedInfo !== undefined;
    if (playbackChanged || (changes.url !== undefined && (tab.active || tab.audible))) refresh();
  });
  chrome.tabs.onReplaced.addListener(() => refresh());
  chrome.tabs.onRemoved.addListener(() => refresh());
  chrome.windows.onFocusChanged.addListener((id) => refresh({ focusLost: id === chrome.windows.WINDOW_ID_NONE }));
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === CHECKPOINT_ALARM) refresh();
  });
  chrome.runtime.onStartup.addListener(() => refresh({ initialize: true }));
  chrome.permissions.onRemoved.addListener(({ permissions }) => {
    if (permissions?.some((permission) => PERMISSIONS.permissions.includes(permission))) {
      refresh();
    }
  });
  refresh({ initialize: true });

  return {
    getBrowsingActivity: (_msg, _sender, at) => update({ at }),
    setBrowsingTracking: ({ enabled }, _sender, at) => update({ at, enable: enabled === true }),
    setBrowsingPlayback: ({ enabled }, _sender, at) => update({ at, enablePlayback: enabled === true }),
    clearBrowsingActivity: (_msg, _sender, at) => update({ at, clear: true }),
  };
}
