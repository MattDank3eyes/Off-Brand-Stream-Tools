'use strict';
// Capture-card audio is a separate device from the video node. These parsers only read
// tool listings. They do not start a recording. The laptop microphone is not selected.
const fs = require('fs');
const { exec } = require('./portal');
const { resolveBin } = require('./v4l2');

function desktopAudioLabel(name) {
  const raw = String(name || '');
  if (/pci-/.test(raw) && /analog-stereo\.monitor$/.test(raw)) return 'Desktop audio (speakers)';
  if (/\.monitor$/.test(raw) && !/analog-stereo\.monitor$/.test(raw)) return `App audio (${friendlyAudioLabel(raw.replace(/\.monitor$/, ''))})`;
  return `Desktop audio (${friendlyAudioLabel(raw.replace(/\.monitor$/, ''))})`;
}

function defaultDesktopMonitor(devices) {
  const monitors = (devices || []).filter((d) => d && d.monitor && (d.backend === 'pulse' || d.backend === 'pipewire'));
  return monitors.find((d) => /analog-stereo\.monitor$/.test(d.name))
    || monitors.find((d) => /^alsa_output\./.test(d.name))
    || monitors[0]
    || null;
}

function friendlyAudioLabel(name) {
  const raw = String(name || '');
  if (/pci-/.test(raw)) return 'Built-in microphone';
  if (/mirabox|macrosilicon/i.test(raw)) return 'MiraBox audio';
  if (/snowball/i.test(raw)) return 'Blue Snowball mic';
  if (/fifine/i.test(raw)) return 'fifine SC3 mic';
  if (/c920|046d_hd_pro_webcam/i.test(raw)) return 'C920 mic';
  const usb = /usb-[^_]+_([^.]*)/i.exec(raw);
  if (usb) return usb[1].replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return raw;
}

function audioTokens(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 4 && !['alsa', 'plughw', 'pulse', 'input', 'output', 'analog', 'stereo', 'mono', 'pipewire', 'usb', 'fallback'].includes(word));
}

function hideAlsaDuplicates(devices) {
  const shared = (devices || []).filter((d) => d && (d.backend === 'pulse' || d.backend === 'pipewire') && !d.monitor);
  return (devices || []).map((row) => {
    if (!row || row.backend !== 'alsa' || row.monitor) return row;
    const tokens = audioTokens(`${row.label} ${row.name}`);
    const hit = shared.find((other) => {
      const blob = `${other.name} ${other.label}`.toLowerCase();
      return tokens.some((token) => blob.includes(token));
    });
    if (!hit) return row;
    return {
      ...row,
      selectable: false,
      duplicateOf: hit.id,
      reason: 'Pulse or PipeWire already has this device. The raw ALSA device is not opened.',
    };
  });
}

function parsePactlSources(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const name = parts[1].trim();
    if (!name) continue;
    const monitor = /\.monitor$/.test(name);
    rows.push({
      id: `pulse:${name}`,
      backend: 'pulse',
      name,
      monitor,
      selectable: !monitor,
      desktop: monitor,
      builtIn: /^alsa_(input|output)\.pci-/.test(name),
      label: monitor ? desktopAudioLabel(name) : friendlyAudioLabel(name),
      reason: monitor ? 'Desktop audio from this output monitor. Games and apps playing here are included. It is not a microphone.' : '',
    });
  }
  return rows;
}

function parseArecord(text) {
  const rows = [];
  let card = null;
  let cardName = '';
  for (const line of String(text || '').split('\n')) {
    const c = /^card\s+(\d+):\s+\S+\s+\[([^\]]+)\]/.exec(line.trim());
    if (c) { card = c[1]; cardName = c[2]; continue; }
    const d = /^device\s+(\d+):\s+/.exec(line.trim());
    if (!d || card == null) continue;
    const name = `plughw:${card},${d[1]}`;
    rows.push({
      id: `alsa:${name}`,
      backend: 'alsa',
      name,
      monitor: false,
      selectable: true,
      label: `ALSA ${name} ${cardName}`.trim(),
      reason: '',
    });
  }
  return rows;
}

