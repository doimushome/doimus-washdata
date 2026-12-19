"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert");

const plugin = require("../index.js");

const STATUS_ID = "washdata-status";
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

const BASE_CONFIG = {
  source_device_id: "plug-1",
  on_threshold_w: 50,
  off_delay_seconds: 120,
  price_per_kwh: 0.2,
  interval_seconds: 10,
  hub_id: "test-hub",
};

// Fake hub API. It exposes every member the processor may touch, including
// setDeviceValue and onCommand so the tests can prove they are never used.
function makeHarness(config) {
  let currentConfig = config;
  const h = {
    registered: [],
    updates: [],
    setCalls: [],
    logs: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const logFn = (level, message) => h.logs.push({ level, message });
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => { if (h.handlers[name] === fn) h.handlers[name] = null; };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (...args) => h.setCalls.push(args),
    subscribeDeviceEvents: () => { h.subscribed++; },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => currentConfig,
    log: logFn,
  };
  h.setConfigValue = (value) => { currentConfig = value; };
  h.snapshot = (devices) => h.handlers.snapshot && h.handlers.snapshot(devices);
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (name) => h.handlers.action && h.handlers.action(name);
  h.status = () => {
    const found = h.updates.filter((u) => u.id === STATUS_ID);
    return found.length ? found[found.length - 1].state : null;
  };
  h.registration = () => {
    const found = h.registered.filter((d) => d.id === STATUS_ID);
    return found.length ? found[found.length - 1] : null;
  };
  return h;
}

function clockAt(startMs) {
  let now = startMs;
  plugin.__setNow(() => new Date(now));
  return { set: (ms) => { now = ms; } };
}

function plug(id, watts, name) {
  return {
    id,
    name: name || "Washing machine",
    type: "outlet",
    room: "Laundry",
    plugin_id: "tapo",
    capabilities: ["on", "power"],
    state: { on: watts > 10, power: watts },
  };
}

function powerEvent(id, watts) {
  return {
    deviceId: id,
    sourcePluginId: "tapo",
    type: "outlet",
    capabilities: ["on", "power"],
    state: { power: watts },
  };
}

describe("virtual device and read-only contract", () => {
  test("registers one virtual card with an on switch and a plain subtitle", () => {
    const h = makeHarness(BASE_CONFIG);
    clockAt(T0);
    plugin.start(BASE_CONFIG, h.api);
    const card = h.registration();
    assert.ok(card, "virtual device registered");
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.match(card.metadata.subtitle, /Waiting for/);
    assert.strictEqual(h.subscribed, 1, "subscribed to the device mirror");
    assert.strictEqual(h.setCalls.length, 0, "no foreign device commands");
    plugin.stop();
  });

  test("an unconfigured card is off and cannot be switched on", () => {
    const h = makeHarness({ ...BASE_CONFIG, source_device_id: "" });
    clockAt(T0);
    plugin.start({ ...BASE_CONFIG, source_device_id: "" }, h.api);
    assert.strictEqual(h.status().on, false);
    assert.match(h.registration().metadata.subtitle, /Choose a smart plug/);
    h.command(STATUS_ID, "on", true);
    assert.strictEqual(h.status().on, false);
    assert.match(h.registration().metadata.subtitle, /Choose a smart plug/);
    assert.ok(h.logs.some((entry) => /Choose a smart plug/.test(entry.message)));
    plugin.stop();
  });

  test("the app's switch pauses detection without commanding the plug", () => {
    const h = makeHarness(BASE_CONFIG);
    clockAt(T0);
    plugin.start(BASE_CONFIG, h.api);
    h.snapshot([plug("plug-1", 800)]);
    assert.strictEqual(h.status().phase, "running");
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.registration().metadata.subtitle, "Paused");
    assert.strictEqual(h.setCalls.length, 0);
    plugin.stop();
  });

  test("test action reports whether the plug reports power", () => {
    const h = makeHarness(BASE_CONFIG);
    clockAt(T0);
    plugin.start(BASE_CONFIG, h.api);
    let result = h.action("testConfig");
    assert.strictEqual(result.ok, false);
    h.snapshot([plug("plug-1", 800)]);
    result = h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /800 W/);
    plugin.stop();
  });
});

