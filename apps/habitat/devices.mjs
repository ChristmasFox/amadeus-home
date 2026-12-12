const power = ['turn_on', 'turn_off'];
const climate = [...power, 'set_temperature', 'set_mode'];
const infraredAdjustments = ['temperature_up', 'temperature_down', 'fan_up', 'fan_down'];
const climateSettings = {
  set_fan_mode: { attribute: 'fan_mode', field: 'fanMode', values: ['silent', 'low', 'medium', 'high', 'full', 'auto'] },
  set_swing_mode: { attribute: 'swing_mode', field: 'swingMode', values: ['off', 'both', 'horizontal', 'vertical'] },
  set_preset_mode: { attribute: 'preset_mode', field: 'presetMode', values: ['none', 'eco', 'comfort', 'boost'] },
};
const deviceTypes = {
  living_room_light: { domains: ['light', 'switch'], actions: power },
  wall_switch_right: { domains: ['light', 'switch'], actions: power },
  bedside_lamp: { domains: ['light'], actions: [...power, 'set_brightness'] },
  bedroom_ac: { domains: ['climate'], actions: [...climate, ...Object.keys(climateSettings)] },
  living_room_ac: { domains: [], actions: [...climate, ...infraredAdjustments] },
  apple_tv: { domains: ['media_player'], actions: ['wake', 'sleep', 'play', 'pause'] },
  speaker_s12: { domains: ['media_player'], actions: ['play', 'pause', 'set_volume', 'set_muted'] },
  speaker_pro: { domains: ['media_player'], actions: ['wake', 'sleep', 'play', 'pause', 'set_volume', 'set_muted'] },
};
const sources = new Set(['home_assistant', 'midea_cloud', 'xiaomi_cloud', 'infrared', 'lan']);
const modes = new Set(['cool', 'heat', 'fan_only', 'dry', 'auto']);

function validEntity(entity, domains) {
  return typeof entity === 'string' && /^[a-z_]+\.[a-z0-9_]+$/.test(entity)
    && domains.includes(entity.split('.')[0]);
}

function accessoryDomain(device, action) {
  if (device === 'living_room_ac') {
    if (infraredAdjustments.includes(action)) return 'button';
    return { turn_on: 'button', turn_off: 'button', set_temperature: 'number', set_mode: 'select' }[action];
  }
  if (device === 'apple_tv' && ['wake', 'sleep'].includes(action)) return 'remote';
  if (device === 'speaker_pro' && action === 'wake') return 'button';
  if (device === 'speaker_pro' && action === 'sleep') return 'switch';
  return undefined;
}

export function loadDevices(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid device map');
  const devices = new Map();
  for (const [device, definition] of Object.entries(config)) {
    const type = Object.hasOwn(deviceTypes, device) ? deviceTypes[device]
      : /^scene_[a-z0-9_]+$/.test(device) ? { domains: ['scene'], actions: ['activate'] } : undefined;
    if (!type || !definition || typeof definition !== 'object' || !sources.has(definition.source)) {
      throw new Error('Invalid device definition');
    }
    const { entity, source, actions, humidityEntity, playbackEntity, modeOptions = {} } = definition;
    if (type.domains.length ? !validEntity(entity, type.domains) : entity !== undefined) {
      throw new Error('Invalid primary entity');
    }
    if (playbackEntity !== undefined && (device !== 'speaker_pro' || source !== 'xiaomi_cloud'
      || playbackEntity === entity || !validEntity(playbackEntity, ['media_player']))) {
      throw new Error('Invalid playback readback entity');
    }
    if ((device === 'living_room_ac') !== (source === 'infrared')) {
      throw new Error('Infrared status cannot be treated as device telemetry');
    }
    if (!actions || typeof actions !== 'object' || Array.isArray(actions)) throw new Error('Invalid actions');
    const mapping = new Map();
    for (const [action, accessory] of Object.entries(actions)) {
      if (!type.actions.includes(action)) throw new Error('Unsupported device action');
      const domain = accessoryDomain(device, action);
      if (domain ? !validEntity(accessory, [domain]) : accessory !== true) {
        throw new Error('Invalid action target');
      }
      mapping.set(action, accessory);
    }
    if (!modeOptions || typeof modeOptions !== 'object' || Array.isArray(modeOptions)) throw new Error('Invalid mode options');
    for (const [mode, label] of Object.entries(modeOptions)) {
      if (device !== 'living_room_ac' || !modes.has(mode) || typeof label !== 'string' || !label.trim() || label.length > 100) {
        throw new Error('Invalid infrared mode option');
      }
    }
    if (humidityEntity !== undefined && (device !== 'bedroom_ac' || !validEntity(humidityEntity, ['sensor']))) {
      throw new Error('Invalid humidity entity');
    }
    const minTemperature = definition.minTemperature ?? 16;
    const maxTemperature = definition.maxTemperature ?? 30;
    if (!Number.isFinite(minTemperature) || !Number.isFinite(maxTemperature)
      || minTemperature < 10 || maxTemperature > 35 || minTemperature >= maxTemperature) {
      throw new Error('Invalid temperature bounds');
    }
    devices.set(device, {
      device, entity, source, actions: mapping, humidityEntity, playbackEntity, modeOptions, minTemperature, maxTemperature,
    });
  }
  if (!devices.size) throw new Error('No mapped Habitat devices');
  return devices;
}

