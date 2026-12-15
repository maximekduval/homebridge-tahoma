import { Characteristics, Services } from './Platform';
import { CharacteristicValue, HAPStatus, Logger, PlatformAccessory, Service } from 'homebridge';
import { Device, State, Command, Action, ExecutionState } from 'overkiz-client';
import { Platform } from './Platform';
import { GREY } from './colors';
import { describeFailure, formatDuration, rawCommand } from './commandLabels';

// The box accepted the commands but has not run them yet. Seen on Atlantic
// PassAPC zones for nearly every "on" command: they are applied about a
// minute later, and the cloud reports nothing more for this execution.
const QUEUED_GATEWAY_SIDE = 'QUEUED_GATEWAY_SIDE';

export default abstract class Mapper {
    protected log: Logger;
    private postponeTimer;
    // One pending timer per debounced task, so that debouncing one value (e.g.
    // the slats angle) never drops a pending other one (e.g. the position).
    private readonly debounceTimers = new Map<unknown, ReturnType<typeof setTimeout>>();
    protected stateless = false;
    private executionId;
    private actionPromise;
    // Number of commands/executions started by this mapper that have not yet
    // reached a terminal state. Tracked synchronously so `isIdle` is reliable
    // during the batch + execution window (avoids stale server echoes
    // overwriting a value the user just set).
    private inFlight = 0;
    protected expectedStates: Array<string> = [];

    // When true, an execution of this device waits until the previous one has
    // ended before it starts (see executeCommands). Off by default: a shutter
    // "stop" must go out at once, while it is moving.
    protected SERIALIZE_EXECUTIONS = false;
    // Longest wait for the previous execution, so that an execution whose end
    // was never reported cannot hold the next ones back for long.
    protected readonly SERIALIZE_MAX_WAIT = 30_000;
    // The last execution started by this mapper: `ended` resolves when it has
    // ended, `running` is true until then.
    private lastExecution: { ended: Promise<void>; running: boolean } = { ended: Promise.resolve(), running: false };

    // When true, commands that the box only queues (the execution ends with
    // QUEUED_GATEWAY_SIDE) keep HomeKit on the requested value until the device
    // reports it, at most QUEUED_HOLD_DELAY. The box applies them about a
    // minute later; without the hold the tile showed the old state meanwhile
    // (e.g. Off for a zone just turned on). Opt-in: the commands must map to
    // states the device reports (see commandsApplied).
    protected HOLD_QUEUED_COMMANDS = false;
    protected readonly QUEUED_HOLD_DELAY = 120_000;
    private queuedHold?: {
        commands: Array<Command>;
        resent: boolean;
        since: number;
        timer: ReturnType<typeof setTimeout>;
    };

    // Set while the held commands are sent again, so that a second
    // QUEUED_GATEWAY_SIDE does not trigger a third sending.
    private resendingQueued = false;

    constructor(
        protected readonly platform: Platform,
        protected readonly accessory: PlatformAccessory,
        protected readonly device: Device,
    ) {
        this.log = this.platform.log;
    }

    public build() {
        const config = Object.assign({},
            this.platform.devicesConfig[this.device.definition.uiClass],
            this.platform.devicesConfig[this.device.definition.widgetName],
            this.platform.devicesConfig[this.device.label],
            this.platform.devicesConfig[this.device.uuid],
        );
        this.stateless = this.device.states.length === 0 ||
            (this.expectedStates.length > 0 && !this.expectedStates.some((state) => this.device.hasState(state)));
        this.applyConfig(config);
        if (Object.keys(config).length > 0) {
            delete config.key;
            if (this.platform.config.debug) {
                this.log.info(`${GREY}  Config: `, JSON.stringify(config));
            } else {
                this.log.debug('  Config: ', JSON.stringify(config));
            }
        }

        const services = this.registerServices();

        const info = this.accessory.getService(Services.AccessoryInformation);
        if (info) {
            info.setCharacteristic(Characteristics.Manufacturer, this.device.manufacturer);
            info.setCharacteristic(Characteristics.Model, this.device.model);
            info.setCharacteristic(Characteristics.SerialNumber, this.device.address.substring(0, 64));
            services.push(info);
        }

        this.accessory.services.forEach((service) => {
            if (!services.find((s) => s.UUID === service.UUID && s.subtype === service.subtype)) {
                this.accessory.removeService(service);
            }
        });

        if (!this.stateless) {
            // Init and register states changes
            this.onStatesChanged(this.device.states, true);
            this.device.on('states', states => this.onStatesChanged(states));

            // Init and register sensors states changes
            this.device.sensors.forEach((sensor) => {
                this.onStatesChanged(sensor.states, true);
                sensor.on('states', states => this.onStatesChanged(states));
            });
        }

        // TODO: instanciate mapper for device sensors
        // Configure accessory sensors
        // this.device.sensors.forEach((sensor) => new mapper(platform, accessory, sensor)))
    }

