import { Characteristics } from '../../Platform';
import { Command } from 'overkiz-client';
import HeatingSystem from '../HeatingSystem';

export default class AtlanticPassAPCHeatingAndCoolingZone extends HeatingSystem {
    protected THERMOSTAT_CHARACTERISTICS = ['prog'];
    protected MIN_TEMP = 16;
    protected MAX_TEMP = 30;
    protected IGNORE_TEMPERATURE_WHEN_OFF = true;
    // The season (heating or cooling) is chosen by the zone control, never per
    // zone: on a zone, Heat and Cool both mean "on, in the season of the heat
    // pump", and the tile then shows the real season. The set is the same for
    // every zone and never changes: it used to be narrowed to OFF + the season
    // while the zone was on, but HomeKit keeps the narrowed set it has read, so
    // two zones in the same state offered different modes.
    protected TARGET_MODES = [
        Characteristics.TargetHeatingCoolingState.OFF,
        Characteristics.TargetHeatingCoolingState.HEAT,
        Characteristics.TargetHeatingCoolingState.COOL,
    ];

    private warnedHeatingCoolingFallback = false;

    protected applyConfig(config) {
        super.applyConfig(config);
    }

    protected getTargetStateCommands(value): Command | Array<Command> {
        const heatingCooling = this.getHeatingCooling();
        const commands: Array<Command> = [];
        switch (value) {
            case Characteristics.TargetHeatingCoolingState.AUTO:
            case Characteristics.TargetHeatingCoolingState.HEAT:
            case Characteristics.TargetHeatingCoolingState.COOL:
                commands.push(new Command('set' + heatingCooling + 'OnOffState', 'on'));
                commands.push(new Command('setPassAPC' + heatingCooling + 'Mode', this.prog?.value ? 'internalScheduling' : 'manu'));
                break;

            case Characteristics.TargetHeatingCoolingState.OFF:
                commands.push(new Command('set' + heatingCooling + 'OnOffState', 'off'));
                break;
        }

        return commands;
    }

    protected getTargetTemperatureCommands(value): Command | Array<Command> {
        const heatingCooling = this.getHeatingCooling();
        if (this.prog?.value) {
            if (this.device.hasCommand('setDerogatedTargetTemperature')) {
                // AtlanticPassAPCHeatPump
                return [
                    new Command('setDerogatedTargetTemperature', value),
                    new Command('setDerogationTime', this.derogationDuration),
                    new Command('setDerogationOnOffState', 'on'),
                ];
            } else {
                const profile = this.getProfile();
                return new Command(`set${profile}${heatingCooling}TargetTemperature`, value);
            }
        } else {
            if (this.device.hasCommand(`set${heatingCooling}TargetTemperature`)) {
                // AtlanticPassAPCZoneControl
                return new Command(`set${heatingCooling}TargetTemperature`, value);
            } else {
                // AtlanticPassAPCHeatPump
                return new Command(`setComfort${heatingCooling}TargetTemperature`, value);
            }
        }
    }

    protected registerMainService() {
        const service = super.registerMainService();
        this.targetTemperature?.onGet(() => {
            const temp = this.readTargetTemperature();
            if (temp !== undefined && temp >= this.MIN_TEMP) {
                return temp;
            }
            return this.lastConfirmedTemperature ?? this.MIN_TEMP;
        });
        return service;
    }

    protected onStateChanged(name, value) {
        switch (name) {
            case 'core:TemperatureState':
                this.onTemperatureUpdate(value);
                // The room warming up or cooling down changes whether the zone
                // is heating: HomeKit colors the tile from the current state.
                this.updateCurrentState();
                break;
            case 'core:TargetTemperatureState':
                if (value >= this.MIN_TEMP) {
                    this.lastConfirmedTemperature = value;
                    this.targetTemperature?.updateValue(value);
                }
                this.updateCurrentState();
                break;
            case 'core:CoolingTargetTemperatureState':
            case 'core:HeatingTargetTemperatureState':
                this.postpone(this.computeStates);
                break;
            case 'core:HeatingOnOffState':
            case 'core:CoolingOnOffState':
            case 'io:PassAPCHeatingModeState':
            case 'io:PassAPCCoolingModeState':
            case 'io:PassAPCHeatingProfileState':
            case 'io:PassAPCCoolingProfileState':
                this.postpone(this.computeStates);
                break;
            default:
                super.onStateChanged(name, value);
                break;
        }
    }

    protected computeStates() {
        let targetState;
        let targetTemperature;
        const heatingCooling = this.getHeatingCooling();

        // Report HEAT/COOL (not AUTO) so HomeKit shows a meaningful label
        // ("Chauffer"/"Refroidir").
        const activeMode = heatingCooling === 'Cooling'
            ? Characteristics.TargetHeatingCoolingState.COOL
            : Characteristics.TargetHeatingCoolingState.HEAT;

        if (this.device.get(`core:${heatingCooling}OnOffState`) === 'off') {
            targetState = Characteristics.TargetHeatingCoolingState.OFF;
        } else {
            targetTemperature = this.readTargetTemperature();
            targetState = activeMode;
        }

        if (this.device.get(`io:PassAPC${heatingCooling}ModeState`) === 'internalScheduling') {
            this.prog?.updateValue(true);
        } else {
            this.prog?.updateValue(false);
        }

        if (this.targetState !== undefined && targetState !== undefined && this.isIdle) {
            this.targetState.updateValue(targetState);
        }

        if (this.targetTemperature !== undefined && targetTemperature >= this.MIN_TEMP && this.isIdle) {
            this.lastConfirmedTemperature = targetTemperature;
            this.targetTemperature.updateValue(targetTemperature);
        }

        // After the setpoint above, so the color compares against the value shown.
        this.updateCurrentState();
    }