export function validateAction(device, action, value) {
  if (!device.actions.has(action)) return 'unsupported_action';
  if (Object.hasOwn(climateSettings, action)) return climateSettings[action].values.includes(value) ? undefined : 'invalid_value';
  switch (action) {
    case 'set_brightness':
    case 'set_volume':
      return Number.isInteger(value) && value >= 0 && value <= 100
        ? undefined : 'invalid_value';
    case 'set_temperature':
      return Number.isFinite(value) && value >= device.minTemperature && value <= device.maxTemperature
        && Number.isInteger(value * (device.source === 'infrared' ? 1 : 2)) ? undefined : 'invalid_value';
    case 'set_mode':
      return modes.has(value) && (device.source !== 'infrared' || Object.hasOwn(device.modeOptions, value))
        ? undefined : 'invalid_value';
    case 'set_muted':
      return typeof value === 'boolean' ? undefined : 'invalid_value';
    default:
      return value === undefined ? undefined : 'invalid_value';
  }
}

export function normalizeState(data) {
  const { state, attributes = {} } = data;
  const domain = data.entity_id.split('.')[0];
  const result = { state };
  if (['on', 'off'].includes(state)) result.power = state === 'on';
  if (domain === 'climate' && modes.has(state)) {
    result.power = true;
    result.mode = state;
  }
  if (domain === 'climate') {
    for (const { attribute, field, values } of Object.values(climateSettings)) {
      if (values.includes(attributes[attribute])) result[field] = attributes[attribute];
    }
    if (['off', 'heating', 'cooling', 'drying', 'fan', 'idle', 'defrosting'].includes(attributes.hvac_action)) {
      result.hvacAction = attributes.hvac_action;
    }
  }
  const metrics = {
    temperature: [attributes.temperature, 10, 35],
    currentTemperature: [attributes.current_temperature, -50, 60],
    humidity: [attributes.current_humidity, 0, 100],
  };
  if (domain === 'light' && Number.isFinite(attributes.brightness)) {
    metrics.brightness = [Math.round(attributes.brightness * 100 / 255), 0, 100];
  }
  if (domain === 'media_player' && Number.isFinite(attributes.volume_level)) {
    metrics.volume = [Math.round(attributes.volume_level * 100), 0, 100];
  }
  for (const [field, [value, min, max]] of Object.entries(metrics)) {
    if (Number.isFinite(value) && value >= min && value <= max) result[field] = value;
  }
  if (typeof attributes.is_volume_muted === 'boolean') result.muted = attributes.is_volume_muted;
  return result;
}

// Actions without a reliable readback deliberately omit a confirmation predicate.
export function serviceCall(device, action, value) {
  const target = device.actions.get(action);
  if (device.source === 'infrared') {
    if (action === 'set_mode') return { path: 'select/select_option', data: { entity_id: target, option: device.modeOptions[value] } };
    if (action === 'set_temperature') return { path: 'number/set_value', data: { entity_id: target, value } };
    return { path: 'button/press', data: { entity_id: target } };
  }
  if (device.device === 'apple_tv' && ['wake', 'sleep'].includes(action)) {
    return { path: 'remote/send_command', data: { entity_id: target, command: action === 'wake' ? 'wakeup' : 'suspend' } };
  }
  if (device.device === 'speaker_pro' && ['wake', 'sleep'].includes(action)) {
    return { path: action === 'wake' ? 'button/press' : 'switch/turn_on', data: { entity_id: target } };
  }
  const [domain] = device.entity.split('.');
  const data = { entity_id: device.entity };
  if (device.device === 'speaker_pro' && ['play', 'pause'].includes(action)) {
    const path = `media_player/media_${action}`;
    if (!device.playbackEntity) return { path, data };
    const targetStates = action === 'play' ? ['playing'] : ['paused', 'idle'];
    return { path, data: { entity_id: device.playbackEntity }, expected: (state) => targetStates.includes(state.state) };
  }
  if (Object.hasOwn(climateSettings, action)) {
    const { attribute, field } = climateSettings[action];
    return { path: `climate/${action}`, data: { ...data, [attribute]: value }, expected: (state) => state[field] === value };
  }
  const calls = {
    turn_on: [`${domain}/turn_on`, {}, (state) => state.power === true],
    turn_off: [`${domain}/turn_off`, {}, (state) => state.power === false],
    set_brightness: value === 0 ? ['light/turn_off', {}, (state) => state.power === false]
      : ['light/turn_on', { brightness_pct: value }, (state) => state.power === true && state.brightness === value],
    set_temperature: ['climate/set_temperature', { temperature: value }, (state) => state.temperature === value],
    set_mode: ['climate/set_hvac_mode', { hvac_mode: value }, (state) => state.mode === value],
    play: ['media_player/media_play', {}, (state) => state.state === 'playing'],
    pause: ['media_player/media_pause', {}, (state) => state.state === 'paused'],
    set_volume: ['media_player/volume_set', { volume_level: value / 100 }, (state) => state.volume === value],
    set_muted: ['media_player/volume_mute', { is_volume_muted: value }, (state) => state.muted === value],
    activate: ['scene/turn_on', {}],
  };
  const [path, extras, expected] = calls[action];
  return { path, data: { ...data, ...extras }, expected };
}
