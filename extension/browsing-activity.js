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

function addInterval(days, hostname, from, to) {
  while (from < to) {
    const date = new Date(from);
    const day = dateKey(date);
    date.setHours(24, 0, 0, 0);
    const end = Math.min(date.getTime(), to);
    const totals = days[day] ?? {};
    const existing = Object.hasOwn(totals, hostname) ? totals[hostname] : 0;
    days[day] = { ...totals, [hostname]: existing + end - from };
    from = end;
  }
}

async function activeHostname() {
  if (await chrome.idle.queryState(IDLE_SECONDS) !== "active") return null;
  const window = await chrome.windows.getLastFocused().catch(() => null);
  if (!window?.focused || window.incognito) return null;

  const [tab] = await chrome.tabs.query({ active: true, windowId: window.id });
  if (!tab?.url || tab.incognito) return null;

  const url = new URL(tab.url);
  return ["http:", "https:"].includes(url.protocol) ? url.hostname : null;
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
    days: dates.map((date) => ({ date, sites: state.days[date] ?? {} })),
  };
}

export function registerBrowsingActivity(serialized) {
  let idleEvent;

  const update = async ({ at, enable, clear = false, stop = false, initialize = false }) => {
    const { [STORAGE_KEY]: stored } = await chrome.storage.local.get(STORAGE_KEY);
    if (!stored && enable !== true) {
      const hasPermission = await chrome.permissions.contains(PERMISSIONS);
      return summarize({ enabled: false, days: {} }, hasPermission, recentDates(at));
    }

    const state = stored ?? { enabled: false, days: {}, checkpoint: null };
    const hasPermission = await chrome.permissions.contains(PERMISSIONS);
    const wasEnabled = state.enabled;
    if (enable !== undefined) state.enabled = enable;
    state.enabled = state.enabled && hasPermission;

    const previous = state.checkpoint;
    const id = state.enabled || previous ? await sessionId() : null;
    // Events timestamped while a message was being processed can arrive just
    // before its checkpoint. Keep the boundary monotonic within that interval.
    const sameSession = previous && previous.session === id;
    const now = sameSession && previous.at - at <= MAX_GAP_MS
      ? Math.max(at, previous.at)
      : at;
    if (!clear && wasEnabled && hasPermission && sameSession && now - previous.at <= MAX_GAP_MS) {
      addInterval(state.days, previous.hostname, previous.at, now);
    }

    const dates = recentDates(now);
    const expired = Object.keys(state.days).filter((day) => !dates.includes(day));
    for (const day of expired) delete state.days[day];
    if (clear) state.days = {};

    const hostname = state.enabled && !stop ? await activeHostname() : null;
    state.checkpoint = hostname ? { hostname, at: now, session: id } : null;
    if (state.enabled || wasEnabled || previous || clear || enable !== undefined || expired.length) {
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
      event.addListener((state) => refresh({ stop: state !== "active" }));
      idleEvent = event;
    }
  }

  listenForIdle();
  chrome.tabs.onActivated.addListener(() => refresh());
  chrome.tabs.onUpdated.addListener((_id, changes, tab) => {
    if (tab.active && changes.url !== undefined) refresh();
  });
  chrome.tabs.onReplaced.addListener(() => refresh());
  chrome.windows.onFocusChanged.addListener((id) => refresh({ stop: id === chrome.windows.WINDOW_ID_NONE }));
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === CHECKPOINT_ALARM) refresh();
  });
  chrome.runtime.onStartup.addListener(() => refresh({ initialize: true }));
  chrome.permissions.onRemoved.addListener(({ permissions }) => {
    if (permissions?.some((permission) => PERMISSIONS.permissions.includes(permission))) {
      refresh({ stop: true });
    }
  });
  refresh({ initialize: true });

  return {
    getBrowsingActivity: (_msg, _sender, at) => update({ at }),
    setBrowsingTracking: ({ enabled }, _sender, at) => update({ at, enable: enabled === true }),
    clearBrowsingActivity: (_msg, _sender, at) => update({ at, clear: true }),
  };
}
