# Changelog

Changes of `homebridge-tahoma-mk`, the fork of
[dubocr/homebridge-tahoma](https://github.com/dubocr/homebridge-tahoma). The
history of the versions before the fork is in the upstream repository.

## 1.2.0

- Heat pump water heaters of the CETHI V4 family show more of what the box
  reports:
  - The tile is orange while the water heater really heats. Its two energy
    counters (`io:PowerHeatPumpState` for the heat pump,
    `io:PowerHeatElectricalState` for the heating element, in Wh) move about
    every 10 minutes while it runs; the tile goes back to idle 20 minutes
    after the last increase. Before, it was orange whenever the water was below
    the setpoint, even while the water heater waited for its time slot.
  - The power drawn (Eve "Current Consumption", in W) comes from the increase
    of these counters, e.g. about 400 W while the heat pump runs, and 0 W when
    it stops.
  - The hot water produced since installation, in litres at 40 °C
    (`core:V40WaterVolumeEstimationState`), is a new "Hot Water Produced"
    characteristic, shown by apps that display custom characteristics (Eve,
    Controller for HomeKit). The Home app does not show it.
  - On Homebridge 2 with Matter turned on for the bridge, the power and the
    energy are also published as a Matter outlet ("<name> Energy"), the only
    way for the Home app to show them: live watts on the tile and the energy
    in the Energy view (iOS 27). The outlet can not be switched; it is on
    while the water heater heats. Without Matter nothing changes, and the
    Matter library is not even loaded. Matter adds about 150 MB of memory to
    Homebridge.

## 1.1.0

- A heating command that the box only queues (the cloud ends it with
  `QUEUED_GATEWAY_SIDE`, as for nearly every "on" of an Atlantic PassAPC zone)
  no longer makes the tile go back to the old state while the box waits: the
  tile keeps the requested value until the device reports it, at most 2
  minutes (`queued by the box, waiting for the device`, then `applied by the
  device after 52.0s`). Before, a zone just turned on showed Off for about a
  minute.
- If the device still does not have it after 2 minutes, the command is sent
  once more (`not applied by the device after 120.0s, sending again`). If that one
  is not applied either, the tile shows the real state again.
- A newer command replaces a queued one of the same kind: turning a zone off
  while its "on" is queued does not send the "on" again.
- Atlantic / Thermor heat pump water heaters of the CETHI V4 family
  (`AtlanticDomesticHotWaterProductionV2_CETHI_V4_IOComponent`) get their own
  mapper. The generic one sent commands this model does not have, so Off and
  Boost failed, and the tile showed Off while the water heater was in Auto.
  - Auto and Manual are the modes of the manufacturer app; Off is the away
    mode.
  - The Boost switch starts a boost (7 days, as the manufacturer app does) and
    stops it.
  - The setpoint is sent with `setTargetTemperature` (50 to 62 °C).
  - The tile is orange during a boost, or while the water is below the
    setpoint when the device reports one. Its power states are counters, not
    the current power, and are no longer used for that.
  - Its energy meter (`DHWCumulatedElectricalEnergyConsumptionIOSystemDeviceSensor`)
    is now attached to the water heater, like the meters of other Atlantic
    devices: the total electrical energy is shown in kWh on the thermostat
    with the Eve "Total Consumption" characteristic (Eve app). The meter is no
    longer a device of its own, so an `exclude` entry for it can be removed.
- The device descriptions of 1.0.36 are also printed with the Homebridge debug
  mode (`-D`), not only with the `debug` option of the plugin.

## 1.0.36

- With `debug` enabled, every device found on the account is now described in
  the log at startup, excluded devices included: its model
  (`uiClass > widgetName > controllableName`), its commands and each state
  with its current value. This shows what a hidden device offers (for example
  the energy or hot water states of a water heater) before deciding to expose
  it.

## 1.0.35

- The switches of an accessory now carry their own name in the Home app
  (`ConfiguredName`): the mode switches of the Atlantic PassAPC zone control
  all showed the name of the accessory instead of Heating, Cooling, Auto and
  Dehumidification. A name given in the Home app is kept.

## 1.0.34

- The Atlantic PassAPC zone control (the mode selector of the heat pump) is
  now exposed as one switch per mode: Heating, Cooling, Auto and
  Dehumidification. The switches work as radio buttons: turning one on
  selects its mode and turns the others off, turning the active one off stops
  the system. It used to be a thermostat with a dial that meant nothing (this
  device has no temperature sensor and no setpoint: 0° and 10° were shown)
  and no room for the dehumidification mode, which was a separate switch.
  The dehumidification switch keeps its identity in HomeKit; the thermostat
  is removed, so scenes or automations that used it must use the switches.
- Every Atlantic PassAPC heating and cooling zone now offers the same modes,
  Off, Heat and Cool, whatever its state. The list used to shrink to Off and
  the current season while a zone was on, and HomeKit kept that shorter list,
  so two zones in the same state offered different modes. The season is still
  chosen by the zone control only: on a zone, Heat and Cool both turn it on in
  the season of the heat pump, and the tile then shows the real season.

## 1.0.33

- A heating command still waiting for the previous one and replaced by a newer
  value now says so (`Target temperature 21°C: skipped, replaced by Target
  temperature 19°C`) instead of disappearing from the log.
- A setpoint waiting for the previous command is not sent when the device
  already reports that value, e.g. 19 → 21 → 19 while 19 was being sent: one
  execution of about 5 seconds less.
- "not retried, replaced by a newer command" and "retry dropped" are logged as
  warnings, on the same output as the failure they follow, so the Homebridge
  UI can no longer show them before it.

## 1.0.32

- Use generic names in the changelog, the code comments and the tests: the
  examples now refer to a generic zone instead of a real installation. No
  change in behavior.

## 1.0.31

- Readable log lines for heating commands. Each line names the action and its
  value instead of the raw command name, and every outcome repeats that value,
  so two results in a row can no longer be confused:

  ```
  [Office A] Target temperature 17.5°C: sending
  [Office A] Target temperature 17.5°C: failed in 4.8s, device unavailable (DEVICE_DEFECT)
  [Office A] Target temperature 17.5°C: retry 1/5 in 1s
  [Office A] Target temperature 17.5°C: sending (retry 1/5)
  [Office A] Target temperature 17°C: waiting for the previous command to finish
  [Office A] Target temperature 17.5°C: done in 24.1s, the device confirms 17.5°C
  [Office A] Target temperature 17°C: sending
  [Office A] Target temperature 17°C: done in 5.2s, the device confirms 17°C
  [Office A] Heating off: sending
  [Office A] Heating off: done in 6.0s
  ```

- The "sending" line is logged when the command really goes out. Before, the
  command was logged as soon as HomeKit wrote it, even when it then waited for
  the previous command of the device to finish (one command at a time since
  1.0.29), so the log looked as if two commands ran at once.
- A completed setpoint shows the setpoint the device reports. When the device
  reports another value, a warning says so.
- Failure codes are explained, with the code in parentheses
  (`device unavailable (DEVICE_DEFECT)`), and each line gives how long the
  device took.
- The raw command names (`setHeatingTargetTemperature[17.5]`) are still in the
  debug log.

## 1.0.30

- The tile of an Atlantic PassAPC zone is orange only while the zone is
  heating (blue while cooling). HomeKit colors the tile from the current
  heating state, which the plugin derives from the room temperature and the
  setpoint, since the zone does not report whether it is running. It was only
  recomputed when the setpoint or the mode changed, so a zone that had been
  heating stayed orange as the room warmed past its setpoint (for example: zone on,
  setpoint 17, 18.5 in the room). It is now also
  recomputed when the room temperature changes, and when the setpoint is
  reported as `core:TargetTemperatureState`.
- The zone counts as heating while the room is below its setpoint, and idle as
  soon as it reaches it. Before, it stayed orange up to half a degree above
  the setpoint. Values reported as text are compared as numbers.
- An execution the cloud closes on a state other than `COMPLETED` or `FAILED`
  is now logged, so a command no longer seems to end with no outcome.

## 1.0.29

- A setpoint chosen in several quick steps is sent once, with the last value.
  HomeKit writes each value right away, so choosing 19 then 18.5 a second
  later sent two commands to the same zone, which made the device answer
  `DEVICE_DEFECT`. The plugin now waits 1.5 seconds after the last change
  (0.5 second before), and only sends that value.
- A heating device gets one command at a time. A command written while the
  previous one of the same device is still running waits until it ends (30
  seconds at most), and a value written during that wait replaces the waiting
  one. Before, both went out together and both failed (for example a retry
  of 20.5 and a new 18.5 sent in the same second, both `DEVICE_DEFECT`, then
  18.5 retried for almost a minute).
- A retry of an old setpoint stops as soon as a new value is written in
  HomeKit, and no longer when that new value is sent at the end of the 1.5
  seconds: a retry due in between went out with the old value.
- A setpoint that times out (`TIMED_OUT`) is checked: the plugin reads the
  setpoint the device really has and sends the value once more if it is not
  the one asked. If it is, nothing is sent. Before, only HomeKit was updated,
  and a setpoint that was lost stayed lost.
- Event polling no longer stays stopped for minutes after a network outage.
  overkiz-client doubles its wait after each polling error with no limit: after
  4 DNS errors (`EAI_AGAIN`) and a `401`, it waited 160 seconds, and the
  commands sent right after the outage never got their result and ended
  `TIMED_OUT`. The wait is now capped at 60 seconds,
  there is none after a `401` (the plugin logs in again at once), and a
  command sent during the wait ends it. Commands already waited for the new
  login before being sent; this has not changed.
- Two values debounced on the same accessory (for example the position and
  the slats angle of a venetian blind) no longer cancel each other: each has
  its own delay.

## 1.0.28

- Fix the update failing with `The patches for overkiz-client have changed`
  (seen when installing 1.0.27 over 1.0.26). The fixes to overkiz-client (new
  login on `429 QUOTA_EXCEEDED` and on `502`/`503`/`504`) were applied at
  install time with patch-package, which refuses to apply a changed patch to
  a library that npm did not download again. They are now applied when the
  plugin loads, so an update can no longer fail this way. patch-package is no
  longer a dependency. No change in behavior.

## 1.0.27

- When the cloud answers a gateway error (`Error 502`, 503 or 504), the plugin
  logs in again and sends the request once more. The cloud ties a login
  session to one of its servers: when that server goes down, every request of
  the session gets a 502, for hours, until a new login (which restarting the
  plugin did). In one case every command failed with `Error 502` for about
  six hours, until the plugin was restarted. The new
  login happens at most once a minute, so that a real cloud outage does not
  turn into a series of logins. Event polling does not log in again by itself,
  but the next command or periodic refresh does.

## 1.0.26

- A command the cloud answers with a gateway error (`Error 502`, 503 or 504)
  or a dropped connection is sent again, after 0.5, 1 and 2 seconds. Before,
  the command was lost at the first error: switching an Atlantic PassAPC zone
  on (`setHeatingOnOffState` + `setPassAPCHeatingMode`) failed with
  `Error 502` / `-70402` and the heating stayed off.
- HomeKit no longer shows a mode the device is not in when a command does not
  go through. When the command fails within 2.5 seconds, HomeKit gets the
  error and keeps the previous mode on the tile; when it fails later, the
  tile goes back to the real mode. On PassAPC zones the real mode is read from
  the zone on/off state. A setpoint or a switch whose command never started
  goes back to its previous value too.

## 1.0.25

- Heating commands that fail with `PEER_DOWN` (the box could not reach the
  device) or `TIME_OUT_ON_TRANSMITTED_COMMAND` (sent but never acknowledged,
  often while the Somfy cloud connection is unstable) are retried
  automatically, like `DATA_TRANSPORT_SERVICE_ERROR` and `DEVICE_DEFECT`:
  after 1, 2, 4, 8 and 16 seconds, at most 5 times. Before, the command was
  dropped and HomeKit went back to the old state.
- A retry no longer sends an old value after a newer command. When a mode or
  setpoint command failed and was waiting to be retried, choosing another value
  in the meantime still sent the old one at the end of the wait, which
  overwrote the new choice (for example an Off that came back after an On). A
  retry now stops as soon as a newer command of the same kind (mode, or
  setpoint) exists, and the failure of a replaced command no longer puts
  HomeKit back to the old value.
- After a command times out (`TIMED_OUT`: no confirmation within 2 minutes,
  usually because the connection to the Somfy cloud was lost), the plugin reads
  the real states back from the cloud and shows them in HomeKit. Before,
  HomeKit kept the requested value, confirmed or not, until the next periodic
  refresh (30 minutes by default). The read is skipped while another command
  of the same device is running, and one read serves all the devices that time
  out together. This applies to every kind of device, not only heating.

## 1.0.24

- Lock `follow-redirects` 1.16.2, which fixes an advisory where custom
  credential headers could follow a cross-origin redirect (GHSA-mrwp-f3q8-3g9p).
  Update `vitest` and `@vitest/coverage-v8` to 4.1.12, and refresh the other
  development dependencies within their ranges (development only). `npm audit`
  no longer reports any high issue. No change in behavior.

## 1.0.23

- Atlantic PassAPC zones no longer send a temperature to the box while the mode
  is Off. A HomeKit scene or automation that turns a zone off also stores a
  temperature, the one the tile showed when it was created, and writes it right
  after the Off: it overwrote the setpoint of the zone (for example 19 became
  23) each time. The thermostat shows the real setpoint again.

## 1.0.22

- Atlantic PassAPC zones follow their cooling states while the zone control is
  in dehumidifier mode, instead of logging "getHeatingCooling: operating mode is
  unknown" and defaulting to heating.

## 1.0.21

- Atlantic PassAPC zone control: the dehumidifier mode no longer shows as Heat
  in HomeKit. The thermostat shows Off and a new "Déshumidificateur" switch is
  on; the switch also turns the dehumidifier mode on and off. An `auto`
  operating mode is shown as Auto.

## 1.0.20

First version on npm since 1.0.18. It brings the changes of 1.0.19, taken from
upstream [dubocr/homebridge-tahoma](https://github.com/dubocr/homebridge-tahoma)
2.2.62 to 2.2.64:

- Air quality sensors show their air quality from `core:AirQualityState`, and
  report whether they are active, in fault or low on battery. The
  `enocean:EnOceanHumidityComfortSensor` is no longer exposed.
- Water heaters accept a minimum target temperature of 40 °C instead of 45 °C.
- Remove the duplicate "Flexom (Bouygues)" entry from the service list of the
  settings.
- Update `overkiz-client` to 1.0.23: the local API finds the gateway on the
  network again, and its dependencies `axios` and `uuid` get their security
  fixes. Update `moment` to 2.31.0 for its security fix.
- Describe the current way to activate the developer mode for the local API,
  from the TaHoma By Somfy app.
- Declare Homebridge 2 support.

## 1.0.19

Changes taken from upstream
[dubocr/homebridge-tahoma](https://github.com/dubocr/homebridge-tahoma) 2.2.62
to 2.2.64:

- Air quality sensors show their air quality from `core:AirQualityState`, and
  report whether they are active, in fault or low on battery. The
  `enocean:EnOceanHumidityComfortSensor` is no longer exposed.
- Water heaters accept a minimum target temperature of 40 °C instead of 45 °C.
- Remove the duplicate "Flexom (Bouygues)" entry from the service list of the
  settings.
- Update `overkiz-client` to 1.0.23: the local API finds the gateway on the
  network again, and its dependencies `axios` and `uuid` get their security
  fixes. Update `moment` to 2.31.0 for its security fix.
- Describe the current way to activate the developer mode for the local API,
  from the TaHoma By Somfy app.
- Declare Homebridge 2 support.

Not published on npm.

## 1.0.18

First version on npm since 1.0.15. It brings the fix of 1.0.16:

- Log in again and retry once when TaHoma answers `429 QUOTA_EXCEEDED`, as
  already done for a `401`. Somfy's quota seems tied to the login session, so a
  new session clears the block instead of failing every call until the next
  scheduled attempt.

## 1.0.17

- No code change since 1.0.16. Not published on npm.

## 1.0.16

- Log in again and retry once when TaHoma answers `429 QUOTA_EXCEEDED`, as
  already done for a `401`. Somfy's quota seems tied to the login session, so a
  new session clears the block instead of failing every call until the next
  scheduled attempt. Not published on npm.

## 1.0.15

First version on npm since 1.0.13. It brings the changes of 1.0.14:

- Refresh the state of every device once at startup, so a change made outside
  HomeKit (for example a setpoint set on a heat pump's physical remote) shows
  up after a restart. Skipped when `refreshPeriod` is `0`.
- Warn at startup when `refreshPeriod` is `0`, because changes made outside
  HomeKit may then never reach it.

## 1.0.14

- Refresh the state of every device once at startup, so a change made outside
  HomeKit (for example a setpoint set on a heat pump's physical remote) shows
  up after a restart. Skipped when `refreshPeriod` is `0`.
- Warn at startup when `refreshPeriod` is `0`, because changes made outside
  HomeKit may then never reach it.
- Rebrand the README for the fork.

## 1.0.13

- Revert the change of 1.0.12.

## 1.0.12

- Show the real season right away when a heat pump zone is turned on from off,
  instead of briefly showing heating.

## 1.0.11

- Fix `refreshPeriod: 0`: the periodic full-state refresh was firing constantly
  and exhausting Somfy's quota instead of being disabled.

## 1.0.10

- Keep the full list of modes on a heat pump zone that is off, so turning it on
  from the Home grid view no longer shows "No Response". The modes are narrowed
  to off plus the current season only while the zone is on.

## 1.0.9

- Offer only off plus the current season (heat or cool) on a heat pump zone
  when the season is known for sure.

## 1.0.8

- No code change.

## 1.0.7

- Allow `refreshPeriod: 0` to disable the periodic full-state refresh, which
  can trigger `429 QUOTA_EXCEEDED` errors. Devices still update through polling.
- Fix the plugin name so cached accessories are restored instead of being
  created again on every restart.

## 1.0.6

- Treat `NOT_TRANSMITTED` as a normal intermediate step of a command instead of
  a failure, and retry transient `DEVICE_DEFECT` failures.

## 1.0.5

- Accept both heat and cool on a heat pump zone, so turning on the air
  conditioning no longer shows "No Response".

## 1.0.4

- Show "Heat" or "Cool" instead of "Auto" on heat pump zones.

## 1.0.3

- Answer HomeKit right away when a heating mode is changed, instead of waiting
  for TaHoma, so a slow request no longer makes the accessory show
  "No Response".

## 1.0.2

- Retry heating commands up to 5 times on transient gateway errors.

## 1.0.1

- First version of the `homebridge-tahoma-mk` fork, with stability fixes over
  upstream: commands no longer lost when temperature and mode change together,
  more reliable state refresh and setpoints, and fixes for the Atlantic heat
  pump zones.