describe("cycle detection", () => {
  test("starts above threshold and finishes after power stays low", () => {
    const clk = clockAt(T0);
    const h = makeHarness(BASE_CONFIG);
    plugin.start(BASE_CONFIG, h.api);

    h.snapshot([plug("plug-1", 2)]);
    assert.strictEqual(h.status().phase, "idle");
    assert.match(h.registration().metadata.subtitle, /idle/);

    h.emit(powerEvent("plug-1", 800));
    assert.strictEqual(h.status().phase, "running");
    assert.match(h.registration().metadata.subtitle, /Washing machine running/);

    h.emit(powerEvent("plug-1", 1));
    clk.set(T0 + 119_000);
    plugin.__tick();
    assert.strictEqual(h.status().phase, "running", "still running inside the end delay");

    clk.set(T0 + 120_000);
    plugin.__tick();
    assert.strictEqual(h.status().phase, "finished");
    assert.strictEqual(h.status().elapsed_minutes, 2);
    assert.strictEqual(h.status().progress, 100);
    assert.match(h.registration().metadata.subtitle, /finished/);
    assert.strictEqual(h.setCalls.length, 0);
    plugin.stop();
  });

  test("a brief dip does not end the cycle; the delay re-arms on a new dip", () => {
    const clk = clockAt(T0);
    const h = makeHarness(BASE_CONFIG);
    plugin.start(BASE_CONFIG, h.api);
    h.snapshot([plug("plug-1", 800)]);

    clk.set(T0 + 10_000);
    h.emit(powerEvent("plug-1", 1)); // deadline: T0 + 130 s
    clk.set(T0 + 60_000);
    h.emit(powerEvent("plug-1", 800)); // power returns, deadline cleared
    clk.set(T0 + 200_000);
    h.emit(powerEvent("plug-1", 1)); // new deadline: T0 + 320 s
    clk.set(T0 + 300_000);
    plugin.__tick();
    assert.strictEqual(h.status().phase, "running");

    clk.set(T0 + 320_000);
    plugin.__tick();
    assert.strictEqual(h.status().phase, "finished");
    assert.strictEqual(h.status().elapsed_minutes, 5.3);
    plugin.stop();
  });

  test("accumulates kWh and applies the configured price", () => {
    const clk = clockAt(T0);
    const h = makeHarness(BASE_CONFIG);
    plugin.start(BASE_CONFIG, h.api);
    h.snapshot([plug("plug-1", 1000)]);

    clk.set(T0 + 3_600_000); // one hour at 1 kW
    plugin.__tick();
    const state = h.status();
    assert.strictEqual(state.phase, "running");
    assert.ok(Math.abs(state.cycle_energy_kwh - 1) < 1e-6, `kWh = ${state.cycle_energy_kwh}`);
    assert.ok(Math.abs(state.cycle_cost - 0.2) < 1e-6, `cost = ${state.cycle_cost}`);
    assert.strictEqual(state.source_power_w, 1000);
    plugin.stop();
  });

  test("learns the last duration and uses it for time left and progress", () => {
    const cfg = { ...BASE_CONFIG, off_delay_seconds: 0 };
    const clk = clockAt(T0);
    const h = makeHarness(cfg);
    plugin.start(cfg, h.api);
    h.snapshot([plug("plug-1", 500)]);

    clk.set(T0 + 30 * 60_000);
    h.emit(powerEvent("plug-1", 0));
    assert.strictEqual(h.status().phase, "finished");
    assert.strictEqual(h.status().elapsed_minutes, 30);

    clk.set(T0 + 40 * 60_000);
    h.emit(powerEvent("plug-1", 500));
    assert.strictEqual(h.status().phase, "running");
    assert.strictEqual(h.status().elapsed_minutes, 0);
    assert.strictEqual(h.status().cycle_energy_kwh, 0, "new cycle resets the energy counter");

    clk.set(T0 + 47 * 60_000);
    plugin.__tick();
    const state = h.status();
    assert.strictEqual(state.remaining_minutes, 23);
    assert.ok(Math.abs(state.progress - 23.3) < 0.1, `progress = ${state.progress}`);
    assert.match(h.registration().metadata.subtitle, /23 min left/);
    assert.ok(Math.abs(state.cycle_energy_kwh - 0.058333) < 1e-6, `kWh = ${state.cycle_energy_kwh}`);
    plugin.stop();
  });

  test("a plug that stops reporting power ends the cycle without billing a stale value", (t) => {
    t.after(() => plugin.stop());
    const clk = clockAt(T0);
    const h = makeHarness(BASE_CONFIG);
    plugin.start(BASE_CONFIG, h.api);
    h.snapshot([plug("plug-1", 800)]);
    clk.set(T0 + 10_000);
    h.emit({ deviceId: "plug-1", state: { on: true } }); // no power in this update
    assert.strictEqual(h.status().source_power_w, null);
    clk.set(T0 + 140_000);
    plugin.__tick();
    assert.strictEqual(h.status().phase, "finished");
    plugin.stop();
  });

  test("the off deadline fires on a tick even without a low-power sample", (t) => {
    t.after(() => plugin.stop());
    const clk = clockAt(T0);
    const h = makeHarness(BASE_CONFIG);
    plugin.start(BASE_CONFIG, h.api);
    h.snapshot([plug("plug-1", 800)]);
    clk.set(T0 + 10_000);
    h.emit(powerEvent("plug-1", 1)); // deadline T0 + 130 s
    clk.set(T0 + 200_000); // no further samples
    plugin.__tick();
    assert.strictEqual(h.status().phase, "finished");
    plugin.stop();
  });
});

