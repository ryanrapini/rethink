import HADevice from './base'
import { Device as Thinq2Device } from '../thinq2/device'
import { type Connection } from '../homeassistant'
import { type Metadata } from '../thinq'
import { allowExtendedType } from '@/util/casting'
import AABBDevice from './aabb_device'
import { Enum } from '@/util/enum'

// LG freestanding induction range, marketing model LRIN6323YE (6.3 cu ft, four elements: front
// left, front right, rear left, rear right), matched on modelId "WLRIN6323" (thinq2 deviceType
// 301). Read-only.
//
// CAPTURE STATUS: this driver inherits the record layout of its slide-in sibling WLSI_633_
// (LSIS6338FE) as a working hypothesis - same 115-byte records, class byte 0x40, 0xEB/0xEC
// frames - because no WLRIN6323 capture existed when it was written. Everything below must be
// confirmed against live captures, and the driver corrected, before its output is trusted.
// Frames arrive in the usual AABB form - AA <8-bit total length> ... <chk8> BB:
//
//   40 EC <record: previous state> <record: current state>     236 bytes on the wire
//   40 EB <record: current state>                              121 bytes on the wire
//
// Each record is 115 bytes; both frame types share one decoder since 0xEB's record layout matches
// 0xEC's current-state half. The appliance answers start()'s status query with 0xEB.

const RECORD_LEN = 115
const CLASS_BYTE = 0x40

// Status query, sent on connect, so a restarted rethink shows live state without waiting for
// somebody to touch the panel. These are the exact bytes LG's cloud sends the WLSI_633_ sibling;
// CONFIRM BY CAPTURE that WLRIN6323 answers it the same way before trusting the repopulation.
const STATUS_REQUEST = 'f0ed114101000000181a1017181c272e2f33505356595c00000000000000000000000000'

// rec[14]: oven state. On the sibling: Idle -> Preheating -> Cooking through a Bake run, 3 = Done
// when a timed Bake ends on its own, 4 = Cooling for ~15s after a cancelled Self Clean, 9 = Self
// Clean. CONFIRM BY CAPTURE.
const OVEN_STATE_OFFSET = 14
const OVEN_STATES = Enum.of({
    Idle: 0x00,
    Preheating: 0x01,
    Cooking: 0x02,
    Done: 0x03,
    Cooling: 0x04,
    Cleaning: 0x09,
})

// rec[15]: cook mode, bit 7 masked off. The top bit marks a cycle started remotely from the ThinQ
// app, published separately below as 'remote_started'. CONFIRM BY CAPTURE.
const COOK_MODE_OFFSET = 15
const COOK_MODE_MASK = 0x7f
const COOK_MODE_REMOTE_STARTED = 0x80

// rec[31] bit 0x01 is Remote Start being armed. CONFIRM BY CAPTURE.
const REMOTE_START_OFFSET = 31
const REMOTE_START_ARMED = 0x01
const COOK_MODES = Enum.of({
    Off: 0x00,
    Bake: 0x01,
    'Convection Bake': 0x03,
    'Convection Roast': 0x04,
    Broil: 0x07,
    Warm: 0x08,
    Proof: 0x09,
    'Frozen Meal': 0x0a,
    'Self Clean': 0x0f,
    'Air Fry': 0x10,
    'Air Sous Vide': 0x12,
})

// rec[21..22] and rec[23..24]: target and current oven temperature, big-endian 16-bit. The top bit
// of the target's high byte, rec[21] 0x80, is the Celsius flag. CONFIRM BY CAPTURE.
const TARGET_TEMP_OFFSET = 21
const CURRENT_TEMP_OFFSET = 23
const TEMP_VALUE_MASK = 0x7fff

// rec[27]: bit 0x04 the oven door, bit 0x01 the motorised door lock (Self Clean only). CONFIRM BY
// CAPTURE.
const FLAGS_OFFSET = 27
const FLAG_DOOR_OPEN = 0x04
const FLAG_DOOR_LOCKED = 0x01

