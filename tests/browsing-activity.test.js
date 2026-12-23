import assert from "node:assert/strict";
import { test } from "node:test";
import { registerBrowsingActivity } from "../extension/browsing-activity.js";

function event() {
  const listeners = [];
  return {
    addListener: (listener) => listeners.push(listener),
    dispatch: (...args) => Promise.all(listeners.map((listener) => listener(...args))),
  };
}

function storage() {
  const values = {};
  return {
    get: async (key) => ({ [key]: structuredClone(values[key]) }),
    set: async (changes) => Object.assign(values, structuredClone(changes)),
    clear: () => { for (const key of Object.keys(values)) delete values[key]; },
  };
}

test("browsing activity only records eligible foreground time and clears atomically", async (t) => {
  let now = new Date(2025, 0, 7, 23, 59, 55).getTime();
  t.mock.method(Date, "now", () => now);
  let granted = false;
  let idleState = "active";
  let audibleTabs = [];
  let focused = true;
  let tab = { url: "https://example.test/path?q=private", incognito: false };
  let alarm;
  const chrome = {
    storage: { local: storage(), session: storage() },
    permissions: { contains: async () => granted, onRemoved: event() },
    idle: { queryState: async () => idleState, onStateChanged: event() },
    tabs: {
      query: async ({ audible }) => audible ? audibleTabs : [tab],
      onActivated: event(),
      onUpdated: event(),
      onReplaced: event(),
      onRemoved: event(),
    },
    windows: { getLastFocused: async () => ({ id: 1, focused }), onFocusChanged: event(), WINDOW_ID_NONE: -1 },
    alarms: {
      get: async () => alarm,
      create: async (name) => { alarm = { name }; },
      clear: async () => { alarm = undefined; },
      onAlarm: event(),
    },
    runtime: { onStartup: event() },
  };
  const originalChrome = globalThis.chrome;
  globalThis.chrome = chrome;
  t.after(() => { globalThis.chrome = originalChrome; });

  let pending = Promise.resolve();
  const serialize = (action) => {
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  };
  const handlers = registerBrowsingActivity(serialize);
  const state = () => serialize(() => handlers.getBrowsingActivity({}, {}, now));
  const setEnabled = (enabled) => serialize(() => handlers.setBrowsingTracking({ enabled }, {}, now));
  const clear = () => serialize(() => handlers.clearBrowsingActivity({}, {}, now));
  const saved = async () => (await chrome.storage.local.get("browsingActivity")).browsingActivity;
  const tick = async (ms, dispatch) => {
    now += ms;
    await dispatch();
    await pending;
  };

  assert.equal((await state()).enabled, false);
  assert.equal(await saved(), undefined);
  granted = true;
  assert.equal((await setEnabled(true)).enabled, true);
  assert.ok(alarm);

  const switchTab = () => chrome.tabs.onActivated.dispatch();
  tab = { url: "https://other.test/" };
  await tick(10_000, switchTab);
  assert.deepEqual((await state()).days.slice(-2).map((day) => day.sites), [
    { "example.test": 5_000 },
    { "example.test": 5_000 },
  ]);

  idleState = "idle";
  await tick(3_000, () => chrome.idle.onStateChanged.dispatch("idle"));
  idleState = "active";
  await tick(30_000, () => chrome.idle.onStateChanged.dispatch("active"));
  focused = false;
  await tick(2_000, () => chrome.windows.onFocusChanged.dispatch(-1));
  focused = true;
  tab = { url: "https://private.test/", incognito: true };
  await tick(15_000, switchTab);
  tab = { url: "chrome://settings/" };
  await tick(5_000, switchTab);
  tab = { url: "https://other.test/" };
  await tick(5_000, () => chrome.tabs.onUpdated.dispatch(1, { url: tab.url }, { ...tab, active: true }));
  await tick(80_000, () => chrome.alarms.onAlarm.dispatch(alarm));
  assert.deepEqual((await state()).days.at(-1).sites, { "example.test": 5_000, "other.test": 5_000 });
  assert.ok(!JSON.stringify(await saved()).includes("q=private"));

  chrome.storage.session.clear();
  await tick(1_000, () => chrome.runtime.onStartup.dispatch());
  assert.deepEqual((await state()).days.at(-1).sites, { "example.test": 5_000, "other.test": 5_000 });

  assert.equal((await clear()).enabled, true);
  await tick(2_000, () => chrome.alarms.onAlarm.dispatch(alarm));
  assert.deepEqual((await state()).days.at(-1).sites, { "other.test": 2_000 });

  assert.equal((await setEnabled(false)).enabled, false);
  assert.equal(alarm, undefined);
  now += 5_000;
  assert.deepEqual((await state()).days.at(-1).sites, { "other.test": 2_000 });
  await setEnabled(true);
  granted = false;
  await tick(2_000, () => chrome.permissions.onRemoved.dispatch({ permissions: ["tabs"] }));
  assert.equal((await state()).enabled, false);
  assert.equal(alarm, undefined);

  now += 8 * 24 * 60 * 60 * 1000;
  assert.equal(Object.keys((await saved()).days).length, 1);
  await state();
  assert.deepEqual((await saved()).days, {});

  await t.test("tab audio is opt-in and overlapping time only extends the total once", async () => {
    const setPlayback = (enabled) => serialize(() => handlers.setBrowsingPlayback({ enabled }, {}, now));
    const audio = { url: "https://audio.test/video?private=1" };
    audibleTabs = [
      audio,
      audio,
      { url: tab.url },
      { url: "https://radio.test/" },
      { url: "https://muted.test/", mutedInfo: { muted: true } },
      { url: "https://incognito.test/", incognito: true },
    ];
    granted = true;
    assert.equal((await setEnabled(true)).playbackEnabled, false);
    await tick(1_000, () => chrome.alarms.onAlarm.dispatch(alarm));
    assert.deepEqual((await state()).days.at(-1).playback, { sites: {}, additionalMs: 0 });

    await setPlayback(true);
    focused = false;
    await tick(4_000, () => chrome.windows.onFocusChanged.dispatch(-1));

    idleState = "idle";
    await tick(3_000, () => chrome.idle.onStateChanged.dispatch("idle"));
    idleState = "locked";
    await tick(2_000, () => chrome.idle.onStateChanged.dispatch("locked"));

    await tick(10_000, () => chrome.alarms.onAlarm.dispatch(alarm));
    const day = (await state()).days.at(-1);
    assert.deepEqual(day.sites, { "other.test": 5_000 });
    assert.deepEqual(day.playback, {
      sites: { "audio.test": 9_000, "radio.test": 9_000, "other.test": 5_000 },
      additionalMs: 5_000,
    });
    assert.ok(!JSON.stringify(await saved()).includes("private=1"));

    idleState = "active";
    await chrome.idle.onStateChanged.dispatch("active");
    audibleTabs = [];
    await tick(2_000, () => chrome.tabs.onRemoved.dispatch());
    assert.equal((await state()).days.at(-1).playback.additionalMs, 7_000);
    assert.equal((await setPlayback(false)).playbackEnabled, false);
    assert.equal((await state()).days.at(-1).playback.additionalMs, 7_000);
    assert.deepEqual((await clear()).days.at(-1).playback, { sites: {}, additionalMs: 0 });
  });
});
