'use strict';

const WRITERS = ['kick', 'twitch', 'youtube'];
const MANUAL = ['rumble', 'x'];

function buildStreamUpdate({ title, game, picked, connected }) {
  const on = connected && typeof connected === 'object' ? connected : {};
  const platforms = WRITERS.concat(MANUAL).filter((id) => on[id]);
  const category = {};
  const chosen = picked && typeof picked === 'object' ? picked : {};
  for (const id of WRITERS) {
    const row = chosen[id];
    if (row && row.id) category[id] = { id: String(row.id), name: String(row.name || game || '') };
  }
  const name = String(game || '').trim();
  return {
    title: String(title || '').trim(),
    platforms,
    category,
    game: name ? { name } : undefined,
  };
}

const streamFormApi = { WRITERS, MANUAL, buildStreamUpdate };
if (typeof module !== 'undefined' && module.exports) module.exports = streamFormApi;
else window.OffBrandStreamForm = streamFormApi;