// rec[11]: bit 0x01 the control lock. CONFIRM BY CAPTURE.
const CONTROL_LOCK_OFFSET = 11
const CONTROL_LOCK_MASK = 0x01

// rec[0]: clock format. rec[1]: Auto Conversion. rec[2]: temperature unit. rec[3]: Temperature
// Adjustment, a SIGNED byte in the appliance's own unit. rec[5]: Preheating Alarm Light. rec[9]:
// the cooktop beeper volume, rec[6] the oven's (both share one encoding). rec[10]: Auto Remote.
// All CONFIRM BY CAPTURE; the sibling's offsets are the working hypothesis.
const CLOCK_FORMAT_OFFSET = 0
const CLOCK_FORMATS = Enum.of({
    '24-hour': 0,
    '12-hour': 1,
})

const AUTO_CONVERSION_OFFSET = 1

const TEMPERATURE_ADJUSTMENT_OFFSET = 3
const TEMPERATURE_UNIT_OFFSET = 2
const TEMPERATURE_UNITS = Enum.of({
    '°F': 0,
    '°C': 1,
})

const PREHEATING_ALARM_LIGHT_OFFSET = 5

const AUTO_REMOTE_OFFSET = 10

const OVEN_BEEPER_VOLUME_OFFSET = 6
const COOKTOP_BEEPER_VOLUME_OFFSET = 9
const BEEPER_VOLUMES = Enum.of({
    Mute: 0,
    Low: 1,
    High: 2,
})

// rec[28..30]: kitchen timer seconds, minutes, hours.
const TIMER_OFFSET = 28

// rec[32]: the broil level, read 1 for Lo and 3 for Hi on the sibling. Zero under every other
// mode.
const BROIL_LEVEL_OFFSET = 32
const BROIL_LEVELS = Enum.of({
    Off: 0x00,
    Low: 0x01,
    High: 0x03,
})

// rec[16..18]: how much of the running cycle is left, seconds/minutes/hours. rec[19..20]: the
// length that cycle was given, minutes and hours.
const REMAINING_OFFSET = 16
const COOK_TIME_OFFSET = 19

// The cooktop: the LRIN6323YE has FOUR elements, so the sibling's fifth block at rec[72] is
// dropped here. Per the WLSI_633_ mapping (the LG cloud numbers the elements in an order that is
// not the record's), rec[60] is front left, rec[63] front right, rec[66] rear left and rec[69]
// rear right. CONFIRM BY CAPTURE: light each element one at a time and match the byte that moves.
//
// Each block is three bytes: element state, running time in whole minutes, and a byte that has
// never moved on the sibling.
const COOKTOPS: { key: string; name: string; offset: number }[] = [
    { key: 'cooktop_front_left', name: 'Front left element', offset: 60 },
    { key: 'cooktop_front_right', name: 'Front right element', offset: 63 },
    { key: 'cooktop_rear_left', name: 'Rear left element', offset: 66 },
    { key: 'cooktop_rear_right', name: 'Rear right element', offset: 69 },
]
// 1 is COOKING_IN_PROGRESS on the sibling. Locking the panel, or starting a Self Clean, puts every
// element into state 3 at once, so that state counts as off rather than "not zero means on" - which
// would report every element lit exactly when nothing is heating.
//
// BURNER ERROR STATE (the pan-not-detected shutoff this driver exists to surface): UNKNOWN so far.
// The sibling ignores its 40/b1 "burner event" frames, which may be exactly where an induction
// element reports pan detection trouble. The capture session must drive each element through
// OFF -> ON with a pan -> pan removed / no-pan error shutoff -> Control Lock, and record both the
// rec[60..] state byte for each and every 40/b1 (or other) event frame, so the error state can be
// told apart from OFF and ON here.
const COOKTOP_STATE_OFF = 0x00
const COOKTOP_STATE_LOCKED = 0x03

