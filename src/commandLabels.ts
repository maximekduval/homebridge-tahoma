import { Command } from 'overkiz-client';

/**
 * Readable log labels for the commands sent to the devices and for the
 * failures the cloud reports, so that the log says "Target temperature 17°C:
 * done in 4.8s" rather than "setHeatingTargetTemperature COMPLETED". The raw
 * command names stay in the debug log.
 */

/** Formats a temperature: 17 → "17°C", 17.5 → "17.5°C". */
export function formatTemperature(value: unknown): string {
    const number = Number(value);
    return Number.isFinite(number) ? `${Math.round(number * 10) / 10}°C` : String(value);
}

/** Formats a duration in ms: 4820 → "4.8s". */
export function formatDuration(ms: number): string {
    return `${(ms / 1000).toFixed(1)}s`;
}

/** The raw form used before, kept for the debug log: `setHeatingTargetTemperature[17.5]`. */
export function rawCommand(command: Command): string {
    return command.name + JSON.stringify(command.parameters);
}

// What the Overkiz failure types mean. The raw code follows in parentheses.
const FailureDescriptions: Readonly<Record<string, string>> = {
    CMDCANCELLED: 'cancelled',
    DATA_TRANSPORT_SERVICE_ABORTED_BY_RECIPIENT: 'refused by the device',
    DATA_TRANSPORT_SERVICE_ERROR: 'transmission error between the box and the device',
    DEVICE_DEFECT: 'device unavailable',
    NONEXEC_OTHER: 'not executed',
    PEER_DOWN: 'the box cannot reach the device',
    TIME_OUT_ON_COMMAND_PROGRESS: 'the device stopped answering',
    TIME_OUT_ON_TRANSMITTED_COMMAND: 'the device did not acknowledge it',
    UNKNOWN_ERROR: 'unknown error',
};

/** "device unavailable (DEVICE_DEFECT)", or the raw code alone when unknown. */
export function describeFailure(failureType?: string): string {
    if (!failureType) {
        return 'no reason given';
    }
    const description = FailureDescriptions[failureType];
    return description ? `${description} (${failureType})` : failureType;
}

const ModeLabels: Readonly<Record<string, string>> = {
    absence: 'away',
    comfort: 'comfort',
    eco: 'eco',
    internal: 'schedule',
    internalScheduling: 'schedule',
    manu: 'manual',
};

function mode(value: unknown): string {
    return ModeLabels[String(value)] ?? String(value);
}

const TargetTemperatureCommand = /^set\w*TargetTemperature$/;
// Sent with a setpoint, they only say how long it lasts.
const DerogationDetails = new Set(['setDerogationTime', 'setDerogationOnOffState']);

/** The setpoint a list of commands asks for, if it holds one. */
export function requestedTemperature(commands: ReadonlyArray<Command>): number | undefined {
    const command = commands.find((c) => TargetTemperatureCommand.test(c.name));
    const value = command ? Number(command.parameters[0]) : NaN;
    return Number.isFinite(value) ? value : undefined;
}

// Commands that set the setpoint in force now, as opposed to the comfort or
// eco setpoint of a schedule, which the device does not report as its current
// setpoint.
const CurrentSetpointCommand = /^set(Heating|Cooling|Derogated)?TargetTemperature$/;

/** The setpoint in force the commands ask for, if they set one. */
export function requestedCurrentSetpoint(commands: ReadonlyArray<Command>): number | undefined {
    return commands.some((c) => CurrentSetpointCommand.test(c.name)) ? requestedTemperature(commands) : undefined;
}

function describeHeatingCommand(command: Command): string {
    const [first, second] = command.parameters;
    const onOff = /^set(Heating|Cooling)OnOffState$/.exec(command.name);
    if (onOff) {
        return `${onOff[1]} ${first}`;
    }
    if (/^setPassAPC(Heating|Cooling)Mode$/.test(command.name)) {
        return `${mode(first)} mode`;
    }
    switch (command.name) {
        case 'on':
        case 'off':
            return `Turn ${command.name}`;
        case 'auto':
        case 'heat':
        case 'cool':
            return `Mode ${command.name}`;
        case 'setOn':
            return `Turn ${first ? 'on' : 'off'}`;
        case 'setOnOff':
            return `Turn ${first}`;
        case 'setHeatingLevel':
            return `Heating level ${first}`;
        case 'setOperatingMode':
        case 'setPassAPCOperatingMode':
        case 'setTowelDryerOperatingMode':
            return `Operating mode ${mode(first)}`;
        case 'setActiveMode':
        case 'setManuAndSetPointModes':
            return `Mode ${mode(first)}`;
        case 'setDerogation':
            return `Override ${first}` + (second === 'further_notice' ? ' until further notice' : '');
        case 'exitDerogation':
            return 'End of override';
        case 'refreshState':
            return 'Refresh state';
        default:
            return rawCommand(command);
    }
}

/**
 * Readable label of the commands sent to a heating device in one execution:
 * "Target temperature 17.5°C", "Heating on, manual mode", "Heating off".
 */
export function describeHeatingCommands(commands: ReadonlyArray<Command>): string {
    const temperature = requestedTemperature(commands);
    if (temperature !== undefined) {
        const derogation = commands.some((c) => c.name === 'setDerogatedTargetTemperature');
        const others = commands.filter((c) => !TargetTemperatureCommand.test(c.name) && !DerogationDetails.has(c.name));
        return [
            `Target temperature ${formatTemperature(temperature)}` + (derogation ? ' (temporary)' : ''),
            ...others.map(describeHeatingCommand),
        ].join(', ');
    }
    const parts = commands.map(describeHeatingCommand);
    // "Heating on" + "manual mode" read as "Heating on, manual mode"; a mode
    // sent alone gets a capital letter.
    if (/^[a-z]+ mode$/.test(parts[0] ?? '')) {
        parts[0] = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
    }
    return parts.join(', ');
}