    /**
     * Helper methods
     */
    protected applyConfig(config) {
        //
    }

    protected registerService(type: any, subtype?: string): Service {
        let service: Service;
        const name = subtype ? this.translate(subtype) : this.device.label;
        if (subtype) {
            service = this.accessory.getServiceById(type, subtype) || this.accessory.addService(type, name, subtype);
        } else {
            service = this.accessory.getService(type) || this.accessory.addService(type);
        }
        service.setCharacteristic(Characteristics.Name, name);
        if (subtype) {
            // The Home app names a service of an accessory that has several from
            // ConfiguredName, not Name: without it every switch showed the name
            // of the accessory. Only set when empty, so that a name given in the
            // Home app (written back to this characteristic) is kept.
            if (!service.testCharacteristic(Characteristics.ConfiguredName)) {
                service.addOptionalCharacteristic(Characteristics.ConfiguredName);
            }
            const configuredName = service.getCharacteristic(Characteristics.ConfiguredName);
            if (!configuredName.value) {
                configuredName.updateValue(name);
            }
        }
        return service;
    }

    private translate(value: string) {
        switch (value) {
            case 'boost': return 'Boost';
            case 'cooling': return 'Climatisation';
            case 'dehumidifier': return 'Déshumidification';
            case 'drying': return 'Séchage';
            case 'heating': return 'Chauffage';
            default: return value.charAt(0).toUpperCase() + value.slice(1);
        }
    }

    /**
     * Send only the last value written within `delay` ms. A value listed in
     * `immediate` is sent at once and cancels the pending one.
     */
    protected debounce(task, immediate: Array<CharacteristicValue> = [], delay = 500) {
        return async (value: CharacteristicValue) => {
            const pending = this.debounceTimers.get(task);
            if (pending !== undefined) {
                clearTimeout(pending);
                this.debounceTimers.delete(task);
            }
            if (immediate.includes(value)) {
                await task.bind(this, value)();
                return;
            }
            this.debounceTimers.set(task, setTimeout(() => {
                this.debounceTimers.delete(task);
                task.bind(this, value)().catch((err) => this.error('Command failed:', err));
            }, delay));
        };
    }

    protected postpone(task, ...args) {
        if (this.postponeTimer !== null) {
            clearTimeout(this.postponeTimer);
        }
        this.postponeTimer = setTimeout(() => {
            this.postponeTimer = null;
            task.bind(this, ...args)();
        }, 500);
    }

    /**
     * Whether the device already reports what these commands would set, so
     * that sending them again is pointless. Only asked after waiting for the
     * previous command, when the states are fresh. False by default.
     */
    protected alreadyApplied(_commands: ReadonlyArray<Command>): boolean {
        return false;
    }

    /**
     * Readable label of commands sent in one execution, used in the log lines
     * of the command ("<label>: sending", "<label>: done in 4.8s"). Mappers
     * override it to replace the raw command names.
     */
    protected describeCommands(commands: ReadonlyArray<Command>): string {
        return commands.map(rawCommand).join(', ');
    }

    /**
     * Added to the "done" line of a completed command, e.g. the value the
     * device now reports. Empty by default.
     */
    protected completionNote(_commands: ReadonlyArray<Command>): string {
        return '';
    }