export default class Device extends AABBDevice {
    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        super(HA, thinq, false)
        this.setConfig(
            allowExtendedType({
                ...HADevice.config(meta, { name: 'LG Range' }),
                components: {
                    oven_status: {
                        platform: 'sensor',
                        unique_id: '$deviceid-oven_status',
                        state_topic: '$this/oven_status',
                        name: 'Oven status',
                        icon: 'mdi:stove',
                        device_class: 'enum',
                        options: OVEN_STATES.options,
                    },
                    oven_mode: {
                        platform: 'sensor',
                        unique_id: '$deviceid-oven_mode',
                        state_topic: '$this/oven_mode',
                        name: 'Oven mode',
                        icon: 'mdi:chef-hat',
                        device_class: 'enum',
                        options: COOK_MODES.options,
                    },
                    broil_level: {
                        platform: 'sensor',
                        unique_id: '$deviceid-broil_level',
                        state_topic: '$this/broil_level',
                        name: 'Broil level',
                        icon: 'mdi:fire',
                        device_class: 'enum',
                        options: BROIL_LEVELS.options,
                    },
                    oven_target_temperature: {
                        platform: 'sensor',
                        unique_id: '$deviceid-oven_target_temperature',
                        state_topic: '$this/oven_target_temperature',
                        name: 'Oven target temperature',
                        device_class: 'temperature',
                        unit_of_measurement: '°F',
                    },
                    oven_temperature: {
                        platform: 'sensor',
                        unique_id: '$deviceid-oven_temperature',
                        state_topic: '$this/oven_temperature',
                        name: 'Oven temperature',
                        device_class: 'temperature',
                        unit_of_measurement: '°F',
                    },
                    remote_start: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-remote_start',
                        state_topic: '$this/remote_start',
                        name: 'Remote start',
                        icon: 'mdi:cellphone-wireless',
                        entity_category: 'diagnostic',
                    },
                    remote_started: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-remote_started',
                        state_topic: '$this/remote_started',
                        name: 'Started remotely',
                        icon: 'mdi:cellphone-check',
                        entity_category: 'diagnostic',
                    },
                    oven_door: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-oven_door',
                        state_topic: '$this/oven_door',
                        name: 'Oven door',
                        device_class: 'door', // payload ON = open, OFF = closed
                    },
                    oven_door_lock: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-oven_door_lock',
                        state_topic: '$this/oven_door_lock',
                        name: 'Oven door lock',
                        icon: 'mdi:lock', // NOT device_class 'lock' — that class is inverted (on = unlocked)
                    },
                    clock_format: {
                        platform: 'sensor',
                        unique_id: '$deviceid-clock_format',
                        state_topic: '$this/clock_format',
                        name: 'Clock format',
                        icon: 'mdi:clock-outline',
                        device_class: 'enum',
                        options: CLOCK_FORMATS.options,
                        entity_category: 'diagnostic',
                    },
                    auto_remote: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-auto_remote',
                        state_topic: '$this/auto_remote',
                        name: 'Auto remote',
                        icon: 'mdi:cellphone-cog',
                        entity_category: 'diagnostic',
                    },
                    temperature_adjustment: {
                        platform: 'sensor',
                        unique_id: '$deviceid-temperature_adjustment',
                        state_topic: '$this/temperature_adjustment',
                        name: 'Temperature adjustment',
                        icon: 'mdi:thermometer-plus',
                        // Deliberately no device_class: this is a difference, not an absolute
                        // temperature (see TEMPERATURE_ADJUSTMENT_OFFSET), and device_class
                        // 'temperature' would have HA rescale it as one - a +7°F trim would reach a
                        // metric installation as -13.9°C.
                        unit_of_measurement: '°F',
                        entity_category: 'diagnostic',
                    },
                    temperature_unit: {
                        platform: 'sensor',
                        unique_id: '$deviceid-temperature_unit',
                        state_topic: '$this/temperature_unit',
                        name: 'Temperature unit',
                        icon: 'mdi:temperature-fahrenheit',
                        device_class: 'enum',
                        options: TEMPERATURE_UNITS.options,
                        entity_category: 'diagnostic',
                    },
                    auto_conversion: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-auto_conversion',
                        state_topic: '$this/auto_conversion',
                        name: 'Auto conversion',
                        icon: 'mdi:thermometer-auto',
                        entity_category: 'diagnostic',
                    },
                    preheating_alarm_light: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-preheating_alarm_light',
                        state_topic: '$this/preheating_alarm_light',
                        name: 'Preheating alarm light',
                        icon: 'mdi:bell-ring-outline',
                        entity_category: 'diagnostic',
                    },
                    oven_beeper_volume: {
                        platform: 'sensor',
                        unique_id: '$deviceid-oven_beeper_volume',
                        state_topic: '$this/oven_beeper_volume',
                        name: 'Oven beeper volume',
                        icon: 'mdi:volume-high',
                        device_class: 'enum',
                        options: BEEPER_VOLUMES.options,
                        entity_category: 'diagnostic',
                    },
                    cooktop_beeper_volume: {
                        platform: 'sensor',
                        unique_id: '$deviceid-cooktop_beeper_volume',
                        state_topic: '$this/cooktop_beeper_volume',
                        name: 'Cooktop beeper volume',
                        icon: 'mdi:volume-high',
                        device_class: 'enum',
                        options: BEEPER_VOLUMES.options,
                        entity_category: 'diagnostic',
                    },
                    control_lock: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-control_lock',
                        state_topic: '$this/control_lock',
                        name: 'Control lock',
                        icon: 'mdi:lock', // NOT device_class 'lock' — that class is inverted (on = unlocked)
                    },
                    cook_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-cook_time',
                        state_topic: '$this/cook_time',
                        name: 'Cook time',
                        icon: 'mdi:timelapse',
                        device_class: 'duration',
                        unit_of_measurement: 's',
                    },
                    remaining_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-remaining_time',
                        state_topic: '$this/remaining_time',
                        name: 'Remaining time',
                        icon: 'mdi:timer-outline',
                        device_class: 'duration',
                        unit_of_measurement: 's',
                    },
                    timer: {
                        platform: 'sensor',
                        unique_id: '$deviceid-timer',
                        state_topic: '$this/timer',
                        name: 'Kitchen timer',
                        icon: 'mdi:timer-outline',
                        device_class: 'duration',
                        unit_of_measurement: 's',
                    },
                    ...Object.fromEntries(
                        COOKTOPS.map((c) => [
                            c.key,
                            {
                                platform: 'binary_sensor',
                                unique_id: '$deviceid-' + c.key,
                                state_topic: '$this/' + c.key,
                                name: c.name,
                                icon: 'mdi:circle-outline',
                            },
                        ]),
                    ),
                },
            }),
        )
    }

    start() {
        this.send(Buffer.from(STATUS_REQUEST, 'hex'))
    }

    processAABB(buf: Buffer) {
        this.processCommonStatus(buf, CLASS_BYTE, RECORD_LEN, this.processStatus)
        // The sibling ignores its 40/b1 burner events and 40/0a content lists; for this model the
        // 40/b1 frames are the prime suspect for burner error reporting. CAPTURE AND DECODE them
        // before deciding what to do here.
    }

    processStatus(rec: Buffer) {
        if (rec.length !== RECORD_LEN) return

        this.publishProperty('oven_status', OVEN_STATES.map(rec[OVEN_STATE_OFFSET]))
        this.publishProperty('oven_mode', COOK_MODES.map(rec[COOK_MODE_OFFSET] & COOK_MODE_MASK))
        this.publishProperty('broil_level', BROIL_LEVELS.map(rec[BROIL_LEVEL_OFFSET]))

        // Both temperatures read zero when the appliance has nothing to say: with the oven off,
        // and also for the current temperature in the first frames of a convection run. An oven
        // never genuinely reads 0F, so zero publishes unknown rather than a number.
        const celsius = inCelsius(rec)
        this.publishProperty('oven_target_temperature', temperature(rec, TARGET_TEMP_OFFSET, celsius))
        this.publishProperty('oven_temperature', temperature(rec, CURRENT_TEMP_OFFSET, celsius))

        this.publishProperty('remote_start', rec[REMOTE_START_OFFSET] & REMOTE_START_ARMED ? 'ON' : 'OFF')
        this.publishProperty('remote_started', rec[COOK_MODE_OFFSET] & COOK_MODE_REMOTE_STARTED ? 'ON' : 'OFF')
        this.publishProperty('oven_door', rec[FLAGS_OFFSET] & FLAG_DOOR_OPEN ? 'ON' : 'OFF')
        this.publishProperty('oven_door_lock', rec[FLAGS_OFFSET] & FLAG_DOOR_LOCKED ? 'ON' : 'OFF')
        this.publishProperty('timer', duration(rec, TIMER_OFFSET))
        this.publishProperty('remaining_time', duration(rec, REMAINING_OFFSET))
        this.publishProperty('cook_time', rec[COOK_TIME_OFFSET + 1] * 3600 + rec[COOK_TIME_OFFSET] * 60)

        this.publishProperty('control_lock', rec[CONTROL_LOCK_OFFSET] & CONTROL_LOCK_MASK ? 'ON' : 'OFF')
        this.publishProperty('preheating_alarm_light', rec[PREHEATING_ALARM_LIGHT_OFFSET] ? 'ON' : 'OFF')
        this.publishProperty('clock_format', CLOCK_FORMATS.map(rec[CLOCK_FORMAT_OFFSET]))
        this.publishProperty('auto_conversion', rec[AUTO_CONVERSION_OFFSET] ? 'ON' : 'OFF')
        this.publishProperty('auto_remote', rec[AUTO_REMOTE_OFFSET] ? 'ON' : 'OFF')
        const adjustment = rec.readInt8(TEMPERATURE_ADJUSTMENT_OFFSET)
        this.publishProperty('temperature_adjustment', celsius ? Math.round(adjustment * 1.8) : adjustment)
        this.publishProperty('temperature_unit', TEMPERATURE_UNITS.map(rec[TEMPERATURE_UNIT_OFFSET]))
        this.publishProperty('oven_beeper_volume', BEEPER_VOLUMES.map(rec[OVEN_BEEPER_VOLUME_OFFSET]))
        this.publishProperty('cooktop_beeper_volume', BEEPER_VOLUMES.map(rec[COOKTOP_BEEPER_VOLUME_OFFSET]))

        for (const cooktop of COOKTOPS) this.publishProperty(cooktop.key, cooktopState(rec[cooktop.offset]))
    }
}

