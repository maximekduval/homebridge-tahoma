import { Characteristics, Services } from '../Platform';
import { Characteristic, CharacteristicValue, HAPStatus, Service } from 'homebridge';
import { Command, ExecutionState } from 'overkiz-client';
import Mapper from '../Mapper';
import { describeHeatingCommands, formatTemperature, requestedCurrentSetpoint } from '../commandLabels';
import { EcoCharacteristic, ProgCharacteristic, TotalConsumptionCharacteristic } from '../CustomCharacteristics';

export default class HeatingSystem extends Mapper {
    protected THERMOSTAT_CHARACTERISTICS: string[] = [];
    protected MIN_TEMP = 7;
    protected MAX_TEMP = 30;
    protected TARGET_MODES = [
        Characteristics.TargetHeatingCoolingState.AUTO,
        Characteristics.TargetHeatingCoolingState.OFF,
    ];

    protected currentTemperature: Characteristic | undefined;
    protected targetTemperature: Characteristic | undefined;
    protected currentState: Characteristic | undefined;
    protected targetState: Characteristic | undefined;
    protected lastConfirmedTemperature: CharacteristicValue | undefined;

    protected on: Characteristic | undefined;

    protected prog: Characteristic | undefined;
    protected eco: Characteristic | undefined;

    protected consumption: Characteristic | undefined;

    // A heating device handles one command at a time: a second one sent while
    // the first runs makes both fail (DEVICE_DEFECT, DATA_TRANSPORT_SERVICE_ERROR).
    protected SERIALIZE_EXECUTIONS = true;
    // Heating commands the box only queues are applied about a minute later:
    // HomeKit keeps the requested value meanwhile (see Mapper.holdQueued).
    protected HOLD_QUEUED_COMMANDS = true;
    // Only the last setpoint written within this delay is sent. Choosing 19
    // then 18.5 a second later sends 18.5 alone, instead of two commands that
    // collide on the device.
    protected readonly TARGET_TEMPERATURE_DEBOUNCE = 1_500;

    protected derogationDuration;
    protected comfortTemperature;
    protected ecoTemperature;

    protected applyConfig(config) {
        this.derogationDuration = config['derogationDuration'] || 1;
        this.comfortTemperature = config['comfort'] || 19;
        this.ecoTemperature = config['eco'] || 17;
    }

    protected registerMainService(): Service {
        const service = this.registerService(Services.Thermostat);
        service.setPrimaryService(true);
        service.addOptionalCharacteristic(ProgCharacteristic);
        service.addOptionalCharacteristic(EcoCharacteristic);
        this.currentTemperature = service.getCharacteristic(Characteristics.CurrentTemperature);
        this.targetTemperature = service.getCharacteristic(Characteristics.TargetTemperature);
        this.currentState = service.getCharacteristic(Characteristics.CurrentHeatingCoolingState);
        this.targetState = service.getCharacteristic(Characteristics.TargetHeatingCoolingState);

        this.currentTemperature.setProps({ minStep: 0.1 });

        this.targetState?.setProps({ validValues: this.TARGET_MODES });
        this.targetTemperature?.setProps({ minValue: this.MIN_TEMP, maxValue: this.MAX_TEMP, minStep: 0.5 });
        const temp = Number(this.targetTemperature.value);
        if (this.targetTemperature && temp < this.targetTemperature.props.minValue!) {
            this.targetTemperature.value = this.targetTemperature.props.minValue!;
        }
        if (this.targetTemperature && temp > this.targetTemperature.props.maxValue!) {
            this.targetTemperature.value = this.targetTemperature.props.maxValue!;
        }

        if (this.THERMOSTAT_CHARACTERISTICS.includes('prog')) {
            this.prog = service.getCharacteristic(ProgCharacteristic);
            this.prog.onSet((value) => {
                this.prog?.updateValue(value);
                this.sendProgCommands();
            });
        }

        if (this.THERMOSTAT_CHARACTERISTICS.includes('eco')) {
            this.eco = service.getCharacteristic(EcoCharacteristic);
            this.eco.onSet((value) => {
                this.eco?.updateValue(value);
                this.sendProgCommands();
            });
        }

        if (this.device.hasSensor('CumulativeElectricPowerConsumptionSensor')) {
            service.addOptionalCharacteristic(TotalConsumptionCharacteristic);
            this.consumption = service.getCharacteristic(TotalConsumptionCharacteristic);
        }

        // HomeKit waits at most HOMEKIT_ANSWER_DELAY for the request that starts
        // the command. If it fails within that time, the error goes back to
        // HomeKit, which keeps the previous mode on the tile. If it takes longer
        // (e.g. the Overkiz pool is full, or the cloud is being retried), onSet
        // returns so that HomeKit does not time out and show "No Response" for
        // the whole accessory; a later failure puts the real mode back on the
        // tile (see setTargetState).
        this.targetState?.onSet((value) => this.answerHomeKit(this.setTargetState(value), this.describeTargetState(value)));
        this.targetTemperature?.onSet((value) => this.onTargetTemperatureWrite(value));
        return service;
    }

