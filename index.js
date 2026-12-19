"use strict";

// Doimus WashData — a read-only processor.
//
// It owns no hardware and commands nothing. It mirrors one smart plug's
// reported `power` reading through the hub's device graph, turns sustained
// draw into appliance cycles (idle → running → finished), integrates kWh over
// time, and publishes one virtual card. The only "learning" is the duration
// of the last completed cycle, reused for a rough time-left estimate.

const STATUS_ID = "washdata-status";

let active = null;
let log = null;
let clockOverride = null;
const now = () => (clockOverride ? clockOverride() : new Date());
const disposers = [];

function num(value, fallback, min) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

function readConfig(raw) {
  const r = raw || {};
  const interval = num(r.interval_seconds, 10, 5);
  return {
    sourceId: String(r.source_device_id || "").trim(),
    onThreshold: num(r.on_threshold_w, 50, 0),
    offDelayMs: num(r.off_delay_seconds, 120, 0) * 1000,
    pricePerKwh: num(r.price_per_kwh, 0.25, 0),
    intervalMs: Math.min(3600, interval) * 1000,
  };
}

const round = (n, places) => Number(n.toFixed(places));

function noteMirror(state, d) {
  const id = d && (d.id || d.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = state.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {} };
    state.mirror.set(id, entry);
  }
  if (d.name !== undefined) entry.name = d.name;
  if (d.type !== undefined) entry.type = String(d.type);
  if (d.room !== undefined) entry.room = String(d.room);
  if (Array.isArray(d.capabilities)) entry.capabilities = d.capabilities.slice();
  if (d.state && typeof d.state === "object") {
    // A plug that stops reporting `power` must not be treated as still
    // reporting its last value forever. The latest state update wins.
    if (Object.prototype.hasOwnProperty.call(d.state, "power")) {
      entry.powerMissing = false;
    } else if (entry.state.power !== undefined) {
      entry.powerMissing = true;
    }
    for (const [key, value] of Object.entries(d.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function plugCandidates(state) {
  return [...state.mirror.values()]
    .filter((entry) => entry.type === "outlet" || entry.type === "meter" ||
      entry.capabilities.includes("power") || entry.capabilities.includes("energy") ||
      Object.prototype.hasOwnProperty.call(entry.state, "power"))
    .map((entry) => ({ value: entry.id, label: [entry.room, entry.name || entry.id].filter(Boolean).join(" · ") }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function wattsFrom(entry) {
  if (!entry || entry.powerMissing) return null;
  const value = entry.state.power;
  if (value === null || value === undefined || value === "") return null;
  const watts = Number(value);
  return Number.isFinite(watts) ? Math.max(0, watts) : null;
}

function statusState(state, watts) {
  const source = state.mirror.get(state.cfg.sourceId);
  const elapsedMin = state.cycleElapsedMs / 60000;
  const remainingMin =
    state.phase === "running" && state.learnedDurationMs > 0
      ? Math.max(0, (state.learnedDurationMs - state.cycleElapsedMs) / 60000)
      : 0;
  const progress =
    state.phase === "finished"
      ? 100
      : state.phase === "running" && state.learnedDurationMs > 0
        ? Math.min(100, (state.cycleElapsedMs / state.learnedDurationMs) * 100)
        : 0;
  return {
    on: state.enabled,
    phase: state.phase,
    progress: round(progress, 1),
    elapsed_minutes: round(elapsedMin, 1),
    remaining_minutes: round(remainingMin, 1),
    cycle_energy_kwh: round(state.cycleEnergyKwh, 6),
    cycle_cost: round(state.cycleEnergyKwh * state.cfg.pricePerKwh, 4),
    source_power_w: watts === null ? null : round(watts, 1),
    // What is being watched, so the detail sheet does not have to guess it
    // from the config: the id is always known, the name once the plug appears.
    source_device: state.cfg.sourceId,
    source_name: source ? source.name || source.id : "",
  };
}

function subtitleFor(state, entry, watts) {
  if (!state.cfg.sourceId) return "Choose a smart plug in settings";
  if (!state.enabled) return "Paused";
  const name = entry && entry.name ? entry.name : "Appliance";
  if (!entry) return `Waiting for ${state.cfg.sourceId}...`;
  if (watts === null) return `${name} has no power reading yet`;

  if (state.phase === "running") {
    if (state.learnedDurationMs > 0) {
      const left = Math.max(0, (state.learnedDurationMs - state.cycleElapsedMs) / 60000);
      return left > 0
        ? `${name} running — ${Math.max(1, Math.ceil(left))} min left`
        : `${name} running — finishing up`;
    }
    return `${name} running — learning this cycle`;
  }
  if (state.phase === "finished") {
    return `${name} finished — ${round(state.cycleElapsedMs / 60000, 0)} min, ${round(state.cycleEnergyKwh, 2)} kWh`;
  }
  return `${name} idle — waiting for a cycle`;
}

function publish(state, entry, watts) {
  const values = statusState(state, watts);
  state.api.updateDeviceState(STATUS_ID, values);
  const text = subtitleFor(state, entry, watts);
  if (text !== state.subtitle) {
    state.subtitle = text;
    // Re-registering the same id upserts metadata; the hub preserves the
    // user's name and room assignments.
    state.api.registerDevice({
      id: STATUS_ID,
      name: "Wash Data",
      type: "sensor",
      capabilities: ["on"],
      state: values,
      metadata: { virtual: true, kind: "intelligence", subtitle: text, icon: "recycling" },
    });
  }
}

function startCycle(state) {
  state.phase = "running";
  state.cycleElapsedMs = 0;
  state.cycleEnergyKwh = 0;
  state.offDeadline = null;
  log("info", `${state.cfg.sourceId}: cycle started`);
}

function finishCycle(state) {
  state.phase = "finished";
  state.learnedDurationMs = state.cycleElapsedMs;
  state.offDeadline = null;
  log(
    "info",
    `Cycle finished after ${round(state.cycleElapsedMs / 60000, 1)} min, ` +
      `${round(state.cycleEnergyKwh, 3)} kWh`,
  );
}

function evaluate(state) {
  if (!state) return;
  const nowMs = state.now().getTime();
  const deltaMs = Math.max(0, nowMs - state.lastAt);
  state.lastAt = nowMs;

  // Energy and elapsed time are integrals over the previous interval, using
  // the power reading from the previous evaluation. In-memory only by design.
  if (state.enabled && state.phase === "running") {
    state.cycleElapsedMs += deltaMs;
    state.cycleEnergyKwh += (state.currentWatts * deltaMs) / 3_600_000_000;
  }

  const entry = state.mirror.get(state.cfg.sourceId);
  const watts = wattsFrom(entry);
  state.currentWatts = watts === null ? 0 : watts;

  if (state.enabled) {
    // Check the deadline independently of the current sample: with a long
    // tick interval there may be no low-power reading after the deadline.
    if (state.phase === "running" && state.offDeadline !== null && nowMs >= state.offDeadline) {
      finishCycle(state);
    }
    if (watts !== null && watts >= state.cfg.onThreshold) {
      if (state.phase !== "running") startCycle(state);
      state.offDeadline = null;
    } else if (state.phase === "running" && state.offDeadline === null) {
      // A low reading or no reading at all both start the end debounce.
      state.offDeadline = nowMs + state.cfg.offDelayMs;
      if (state.offDeadline <= nowMs) finishCycle(state);
    }
  }

  publish(state, entry, watts);
}

function start(config, api) {
  stop(); // one timer and one set of handlers per running plugin
  log = (level, message) => api.log(level, `[WashData] ${message}`);

  // getConfig() is the runtime's copy (it adds hub_id); fall back to the
  // start argument for direct calls and tests.
  const runtimeConfig = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtimeConfig);

  active = {
    api,
    cfg,
    mirror: new Map(),
    enabled: Boolean(cfg.sourceId),
    phase: "idle",
    cycleElapsedMs: 0,
    cycleEnergyKwh: 0,
    learnedDurationMs: 0,
    offDeadline: null,
    currentWatts: 0,
    lastAt: now().getTime(),
    subtitle: null,
    timer: null,
    now,
  };

  api.registerDevice({
    id: STATUS_ID,
    name: "Wash Data",
    type: "sensor",
    capabilities: ["on"],
    state: statusState(active, null),
    metadata: {
      virtual: true,
      kind: "intelligence",
      subtitle: cfg.sourceId ? "Waiting for the plug's power reading..." : "Choose a smart plug in settings",
      icon: "recycling",
    },
  });

  disposers.push(
    api.onCommand((id, key, value) => {
      if (id !== STATUS_ID || key !== "on" || !active) return;
      if (value && !active.cfg.sourceId) {
        log("warn", "Choose a smart plug in settings before enabling detection");
        evaluate(active);
        return;
      }
      active.enabled = Boolean(value);
      // A pause must neither be billed nor count towards the off-delay.
      active.lastAt = active.now().getTime();
      active.offDeadline = null;
      evaluate(active);
      log("info", active.enabled ? "Detection resumed" : "Detection paused");
    }),
  );
  disposers.push(
    api.onDeviceEvent((ev) => {
      if (active && noteMirror(active, ev)) evaluate(active);
    }),
  );
  disposers.push(
    api.onDeviceSnapshot((devices) => {
      if (!active || !Array.isArray(devices)) return;
      for (const d of devices) noteMirror(active, d);
      log("info", `Mirrored ${devices.length} devices from the hub snapshot`);
      evaluate(active);
    }),
  );
  disposers.push(
    api.onAction((action) => {
      if (action === "discover") {
        const state = active;
        if (!state) return { candidates: [], message: "Plugin is not running." };
        const candidates = plugCandidates(state);
        return candidates.length
          ? { candidates }
          : { candidates: [], message: "No power-reporting plugs found yet. Check the hub's device list." };
      }
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      const state = active;
      if (!state) return { ok: false, message: "Plugin is not running." };
      if (!state.cfg.sourceId) {
        return { ok: false, message: "Choose the smart plug that powers the appliance first." };
      }
      const entry = state.mirror.get(state.cfg.sourceId);
      if (!entry) {
        return { ok: false, message: `Waiting for ${state.cfg.sourceId} to appear in the device list.` };
      }
      const watts = wattsFrom(entry);
      if (watts === null) {
        return { ok: false, message: `${entry.name || entry.id} does not report power yet.` };
      }
      return {
        ok: true,
        message: `Watching ${entry.name || entry.id}: ${round(watts, 1)} W now; a cycle starts above ${state.cfg.onThreshold} W.`,
      };
    }),
  );

  api.subscribeDeviceEvents();
  evaluate(active);

  active.timer = setInterval(() => {
    if (active) {
      try {
        evaluate(active);
      } catch (err) {
        log("warn", `Evaluation failed: ${err.message}`);
      }
    }
  }, cfg.intervalMs);
  active.timer.unref();
}

function setConfig(config) {
  const api = active && active.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (active) {
    if (active.timer) clearInterval(active.timer);
    active.timer = null;
    active = null;
  }
  while (disposers.length) disposers.pop()();
  log = null;
}

// Test seams; the hub never calls these.
function __tick() {
  evaluate(active);
}
function __setNow(fn) {
  clockOverride = fn;
  if (active) active.lastAt = now().getTime();
}
function __timerActive() {
  return Boolean(active && active.timer);
}

module.exports = { start, setConfig, stop, __tick, __setNow, __timerActive };