// Whether a cooktop element is heating. Only the two states known to mean it is not are treated as
// off, so a state the appliance has not shown yet (the only other value seen is 1, COOKING) still
// reports the element as on. Once the capture session has established what an ERROR/no-pan shutoff
// looks like, publish it distinctly (a third state) rather than folding it into ON.
function cooktopState(state: number): string {
    if (state === COOKTOP_STATE_OFF || state === COOKTOP_STATE_LOCKED) return 'OFF'
    return 'ON'
}

// A seconds, minutes, hours triple, in seconds.
function duration(rec: Buffer, offset: number): number {
    return rec[offset + 2] * 3600 + rec[offset + 1] * 60 + rec[offset]
}

// A big-endian 16-bit temperature, published in Fahrenheit whatever the appliance is set to, or
// undefined when the appliance reports zero. The top bit of the pair is the Celsius flag rather
// than part of the value, so it is masked off before anything else.
function temperature(rec: Buffer, offset: number, celsius: boolean): number | undefined {
    const value = rec.readUInt16BE(offset) & TEMP_VALUE_MASK
    if (value === 0) return undefined
    return celsius ? Math.round(value * 1.8 + 32) : value
}

// Whether the appliance is reporting temperatures in Celsius, from the unit setting at rec[2]
// rather than from the flag on the target field: that flag is only present while a setpoint is.
function inCelsius(rec: Buffer): boolean {
    return rec[TEMPERATURE_UNIT_OFFSET] === TEMPERATURE_UNITS.unmap('°C')
}
