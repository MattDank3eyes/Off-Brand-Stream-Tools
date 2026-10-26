'use strict';
// One platform order everywhere a list of platforms is shown: alphabetical by display name.
const ORDER = ['antislave', 'kick', 'rumble', 'tiktok', 'twitch', 'x', 'youtube'];
const rank = (p) => { const i = ORDER.indexOf(p); return i < 0 ? ORDER.length : i; };
const sortPlatforms = (list, key = (x) => x) => [...list].sort((a, b) => rank(key(a)) - rank(key(b)));
module.exports = { ORDER, rank, sortPlatforms };