    /**
     * Send commands to the device. `note` is added to the "sending" line, e.g.
     * "retry 1/5".
     */
    protected async executeCommands(
        commands: Command | Array<Command> | undefined,
        standalone = false,
        note?: string,
    ): Promise<Action> {
        if (commands === undefined || (Array.isArray(commands) && commands.length === 0)) {
            this.error('No target command for', this.device.label);
            throw HAPStatus.RESOURCE_DOES_NOT_EXIST;
        }
        const commandList = Array.isArray(commands) ? commands : [commands];
        for (const c of commandList) {
            this.debug('command', rawCommand(c));
        }

        const commandName = commandList[0].name;
        const localizedName = this.platform.translate(
            commandName + (commandList[0].parameters.length > 0 ? '.' + commandList[0].parameters[0] : ''),
        );

        const highPriority = this.device.hasState('io:PriorityLockLevelState') ? true : false;
        const label = this.device.label + ' - ' + localizedName;

        if (this.actionPromise) {
            // Within the batch window: merge into the pending action. We do this
            // here rather than via Action.addCommands(), which has a bug
            // (iterates the existing commands instead of the new ones) that
            // silently drops a second distinct command for the same device.
            this.mergeCommands(this.actionPromise.action, commandList);
            this.debug(this.describeCommands(commandList) + ': merged into the command not sent yet');
        } else {
            this.dropSupersededHold(commandList);
            this.inFlight++;
            const previous = this.lastExecution;
            let markEnded!: () => void;
            const current = {
                ended: new Promise<void>((resolve) => {
                    markEnded = resolve;
                }),
                running: true,
            };
            this.lastExecution = current;
            let settled = false;
            // Set when the request that starts the execution goes out, to log
            // how long the device took.
            let sentAt: number | undefined;
            // Safety net: if the gateway connection drops mid-execution and no
            // terminal event ever arrives, release the in-flight guard so the
            // mapper can re-sync instead of being stuck "busy" forever. The
            // overkiz-client EXEC_TIMEOUT also emits TIMED_OUT eventually, so
            // this is belt-and-suspenders.
            let safetyTimer: ReturnType<typeof setTimeout> | null = null;
            const settle = () => {
                if (settled) {
                    return;
                }
                settled = true;
                if (safetyTimer !== null) {
                    clearTimeout(safetyTimer);
                    safetyTimer = null;
                }
                this.inFlight = Math.max(0, this.inFlight - 1);
                current.running = false;
                markEnded();
            };
            const sendNote = note ? ` (${note})` : '';

            this.actionPromise = new Promise((resolve, reject) => {
                setTimeout(async () => {
                    const action: Action = this.actionPromise.action;
                    try {
                        if (this.SERIALIZE_EXECUTIONS && previous.running) {
                            // Commands written meanwhile keep merging into this
                            // action (latest value wins), so only the last one
                            // goes out once the device is free.
                            this.info(`${this.describeCommands(action.commands)}: waiting for the previous command to finish`);
                            await this.waitForExecution(previous.ended);
                            // The previous command has just reported the device
                            // states: a value it already set needs no second
                            // execution (e.g. 19 → 21 → 19 while 19 was being sent).
                            if (this.alreadyApplied(action.commands)) {
                                this.info(`${this.describeCommands(action.commands)}: not sent, the device already has it`);
                                settle();
                                resolve(action);
                                this.actionPromise = null;
                                return;
                            }
                        }
                        this.info(`${this.describeCommands(action.commands)}: sending${sendNote}`);
                        sentAt = Date.now();
                        this.executionId = await this.platform.executeAction(label, action, highPriority, standalone);
                        resolve(action);
                    } catch (error: any) {
                        // The execution never started, so no terminal event will
                        // arrive to release the in-flight slot: release it here.
                        settle();
                        this.error(`${this.describeCommands(action.commands)}: not sent, ${error?.message ?? error}`);
                        reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                    }
                    this.actionPromise = null;
                }, 100);

            });
            const action = new Action(this.device.deviceURL, commandList);
            // Each caller attaches its own per-concern 'update' listener; allow
            // an unbounded count so batched callers don't trip the EventEmitter
            // leak warning.
            action.setMaxListeners(0);
            this.actionPromise.action = action;
            action.on('update', (state, event) => {
                // Overkiz marks a truly final transition with timeToNextState === -1.
                // NOT_TRANSMITTED is NOT a failure: it is an intermediate step of the
                // lifecycle (INITIALIZED → NOT_TRANSMITTED → TRANSMITTED → IN_PROGRESS
                // → COMPLETED/FAILED) meaning "not yet transmitted to the device". It
                // is emitted on almost every command and is usually followed by
                // COMPLETED, so we log it at debug — not warn.
                const terminal = this.isTerminalState(state) || event?.timeToNextState === -1;
                const description = this.describeCommands(action.commands);
                const took = sentAt === undefined ? '' : ' in ' + formatDuration(Date.now() - sentAt);

                if (state === ExecutionState.FAILED) {
                    this.error(`${description}: failed${took}, ${describeFailure(event?.failureType)}`);
                } else if (state === ExecutionState.COMPLETED) {
                    this.info(`${description}: done${took}${this.completionNote(action.commands)}`);
                } else if (state === ExecutionState.TIMED_OUT) {
                    this.warn(`${description}: no result from the cloud after 2 minutes (TIMED_OUT), reading the device state again`);
                    this.resyncStates();
                } else if (terminal && state === QUEUED_GATEWAY_SIDE && this.HOLD_QUEUED_COMMANDS && !settled) {
                    this.holdQueued(action.commands, description, took);
                } else if (terminal) {
                    // The cloud closed the execution on a state that is neither
                    // COMPLETED nor FAILED: log it, or the command seems to end
                    // with no outcome at all.
                    this.info(`${description}: ended${took} with state ${state}, no confirmation from the cloud`);
                } else {
                    // INITIALIZED / NOT_TRANSMITTED / TRANSMITTED / IN_PROGRESS — transient.
                    this.debug(commandName, state);
                }
                if (terminal) {
                    this.debug(commandName, state, event?.failureType ?? '');
                }

                if (settled) {
                    return;
                }
                if (terminal) {
                    settle();
                } else if (safetyTimer === null) {
                    safetyTimer = setTimeout(() => {
                        if (!settled) {
                            this.debug(commandName, 'no terminal event from gateway, releasing in-flight guard');
                            settle();
                        }
                    }, 60_000);
                }
            });
        }
        return this.actionPromise;
    }