describe("lifecycle", () => {
  test("stop disposes handlers, clears the timer and freezes evaluation", () => {
    const h = makeHarness(BASE_CONFIG);
    clockAt(T0);
    plugin.start(BASE_CONFIG, h.api);
    assert.strictEqual(plugin.__timerActive(), true);
    assert.ok(h.handlers.snapshot && h.handlers.event && h.handlers.command && h.handlers.action);

    plugin.stop();
    assert.strictEqual(plugin.__timerActive(), false);
    assert.deepStrictEqual(h.handlers, { snapshot: null, event: null, command: null, action: null });

    const count = h.updates.length;
    h.snapshot([plug("plug-1", 800)]);
    h.emit(powerEvent("plug-1", 1));
    plugin.__tick();
    assert.strictEqual(h.updates.length, count, "no updates after stop");
  });

  test("setConfig restarts with the new settings and keeps one subscription", () => {
    const clk = clockAt(T0);
    const h = makeHarness(BASE_CONFIG);
    plugin.start(BASE_CONFIG, h.api);
    h.snapshot([plug("plug-1", 500)]);
    assert.strictEqual(h.status().phase, "running");

    const updated = { ...BASE_CONFIG, on_threshold_w: 900 };
    h.setConfigValue(updated);
    plugin.setConfig(updated);
    assert.strictEqual(h.subscribed, 2);
    assert.strictEqual(plugin.__timerActive(), true);
    h.snapshot([plug("plug-1", 500)]);
    assert.strictEqual(h.status().phase, "idle", "500 W is below the new threshold");

    h.emit(powerEvent("plug-1", 1000));
    assert.strictEqual(h.status().phase, "running");
    assert.strictEqual(h.setCalls.length, 0);
    plugin.stop();
  });

  test("discover action lists only power-reporting plugs from the mirror", () => {
    const h = makeHarness(BASE_CONFIG);
    clockAt(T0);
    plugin.start(BASE_CONFIG, h.api);
    h.snapshot([
      plug("plug-1", 0),
      { id: "lamp-1", name: "Lamp", type: "light", state: { on: true } },
    ]);
    const result = h.action("discover");
    assert.deepStrictEqual(result.candidates.map((c) => c.value), ["plug-1"]);
    assert.match(result.candidates[0].label, /Laundry · Washing machine/);
    plugin.stop();
  });
});