function parseWpctlSources(text) {
  const rows = [];
  let inSources = false;
  for (const raw of String(text || '').split('\n')) {
    if (/[├└│]\s+Sources:/.test(raw) || /^\s*Sources:/.test(raw)) { inSources = true; continue; }
    if (inSources && (/[├└]\s+(Sinks|Filters|Streams|Video):/.test(raw) || /^\S/.test(raw))) break;
    if (!inSources) continue;
    const m = /(\d+)\.\s+(.+?)(?:\s+\[|\s*$)/.exec(raw);
    if (!m) continue;
    const nodeId = m[1];
    const label = m[2].replace(/\s+\[vol:.*$/, '').trim();
    rows.push({
      id: `pipewire:${nodeId}`,
      backend: 'pipewire',
      nodeId,
      name: label,
      monitor: /monitor/i.test(label),
      selectable: false,
      label: `PipeWire ${nodeId} ${label}`,
      reason: '',
    });
  }
  return rows;
}

function parseAlsaCards(text) {
  const cards = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d+)\s+\[[^\]]*\]:\s+\S+\s+-\s+(.+)$/.exec(line);
    if (m) cards[m[1]] = m[2].trim();
  }
  return cards;
}

function parseAlsaPcm(pcmText, cardsText) {
  const cards = parseAlsaCards(cardsText);
  const rows = [];
  for (const line of String(pcmText || '').split('\n')) {
    const m = /^(\d+)-(\d+):\s+(.+?)\s+:\s+.*:\s+(.*)$/.exec(line.trim());
    if (!m || !/capture/i.test(m[4])) continue;
    const name = `plughw:${Number(m[1])},${Number(m[2])}`;
    const cardName = cards[String(Number(m[1]))] || m[3];
    rows.push({
      id: `alsa:${name}`,
      backend: 'alsa',
      name,
      monitor: false,
      selectable: true,
      label: `ALSA ${name} ${cardName}`.trim(),
      reason: '',
    });
  }
  return rows;
}

function applyPipewireOpen(rows, { ffmpegHasPipewire = false } = {}) {
  return rows.map((row) => {
    if (row.backend !== 'pipewire') return row;
    if (ffmpegHasPipewire) return { ...row, selectable: true, reason: row.monitor ? row.reason : '' };
    return { ...row, selectable: false, reason: 'ffmpeg on this machine has no pipewire input, so this source is listed and not opened. A Pulse or ALSA device for the same card can still be selected.' };
  });
}

function pairCardAudio(video, devices) {
  const blob = `${video && video.friendly || ''} ${video && video.name || ''} ${video && video.product || ''}`.toLowerCase();
  const aliases = [];
  if (blob.includes('mirabox')) aliases.push('mirabox', 'macrosilicon');
  for (const word of blob.split(/[^a-z0-9]+/)) {
    if (word.length >= 5 && !['capture', 'camera', 'integrated', 'video', 'webcam'].includes(word)) aliases.push(word);
  }
  const rows = (devices || []).filter((d) => d && d.selectable !== false && !d.monitor && d.backend === 'pulse');
  for (const token of aliases) {
    const hit = rows.find((d) => `${d.name} ${d.label}`.toLowerCase().includes(token));
    if (hit) return hit;
  }
  return null;
}

function remember(devices, row) {
  if (!devices.some((d) => d.id === row.id)) devices.push(row);
}