    /**
     * Wait until the previous execution of this device has ended, at most
     * SERIALIZE_MAX_WAIT. Two executions running on the same device at once
     * make the device answer DEVICE_DEFECT or DATA_TRANSPORT_SERVICE_ERROR to
     * both (seen on Atlantic PassAPC zones when a retry of an old setpoint and
     * a new setpoint went out in the same second).
     */
    private async waitForExecution(ended: Promise<void>) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
            ended.then(() => 'ended' as const),
            new Promise<'timeout'>((resolve) => {
                timer = setTimeout(() => resolve('timeout'), this.SERIALIZE_MAX_WAIT);
            }),
        ]);
        clearTimeout(timer);
        if (outcome === 'timeout') {
            this.debug('previous command still running after', this.SERIALIZE_MAX_WAIT / 1000, 's, sending anyway');
        }
    }

    /**
     * A TIMED_OUT command never got its confirmation (the event listener was most
     * likely down), so HomeKit may show a value nobody confirmed: the one the user
     * asked for, applied or not. Read the real states back from the cloud and push
     * them to HomeKit instead of waiting for the next periodic refresh.
     *
     * The cloud answers with its stored states, and the device only reports the
     * ones that changed from what it already held, so the states are applied to
     * HomeKit explicitly (as at startup) rather than waiting for a change event.
     * Skipped while another command of this mapper is running: its own result
     * will settle the state, and a stale value must not overwrite it.
     */
    private resyncStates() {
        this.platform.resyncDeviceStates()
            .then(() => {
                if (this.stateless || !this.isIdle) {
                    return;
                }
                this.onStatesChanged(this.device.states, true);
                this.device.sensors.forEach((sensor) => this.onStatesChanged(sensor.states, true));
            })
            .catch((error) => this.debug('State resync after timeout failed:', error?.message ?? error));
    }

    /**
     * Whether the device reports what the commands set: `setXyz(value)` and
     * `setXyzState(value)` are applied when the device has a state ending in
     * `:XyzState` with that value.
     * A command with no such state cannot be checked and counts as applied.
     */
    protected commandsApplied(commands: ReadonlyArray<Command>): boolean {
        const names = this.device.states.map((state) => state.name);
        return commands.every((command) => {
            const match = /^set(\w+?)(State)?$/.exec(command.name);
            const stateName = match ? names.find((name) => name.endsWith(':' + match[1] + 'State')) : undefined;
            if (stateName === undefined || command.parameters.length !== 1) {
                return true;
            }
            const expected = command.parameters[0];
            const reported = this.device.get(stateName);
            if (typeof expected === 'number') {
                return Math.abs(Number(reported) - expected) < 0.25;
            }
            return String(reported) === String(expected);
        });
    }

    /** The box queued the commands: keep HomeKit on them until the device has them. */
    private holdQueued(commands: Array<Command>, description: string, took: string) {
        const resent = this.resendingQueued;
        this.resendingQueued = false;
        if (this.commandsApplied(commands)) {
            this.info(`${description}: queued by the box${took}, the device already has it`);
            return;
        }
        const held = this.queuedHold?.commands.filter((c) => !commands.some((n) => n.name === c.name)) ?? [];
        if (this.queuedHold !== undefined) {
            clearTimeout(this.queuedHold.timer);
        }
        this.info(`${description}: queued by the box${took}, waiting for the device`);
        this.queuedHold = {
            commands: [...held, ...commands],
            resent,
            since: Date.now(),
            timer: setTimeout(() => this.onQueuedHoldTimeout(), this.QUEUED_HOLD_DELAY),
        };
    }

    private onQueuedHoldTimeout() {
        const hold = this.queuedHold;
        if (hold === undefined) {
            return;
        }
        const description = this.describeCommands(hold.commands);
        if (this.commandsApplied(hold.commands)) {
            this.info(`${description}: applied by the device after ${formatDuration(Date.now() - hold.since)}`);
            this.endQueuedHold();
            this.showDeviceStates();
            return;
        }
        this.endQueuedHold();
        if (hold.resent) {
            this.warn(`${description}: still not applied by the device, HomeKit shows the real state again`);
            this.resyncStates();
            return;
        }
        this.warn(`${description}: not applied by the device after ${formatDuration(this.QUEUED_HOLD_DELAY)}, sending again`);
        this.resendingQueued = true;
        this.executeCommands(hold.commands, false, 'sent again')
            .then((action) => action.on('update', (state) => {
                if (state === ExecutionState.FAILED) {
                    this.showDeviceStates();
                }
            }))
            .catch(() => {
                this.resendingQueued = false;
                this.showDeviceStates();
            });
    }

    /** A newer command replaces the held commands of the same name. */
    private dropSupersededHold(commands: ReadonlyArray<Command>) {
        if (this.queuedHold === undefined) {
            return;
        }
        this.queuedHold.commands = this.queuedHold.commands.filter((c) => !commands.some((n) => n.name === c.name));
        if (this.queuedHold.commands.length === 0) {
            this.endQueuedHold();
        }
    }

    private endQueuedHold() {
        if (this.queuedHold !== undefined) {
            clearTimeout(this.queuedHold.timer);
            this.queuedHold = undefined;
        }
    }

    /** Push every state of the device to HomeKit, as at startup. */
    private showDeviceStates() {
        if (this.stateless || !this.isIdle) {
            return;
        }
        this.onStatesChanged(this.device.states, true);
        this.device.sensors.forEach((sensor) => this.onStatesChanged(sensor.states, true));
    }

    private isTerminalState(state): boolean {
        // NOT_TRANSMITTED is intentionally absent: it is a transient lifecycle
        // step, not a terminal state (see the 'update' handler in executeCommands).
        return state === ExecutionState.COMPLETED ||
            state === ExecutionState.FAILED ||
            state === ExecutionState.TIMED_OUT;
    }

    /**
     * Merge new commands into a pending action, replacing parameters of a
     * command already queued with the same name (latest value wins) or
     * appending it otherwise.
     */
    private mergeCommands(action: Action, commands: Array<Command>) {
        for (const command of commands) {
            const existing = action.commands.find((c) => c.name === command.name);
            if (existing) {
                if (JSON.stringify(existing.parameters) !== JSON.stringify(command.parameters)) {
                    // Without this line, a value that never goes out leaves no
                    // trace in the log: only its replacement is sent.
                    this.info(`${this.describeCommands([existing])}: skipped, replaced by ${this.describeCommands([command])}`);
                }
                existing.parameters = command.parameters;
            } else {
                action.commands.push(command);
            }
        }
    }

    private async delay(duration) {
        return new Promise(resolve => setTimeout(resolve, duration));
    }

    protected async requestStatesUpdate(defer?: number) {
        if (defer) {
            await this.delay(defer * 1000);
        }
        await this.platform.client.refreshDeviceStates(this.device.deviceURL);
    }

    /**
     * Logging methods
     */

    protected debug(...args) {
        if (this.platform.config.debug) {
            this.platform.log.info(`${GREY}[${this.device.label}]`, ...args);
        } else {
            this.platform.log.debug(`[${this.device.label}]`, ...args);
        }
    }

    protected info(...args) {
        this.platform.log.info(`[${this.device.label}]`, ...args);
    }

    protected warn(...args) {
        this.platform.log.warn(`[${this.device.label}]`, ...args);
    }

    protected error(...args) {
        this.platform.log.error(`[${this.device.label}]`, ...args);
    }

    protected registerServices(): Array<Service> {
        if (typeof this.registerMainService === 'function') {
            try {
                return [this.registerMainService()];
            } catch (error: any) {
                this.log.warn(error.message);
            }
        } else {
            this.log.warn(this.device.definition.widgetName + ' not supported.');
        }
        return [];
    }

    protected onStatesChanged(states: Array<State>, init = false) {
        if (this.queuedHold !== undefined && !init) {
            if (!this.commandsApplied(this.queuedHold.commands)) {
                // Not applied yet: a state reported meanwhile is the old one,
                // HomeKit keeps the requested value. All the states are shown
                // again when the hold ends.
                return;
            }
            this.info(`${this.describeCommands(this.queuedHold.commands)}: applied by the device after `
                + formatDuration(Date.now() - this.queuedHold.since));
            this.endQueuedHold();
            // States skipped during the hold are shown too, not only this batch.
            this.showDeviceStates();
            return;
        }
        states.forEach((state: State) => {
            if (!init) {
                this.debug(state.name + ' => ' + state.value);
            }
            if (typeof this.onStateChanged === 'function') {
                this.onStateChanged(state.name, state.value);
            }
        });
    }

    get isIdle() {
        // Idle only when this mapper has no command being batched/executed AND
        // the last tracked execution has left the client pool. The in-flight
        // counter closes the window between issuing a command and the execId
        // becoming known, during which the pool check alone would wrongly
        // report idle and let a stale state echo overwrite the new value.
        return this.inFlight === 0 && this.queuedHold === undefined
            && !this.platform.client.hasExecution(this.executionId);
    }

    async cancelExecution() {
        await this.platform.client.cancelExecution(this.executionId);
    }

    /**
     * Abstract methods to be implemented
     */

    /**
     * Build the main device service
     * @return the main service
     */
    protected abstract registerMainService(): Service;

    /**
     * Triggered when device state change
     * @param name State name
     * @param value State value
     */
    protected abstract onStateChanged(name: string, value);
}