    /**
     * Whether the zone is heating (or cooling) right now. HomeKit colors the
     * tile from this value alone: orange for HEAT, blue for COOL, plain for OFF.
     *
     * The zone exposes no state telling whether it is really running, so this is
     * read from the room temperature against the setpoint shown on the tile: a
     * zone that is on heats while the room is below its setpoint, and is idle
     * once it reaches it. Recomputed whenever the temperature, the setpoint or
     * the on/off state changes. Before, it was only recomputed on a setpoint or
     * mode change, so a zone that had been heating stayed orange as the room
     * warmed past its setpoint.
     */
    protected updateCurrentState() {
        if (!this.currentState) {
            return;
        }
        const C = Characteristics.CurrentHeatingCoolingState;
        const mode = this.getHeatingCooling();
        if (this.device.get(`core:${mode}OnOffState`) === 'off') {
            this.currentState.updateValue(C.OFF);
            return;
        }
        const running = mode === 'Cooling' ? C.COOL : C.HEAT;
        const shown = Number(this.targetTemperature?.value);
        const target = shown >= this.MIN_TEMP ? shown : this.readTargetTemperature();
        const current = Number(this.currentTemperature?.value);
        // No room temperature yet (0 is the HomeKit default, never a real room
        // reading for a zone that is on) or no setpoint: the zone is on, show it running.
        if (!current || target === undefined || Number.isNaN(target)) {
            this.currentState.updateValue(running);
            return;
        }
        const active = mode === 'Cooling' ? current > target : current < target;
        this.currentState.updateValue(active ? running : C.OFF);
    }

    /**
     * After a command that did not go through, show the mode the zone is really
     * in, read from its on/off state. The current state can't stand for it here:
     * it is OFF while a running zone has reached its setpoint. Not gated on
     * isIdle like computeStates: the failed command is the one HomeKit is showing.
     */
    protected restoreTargetState() {
        const heatingCooling = this.getHeatingCooling();
        const C = Characteristics.TargetHeatingCoolingState;
        if (this.device.get(`core:${heatingCooling}OnOffState`) === 'off') {
            this.targetState?.updateValue(C.OFF);
        } else {
            this.targetState?.updateValue(heatingCooling === 'Cooling' ? C.COOL : C.HEAT);
        }
    }

    protected readTargetTemperature(): number | undefined {
        const heatingCooling = this.getHeatingCooling();
        const temp = this.device.get(`core:${heatingCooling}TargetTemperatureState`)
                  || this.device.get('core:TargetTemperatureState');
        return temp === undefined || temp === null ? undefined : Number(temp);
    }

    // setTargetTemperature is inherited from HeatingSystem: it already reverts to
    // lastConfirmedTemperature on failure, so no override is needed here.

    /**
     * Helpers
     */

    /**
     * Reliable heat-vs-cool season, or undefined when it cannot be trusted.
     *
     * A reversible heat pump's season is chosen by the main controller, never per
     * zone. We only report a mode when it comes from a trustworthy source — the
     * parent controller's operating mode, an unambiguous on/off state on the zone,
     * or a device that physically exposes only one of the two commands. When the
     * source is ambiguous we return undefined so callers don't guess: getHeatingCooling()
     * falls back to Heating for command routing.
     */
    private getOperatingMode(): 'Heating' | 'Cooling' | undefined {
        // Preferred source: the parent zone-control operating mode.
        const operatingMode = this.device.parent?.get('io:PassAPCOperatingModeState');
        // The dehumidifier mode runs the heat pump on its cooling cycle, so the
        // zones follow their cooling states and set points.
        if (operatingMode === 'cooling' || operatingMode === 'drying') {
            return 'Cooling';
        }
        if (operatingMode === 'heating') {
            return 'Heating';
        }

        // Parent state often unavailable (parent not mapped / not yet loaded).
        // Infer from this zone's own on/off states before giving up.
        const coolingOn = this.device.get('core:CoolingOnOffState') === 'on';
        const heatingOn = this.device.get('core:HeatingOnOffState') === 'on';
        if (coolingOn && !heatingOn) {
            return 'Cooling';
        }
        if (heatingOn && !coolingOn) {
            return 'Heating';
        }

        // Last resort: a device that physically exposes only one of the commands.
        const canCool = this.device.hasCommand('setCoolingOnOffState');
        const canHeat = this.device.hasCommand('setHeatingOnOffState');
        if (canCool && !canHeat) {
            return 'Cooling';
        }
        if (canHeat && !canCool) {
            return 'Heating';
        }

        // Genuinely ambiguous: let the caller decide what to do.
        return undefined;
    }

    private getHeatingCooling(): 'Heating' | 'Cooling' {
        const mode = this.getOperatingMode();
        if (mode) {
            return mode;
        }
        if (!this.warnedHeatingCoolingFallback) {
            this.warnedHeatingCoolingFallback = true;
            this.warn('getHeatingCooling: operating mode is unknown and zone states are ambiguous, defaulting to Heating');
        }
        return 'Heating';
    }

    private getProfile() {
        const heatingCooling = this.getHeatingCooling();
        const eco = this.device.getNumber(`core:Eco${heatingCooling}TargetTemperatureState`);
        const target = this.device.getNumber('core:TargetTemperatureState');
        // Compare with tolerance: these are floating-point temperatures and exact
        // equality is unreliable.
        return Math.abs(eco - target) < 0.5 ? 'Eco' : 'Comfort';
    }

}