async function listAudioDevices({ run = exec, env = process.env, ffmpegHasPipewire = false, readFileSync = fs.readFileSync } = {}) {
  const devices = [];
  const notes = [];
  try {
    const pulse = await run(resolveBin('pactl', env), ['list', 'short', 'sources'], env, 4000);
    for (const row of parsePactlSources(pulse.out || '')) remember(devices, row);
    if (!parsePactlSources(pulse.out || '').length && pulse.code) notes.push('pactl ran and listed no Pulse sources.');
  } catch (e) {
    notes.push(e.code === 'ENOENT' ? 'pactl is not on PATH, so Pulse sources were not listed.' : `Pulse source list failed (${e.message}).`);
  }
  try {
    const alsa = await run(resolveBin('arecord', env), ['-l'], env, 4000);
    for (const row of parseArecord(`${alsa.out || ''}\n${alsa.err || ''}`)) remember(devices, row);
  } catch (e) {
    notes.push(e.code === 'ENOENT' ? 'arecord is not on PATH. ALSA capture is read from /proc/asound when that file is present.' : `ALSA capture list failed (${e.message}).`);
  }
  try {
    const pcm = readFileSync('/proc/asound/pcm', 'utf8');
    let cards = '';
    try { cards = readFileSync('/proc/asound/cards', 'utf8'); } catch { cards = ''; }
    for (const row of parseAlsaPcm(pcm, cards)) remember(devices, row);
  } catch {
    notes.push('ALSA cards were not readable in /proc/asound.');
  }
  try {
    const pw = await run(resolveBin('wpctl', env), ['status'], env, 4000);
    for (const row of applyPipewireOpen(parseWpctlSources(pw.out || ''), { ffmpegHasPipewire })) remember(devices, row);
  } catch (e) {
    if (e.code !== 'ENOENT') notes.push(`PipeWire status failed (${e.message}).`);
    else notes.push('wpctl is not on PATH, so PipeWire node names were not listed.');
  }
  if (!devices.length) notes.push('No capture-card audio device or microphone was listed. Nothing is selected by default.');
  const hidden = hideAlsaDuplicates(devices);
  if (hidden.some((row) => row.duplicateOf)) notes.push('Raw ALSA devices that Pulse or PipeWire already expose are hidden.');
  return { devices: hidden, notes, selected: null };
}

function volumeText(percent) {
  const n = Number(percent);
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    throw Object.assign(new Error('Volume is a whole number from 0 to 100.'), { code: 'BAD_VOLUME' });
  }
  return (n / 100).toFixed(2);
}

function inputArgs(device, opts) {
  const asDesktop = !!(opts && opts.desktop);
  if (!device) return null;
  if (device.selectable === false && !(asDesktop && device.monitor)) return null;
  if (device.backend === 'pulse' && device.name && !/[\r\n]/.test(device.name)) return ['-f', 'pulse', '-i', device.name];
  if (device.backend === 'alsa' && device.name && !/[\r\n]/.test(device.name)) return ['-f', 'alsa', '-i', device.name];
  if (device.backend === 'pipewire' && device.nodeId != null && !/[\r\n]/.test(String(device.nodeId))) return ['-f', 'pipewire', '-i', String(device.nodeId)];
  return null;
}