    protected registerSwitchService(subtype?: string): Service {
        const service = this.registerService(Services.Switch, subtype);
        this.on = service.getCharacteristic(Characteristics.On);

        this.on?.onSet((value) => {
            this.setOn(value).catch(e => this.error('setOn failed:', e));
        });
        return service;
    }

    protected getTargetStateCommands(value): Command | Array<Command> | undefined {
        switch (value) {
            case Characteristics.TargetHeatingCoolingState.AUTO:
                return new Command('auto');
            case Characteristics.TargetHeatingCoolingState.HEAT:
                return new Command('heat');
            case Characteristics.TargetHeatingCoolingState.COOL:
                return new Command('cool');
            case Characteristics.TargetHeatingCoolingState.OFF:
                return new Command('off');
            default:
                return new Command('auto');
        }
    }

    protected readonly MAX_COMMAND_RETRIES = 5;

    // Failure types that are transient (gateway/transport glitch, or a device
    // that is momentarily not ready) and worth retrying with backoff.
    //
    // DEVICE_DEFECT is included because it is the failure an Atlantic PAC reports
    // when a command lands while the unit is still coming online — e.g. asking
    // for a target temperature (or even the on/off itself) right after switching
    // a cold/off zone on. The backoff (1→2→4→8→16s) gives the unit time to
    // finish starting; if it is genuinely defective we still give up after
    // MAX_COMMAND_RETRIES and revert the UI cleanly.
    //
    // PEER_DOWN (the box could not reach the device) and
    // TIME_OUT_ON_TRANSMITTED_COMMAND (the command was sent but never
    // acknowledged, typically while the Somfy cloud connection is flapping) are
    // included for the same reason. Every command sent from here (mode, on/off,
    // setpoint) just sets a value, so sending it twice is harmless.
    protected isRetryable(failureType?: string): boolean {
        return failureType === 'DATA_TRANSPORT_SERVICE_ERROR' ||
               failureType === 'DATA_TRANSPORT_SERVICE_ABORTED_BY_RECIPIENT' ||
               failureType === 'DEVICE_DEFECT' ||
               failureType === 'PEER_DOWN' ||
               failureType === 'TIME_OUT_ON_TRANSMITTED_COMMAND';
    }

    // Each new command of a kind (mode / setpoint) takes the next number, and a
    // retry keeps the number of the command it repeats. A retry, or the failure of
    // a command, whose number is no longer the latest has been replaced by a newer
    // command: it must neither send its old value again after the newer one, nor
    // revert the UI over it.
    private targetStateCommandId = 0;
    private targetTemperatureCommandId = 0;

    // How long onSet waits for the request that starts a command before it
    // answers HomeKit anyway. Below the 3 s after which homebridge warns that the
    // plugin slows it down.
    protected readonly HOMEKIT_ANSWER_DELAY = 2_500;

