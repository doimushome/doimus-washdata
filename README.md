# doimus-washdata

Appliance cycles from a smart plug's power reading. Runs locally on your hub:
no account, no cloud, no commands to your devices.

## What it does

This is a read-only **processor**. It subscribes to the hub's device graph,
mirrors the plug you select, and watches its `power` state. When power stays
above your threshold a cycle is `running`; after power has stayed below it
for the configured end delay the cycle is `finished`. Active time and
`power × elapsed time` are accumulated for that cycle and priced with your
tariff. A brief pause (for example a rinse hold) does not end the cycle.

One virtual sensor, **Wash Data**, is published with these state keys:

- `on` — the card's switch pauses or resumes detection
- `phase` — `idle`, `running` or `finished`
- `progress` — percentage of the learned cycle duration (0 until one cycle is learned)
- `elapsed_minutes`, `remaining_minutes` — cycle time and rough time left
- `cycle_energy_kwh`, `cycle_cost` — energy and cost for the current or last cycle
- `source_power_w` — the plug's last reported power

The card's `metadata.subtitle` is a plain sentence such as
"Washing machine running — 23 min left", "Washing machine idle — waiting for a cycle"
or "Washing machine finished — 42 min, 0.83 kWh". Automations can trigger on
any of its state keys. The plugin never calls `setDeviceValue`: it only reads.

## Setup

1. Install the plugin. The app runs the plugin's connection check when you save
   the setup form and shows the result before closing it.
2. Tap **Scan** next to **Smart plug** and pick the plug from your hub. If it is
   not listed yet, wait until the plug reports a power reading. The card stays
   off until a plug is chosen, so it never claims to be watching nothing.
3. Set **Running threshold (W)** above the appliance's idle draw but below its
   running draw (50 W is a reasonable start for a washing machine).
4. Set **Price per kWh** in your own currency.
5. Under **Advanced**, adjust **End delay** (how long a low reading must last
   before the cycle ends) and **Check interval** if needed.

The switch on the Wash Data card pauses detection without removing the device.
Configuration changes restart the plugin with the new settings.

## Permissions

Declares `devices:read` (subscribe to the device mirror) and `devices:virtual`
(publish the status card) only. There is no `devices:write` permission and no
hardware or cloud integration of its own.

## v1 limits

- One appliance, identified by one source device id. No discovery, groups or
  multiple profiles; there is no profile library, ML or community store.
- The only learning is the duration of the **last completed cycle**, held in
  **memory only**. It resets to zero on a plugin or hub restart, and so do
  cycle elapsed time, energy and cost. No state file is written under
  `DOIMUS_DATA`; the hub's own energy history for the plug remains authoritative.
- Time left is a simple comparison with that last duration. It ignores program,
  load, temperature and interruptions; progress stays at 0 for the first cycle.
- Energy is integrated from sampled `power` readings with a fixed interval, so
  accuracy depends on how often the plug reports. Cost is one price multiplied
  by cycle kWh: no tariff schedule, currency conversion or billing history.
- If the plug stops reporting power, or reports a value that never crosses the
  threshold, no cycle is detected. Best-effort estimation only.

## Electrical safety

This plugin is an estimator, **not** a safety or control device. A washing
machine, dryer, dishwasher or kettle can draw far more than a small smart plug
is rated for. Use only a plug and outlet correctly rated for the appliance's
running and starting current, fitted and used according to local electrical
code; an under-rated or poorly fitted plug can overheat and cause a fire.
Do not rely on this plugin to switch power off or to detect faults. If in
doubt, have the socket and plug checked by a qualified electrician.

## Development

```bash
npm test              # node:test with a mocked hub API, no hardware needed
node --check index.js
```

## Credits

Inspired by HACS WashData ([github.com/3dg1luk43/ha_washdata](https://github.com/3dg1luk43/ha_washdata), AGPL-3.0).
Clean-room implementation; no upstream code was copied. See [NOTICE](NOTICE).

## License

MIT — see [LICENSE.md](LICENSE.md).