function levelFile(dir, name) {
  if (!dir || /[\s,:'\[\]\\]/.test(dir)) return '';
  return `${dir}/${name}.txt`;
}

function audioBranch(inputIndex, slot, volume, file, outLabel, offsetMs, filters, format) {
  const { audioClockFilter } = require('./sync');
  const { voiceChain, monitorMode } = require('./audio-filters');
  const vol = volumeText(volume);
  const label = outLabel || `a${slot}`;
  const voice = voiceChain(filters);
  const rate = format && Number(format.sampleRate) === 44100 ? 44100 : 48000;
  const layout = (filters && filters.mono) || (format && Number(format.channels) === 1) ? 'mono' : 'stereo';
  const clock = audioClockFilter(offsetMs, rate);
  const chain = voice ? `${clock},${voice}` : clock;
  const head = `[${inputIndex}:a]${chain},aformat=channel_layouts=${layout}`;
  const mode = monitorMode(filters && filters.monitor);
  const encodeVol = mode === 'monitor' ? '0.00' : vol;
  if (mode === 'off') {
    if (!file) return `${head},volume=${encodeVol}[${label}]`;
    return `${head},asplit=2[a${slot}raw][a${slot}mon];[a${slot}mon]astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=${file},anullsink;[a${slot}raw]volume=${encodeVol}[${label}]`;
  }
  const meter = file
    ? `[a${slot}raw]asplit=2[a${slot}enc][a${slot}lvl];[a${slot}lvl]astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=${file},anullsink;`
    : '';
  const encSrc = file ? `[a${slot}enc]` : `[a${slot}raw]`;
  const play = filters && filters.playback;
  const hear = play ? '[ahear]' : `[a${slot}hear]`;
  const tail = play ? '' : `;${hear}anullsink`;
  return `${head},asplit=2[a${slot}raw]${hear};${meter}${encSrc}volume=${encodeVol}[${label}]${tail}`;
}

function lastRms(text) {
  const matches = String(text || '').match(/lavfi\.astats\.Overall\.RMS_level=(-?inf|-?\d+(?:\.\d+)?)/gi);
  if (!matches) return null;
  const raw = matches[matches.length - 1].split('=')[1];
  if (/^-inf$/i.test(raw)) return -120;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function mixAudio({ card, mic, desktop, cardVolume = 100, micVolume = 100, desktopVolume = 100, cardMuted = false, micMuted = false, desktopMuted = false, masterMuted = false, levelDir = '', firstAudioIndex = 1, cardOffsetMs = 0, micOffsetMs = 0, desktopOffsetMs = 0, cardFilters = null, micFilters = null, desktopFilters = null, sampleRate = 48000, channels = 2 } = {}) {
  if (masterMuted) {
    return { inputs: [], filter: '', levels: {}, note: 'Master mute removes audio from the encode. Nothing is played back on this computer.' };
  }
  const chosen = [];
  const format = { sampleRate, channels };
  if (card && !cardMuted && Number(cardVolume) !== 0) chosen.push({ device: card, volume: cardVolume, role: 'capture card', key: 'card', offsetMs: cardOffsetMs, filters: cardFilters });
  if (desktop && !desktopMuted && Number(desktopVolume) !== 0) chosen.push({ device: desktop, volume: desktopVolume, role: 'desktop audio', key: 'desktop', offsetMs: desktopOffsetMs, filters: desktopFilters, desktop: true });
  if (mic && !micMuted && Number(micVolume) !== 0) chosen.push({ device: mic, volume: micVolume, role: 'microphone', key: 'mic', offsetMs: micOffsetMs, filters: micFilters });
  const ids = chosen.map((row) => row.device && row.device.id).filter(Boolean);
  if (new Set(ids).size !== ids.length) {
    return { error: 'Two audio sources are the same device. Pick different devices so one is not opened twice.' };
  }
  const inputs = [];
  const levels = {};
  for (const row of chosen) {
    const args = inputArgs(row.device, { desktop: row.desktop === true });
    if (!args) return { error: `The ${row.role} device cannot be opened. Leave it unselected or pick a listed device.` };
    inputs.push(args);
    levels[row.key] = levelFile(levelDir, row.key);
  }
  if (!inputs.length) {
    return { inputs: [], filter: '', levels: {}, note: 'No audio device is selected, so this encode does not open desktop audio, a microphone, or the capture card’s audio.' };
  }
  const parts = chosen.map((row, i) => audioBranch(firstAudioIndex + i, i, row.volume, levels[row.key], chosen.length === 1 ? 'aout' : `a${i}`, row.offsetMs, row.filters, format));
  const tails = chosen.map((_, i) => `[a${i}]`);
  const filter = chosen.length === 1
    ? parts[0]
    : `${parts.join(';')};${tails.join('')}amix=inputs=${chosen.length}:duration=longest:dropout_transition=0:normalize=0[aout]`;
  return {
    inputs,
    filter,
    levels,
    note: 'Desktop audio, the microphone, and capture-card audio are mixed in the one encode. Each has its own volume and mute. The microphone sync offset is applied before the mix.',
    monitor: chosen.some((row) => row.filters && row.filters.playback),
  };
}

module.exports = {
  parsePactlSources, parseArecord, parseWpctlSources, parseAlsaPcm, applyPipewireOpen, listAudioDevices, mixAudio, volumeText, lastRms, pairCardAudio, friendlyAudioLabel, desktopAudioLabel, defaultDesktopMonitor, hideAlsaDuplicates,
};