    /**
     * Answer HomeKit with the outcome of a command that started within
     * HOMEKIT_ANSWER_DELAY: throws a HapStatusError when it failed in that time,
     * so that HomeKit shows the failure and keeps the previous value. A command
     * still pending after that delay is answered as accepted; its failure is
     * then only logged, the setter having already put the real value back.
     */
    protected async answerHomeKit(command: Promise<unknown>, name: string): Promise<void> {
        const pending = Symbol('pending');
        let timer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
            command.then(() => undefined, (error) => ({ error })),
            new Promise<typeof pending>((resolve) => {
                timer = setTimeout(() => resolve(pending), this.HOMEKIT_ANSWER_DELAY);
            }),
        ]);
        clearTimeout(timer);
        if (outcome === pending) {
            command.catch((error) => this.warn(`${name}: not applied (${this.describeError(error)}), HomeKit shows the real state again`));
            return;
        }
        if (outcome !== undefined) {
            this.warn(`${name}: not applied (${this.describeError(outcome.error)}), HomeKit shows the real state again`);
            throw new this.platform.api.hap.HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
    }

    private describeError(error: unknown): string {
        if (error === HAPStatus.SERVICE_COMMUNICATION_FAILURE) {
            return 'the cloud did not accept the command';
        }
        return (error as Error)?.message ?? String(error);
    }

    /**
     * Put the mode the device is really in back on the tile, after a command
     * that did not go through. By default the current state stands for it;
     * mappers that read the mode from the device states override this.
     */
    protected restoreTargetState() {
        if (this.currentState) {
            this.targetState?.updateValue(this.currentState.value);
        }
    }

    protected async setTargetState(value, attempt = 0) {
        const commandId = attempt === 0 ? ++this.targetStateCommandId : this.targetStateCommandId;
        // Note: we intentionally do not short-circuit when value equals the
        // current target state — that prevented re-issuing a command to re-sync
        // a device whose real state had drifted from HomeKit's.
        const label = this.describeTargetState(value);
        let action;
        try {
            action = await this.executeCommands(this.getTargetStateCommands(value), false, this.retryNote(attempt));
        } catch (error) {
            // The command never started (e.g. the cloud kept answering 502):
            // HomeKit must not keep showing a mode the device is not in.
            if (commandId === this.targetStateCommandId) {
                this.restoreTargetState();
            }
            throw error;
        }
        action.on('update', (state, event) => {
            const superseded = commandId !== this.targetStateCommandId;
            switch (state) {
                case ExecutionState.COMPLETED:
                    if (this.stateless && !superseded) {
                        this.currentState?.updateValue(value);
                    }
                    break;
                case ExecutionState.FAILED:
                    if (superseded) {
                        this.warn(`${label}: not retried, replaced by a newer command`);
                    } else if (attempt < this.MAX_COMMAND_RETRIES && this.isRetryable(event?.failureType)) {
                        const delay = this.retryDelay(attempt);
                        this.warn(`${label}: retry ${attempt + 1}/${this.MAX_COMMAND_RETRIES} in ${delay / 1000}s`);
                        setTimeout(() => {
                            if (commandId !== this.targetStateCommandId) {
                                this.warn(`${label}: retry dropped, replaced by a newer command`);
                                return;
                            }
                            this.setTargetState(value, attempt + 1).catch(e => this.error(`${label}: retry failed:`, e));
                        }, delay);
                    } else {
                        this.error(`${label}: not applied${this.afterRetries(attempt)}, HomeKit shows the real mode again`);
                        this.restoreTargetState();
                    }
                    break;
            }
        });
    }

    private retryDelay(attempt: number): number {
        return Math.min(2 ** attempt * 1_000, 30_000);
    }

    private retryNote(attempt: number): string | undefined {
        return attempt > 0 ? `retry ${attempt}/${this.MAX_COMMAND_RETRIES}` : undefined;
    }

    private afterRetries(attempt: number): string {
        if (attempt === 0) {
            return '';
        }
        return attempt === 1 ? ' after 1 retry' : ` after ${attempt} retries`;
    }

    /** Label of the commands that set a mode, for the log. */
    protected describeTargetState(value): string {
        const commands = this.getTargetStateCommands(value);
        return this.describeCommands(commands === undefined ? [] : [commands].flat());
    }

    protected describeCommands(commands: ReadonlyArray<Command>): string {
        return describeHeatingCommands(commands);
    }

    /**
     * A setpoint alone, equal to the one the device reports: e.g. 19 written
     * again while 19 was being sent.
     */
    protected alreadyApplied(commands: ReadonlyArray<Command>): boolean {
        const requested = commands.length === 1 ? requestedCurrentSetpoint(commands) : undefined;
        const reported = this.readTargetTemperature();
        return requested !== undefined && reported !== undefined && this.sameTemperature(reported, requested);
    }

    // A completed setpoint whose value the device has not reported yet.
    private pendingConfirmation?: {
        label: string;
        requested: number;
        // The device reported a setpoint since the command completed.
        reported: boolean;
        timer: ReturnType<typeof setTimeout>;
    };

    // How long to wait for the device to report a setpoint that completed.
    protected readonly CONFIRMATION_DELAY = 20_000;

    /**
     * Add the setpoint the device reports to the "done" line of a setpoint,
     * or, when it has not reported it yet, log it as soon as it does.
     */
    protected completionNote(commands: ReadonlyArray<Command>): string {
        const requested = requestedCurrentSetpoint(commands);
        if (requested === undefined) {
            return '';
        }
        this.clearPendingConfirmation();
        const reported = this.readTargetTemperature();
        if (reported !== undefined && this.sameTemperature(reported, requested)) {
            return `, the device confirms ${formatTemperature(reported)}`;
        }
        const label = this.describeCommands(commands);
        this.pendingConfirmation = {
            label,
            requested,
            reported: false,
            timer: setTimeout(() => this.endConfirmationWait(), this.CONFIRMATION_DELAY),
        };
        return '';
    }

    private sameTemperature(a: number, b: number): boolean {
        return Math.abs(a - b) < 0.25;
    }

    private clearPendingConfirmation() {
        if (this.pendingConfirmation) {
            clearTimeout(this.pendingConfirmation.timer);
            this.pendingConfirmation = undefined;
        }
    }

    /**
     * No matching setpoint within CONFIRMATION_DELAY. Report a mismatch only
     * when the device did report a setpoint: no report at all says nothing
     * about the command (the state can arrive with the next refresh).
     */
    private endConfirmationWait() {
        const pending = this.pendingConfirmation;
        this.pendingConfirmation = undefined;
        if (!pending) {
            return;
        }
        const reported = this.readTargetTemperature();
        if (pending.reported && reported !== undefined) {
            this.warn(`${pending.label}: the device reports ${formatTemperature(reported)} `
                + `instead of ${formatTemperature(pending.requested)}`);
        } else {
            this.debug(`${pending.label}: the device has not reported its setpoint yet`);
        }
    }

    protected onStatesChanged(states, init = false) {
        super.onStatesChanged(states, init);
        const pending = this.pendingConfirmation;
        if (!pending || init || !states.some((state) => /TargetTemperature/.test(state.name))) {
            return;
        }
        pending.reported = true;
        const reported = this.readTargetTemperature();
        if (reported !== undefined && this.sameTemperature(reported, pending.requested)) {
            this.clearPendingConfirmation();
            this.info(`${pending.label}: the device confirms ${formatTemperature(reported)}`);
        }
    }

    protected getTargetTemperatureCommands(value): Command | Array<Command> | undefined {
        return new Command('setTargetTemperature', value);
    }

    // For zones where OFF means "switched off": drop a setpoint written while the
    // target mode is OFF. HomeKit scenes and automations store a temperature even
    // for "Off" (the one the tile showed when the action was created) and write it
    // right after the OFF, which would overwrite the zone's real setpoint.
    protected IGNORE_TEMPERATURE_WHEN_OFF = false;

    private sendTargetTemperature?: (value: CharacteristicValue) => Promise<void>;

    /**
     * HomeKit wrote a setpoint. The new value replaces the older ones as soon as
     * it is written, not when the debounce sends it: a retry of an older
     * setpoint due in the meantime must not go out.
     */
    protected onTargetTemperatureWrite(value: CharacteristicValue): Promise<void> {
        this.targetTemperatureCommandId++;
        this.sendTargetTemperature ??= this.debounce(this.setTargetTemperature, [], this.TARGET_TEMPERATURE_DEBOUNCE);
        return this.sendTargetTemperature(value);
    }

    protected async setTargetTemperature(value, attempt = 0, resentAfterTimeout = false) {
        if (this.IGNORE_TEMPERATURE_WHEN_OFF && this.targetState?.value === Characteristics.TargetHeatingCoolingState.OFF) {
            this.info(`Target temperature ${formatTemperature(value)}: ignored, the zone is off`);
            if (this.lastConfirmedTemperature !== undefined) {
                this.targetTemperature?.updateValue(this.lastConfirmedTemperature);
            }
            return;
        }
        const commandId = attempt === 0 ? ++this.targetTemperatureCommandId : this.targetTemperatureCommandId;
        const commands = this.getTargetTemperatureCommands(value);
        const label = this.describeCommands(commands === undefined ? [] : [commands].flat());
        const note = resentAfterTimeout && attempt === 0 ? 'resent after the timeout' : this.retryNote(attempt);
        let action;
        try {
            action = await this.executeCommands(commands, false, note);
        } catch (error) {
            if (commandId === this.targetTemperatureCommandId && this.lastConfirmedTemperature !== undefined) {
                this.warn(`${label}: not applied, HomeKit shows ${formatTemperature(this.lastConfirmedTemperature)} again`);
                this.targetTemperature?.updateValue(this.lastConfirmedTemperature);
            }
            throw error;
        }
        action.on('update', (state, event) => {
            if (state === ExecutionState.FAILED) {
                if (commandId !== this.targetTemperatureCommandId) {
                    this.warn(`${label}: not retried, replaced by a newer setpoint`);
                } else if (attempt < this.MAX_COMMAND_RETRIES && this.isRetryable(event?.failureType)) {
                    const delay = this.retryDelay(attempt);
                    this.warn(`${label}: retry ${attempt + 1}/${this.MAX_COMMAND_RETRIES} in ${delay / 1000}s`);
                    setTimeout(() => {
                        if (commandId !== this.targetTemperatureCommandId) {
                            this.warn(`${label}: retry dropped, replaced by a newer setpoint`);
                            return;
                        }
                        this.setTargetTemperature(value, attempt + 1, resentAfterTimeout)
                            .catch(e => this.error(`${label}: retry failed:`, e));
                    }, delay);
                } else if (this.lastConfirmedTemperature !== undefined) {
                    this.error(`${label}: not applied${this.afterRetries(attempt)}, `
                        + `HomeKit shows ${formatTemperature(this.lastConfirmedTemperature)} again`);
                    this.targetTemperature?.updateValue(this.lastConfirmedTemperature);
                } else {
                    this.error(`${label}: not applied${this.afterRetries(attempt)}`);
                }
            } else if (state === ExecutionState.TIMED_OUT && !resentAfterTimeout
                && commandId === this.targetTemperatureCommandId) {
                this.checkTargetTemperatureAfterTimeout(value, commandId)
                    .catch(e => this.error(`Target temperature ${formatTemperature(value)}: resend failed:`, e));
            }
        });
    }

    /**
     * The setpoint the device really has, as last read from the cloud, or
     * undefined when the device does not report it.
     */
    protected readTargetTemperature(): number | undefined {
        const value = this.device.get('core:TargetTemperatureState');
        return value === undefined || value === null ? undefined : Number(value);
    }

    /**
     * A setpoint that timed out (TIMED_OUT: no confirmation within 2 minutes,
     * e.g. while the connection to the cloud was being restored) may or may not
     * have reached the device. Read the states back (the read Mapper already
     * starts for HomeKit, shared) and send the setpoint once more only when the
     * device does not have it. Never more than once: a second timeout only
     * updates HomeKit to the real value.
     */
    private async checkTargetTemperatureAfterTimeout(value, commandId: number) {
        try {
            await this.platform.resyncDeviceStates();
        } catch (error: any) {
            this.debug(`Target temperature ${formatTemperature(value)}: not checked after the timeout, states could not be read:`,
                error?.message ?? error);
            return;
        }
        if (commandId !== this.targetTemperatureCommandId) {
            return; // a newer setpoint was written meanwhile
        }
        const applied = this.readTargetTemperature();
        if (applied === undefined) {
            return;
        }
        if (Math.abs(applied - Number(value)) < 0.25) {
            this.info(`Target temperature ${formatTemperature(value)}: applied despite the timeout, `
                + `the device reports ${formatTemperature(applied)}`);
            return;
        }
        this.warn(`Target temperature ${formatTemperature(value)}: not applied after the timeout `
            + `(the device reports ${formatTemperature(applied)}), sending it again`);
        this.targetTemperature?.updateValue(value);
        await this.setTargetTemperature(value, 0, true);
    }

    protected getOnCommands(value): Command | Array<Command> | undefined {
        return new Command('setOn', value);
    }

    protected async setOn(value) {
        let action;
        try {
            action = await this.executeCommands(this.getOnCommands(value));
        } catch (error) {
            this.on?.updateValue(!value);
            throw error;
        }
        action.on('update', (state) => {
            switch (state) {
                case ExecutionState.FAILED:
                    this.on?.updateValue(!value);
                    break;
            }
        });
    }

    protected getProgCommands(): Command | Array<Command> | undefined {
        return this.getTargetStateCommands(this.targetState?.value);
    }

    protected sendProgCommands() {
        if (this.targetState?.value !== Characteristics.TargetHeatingCoolingState.OFF) {
            this.executeCommands(this.getProgCommands()).catch(e => this.error('sendProgCommands failed:', e));
        }
    }

    protected onTemperatureUpdate(value) {
        this.currentTemperature?.updateValue(value > 273.15 ? (value - 273.15) : value);
    }

    protected onStateChanged(name: string, value) {
        switch (name) {
            case 'core:TemperatureState': this.onTemperatureUpdate(value); break;
            case 'core:TargetTemperatureState':
                this.lastConfirmedTemperature = value;
                this.targetTemperature?.updateValue(value);
                break;
            case 'core:ElectricEnergyConsumptionState':
                this.consumption?.updateValue(value / 1000);
                break;
        }
    }
}
