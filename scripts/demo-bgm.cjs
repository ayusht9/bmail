// Synthesizes an original, royalty-free background track for the demo video:
// an upbeat 112 BPM loop (pad, arpeggio, bass, soft kick and hats) over a
// I-V-vi-IV progression in C. Pure JavaScript; writes 16-bit stereo WAV.
// Usage: node scripts/demo-bgm.cjs [seconds] [output.wav]
const fs = require('node:fs');
const path = require('node:path');

const RATE = 44100;
const seconds = Number(process.argv[2] || 48);
const output = path.resolve(process.argv[3] || 'media/bgm.wav');
const BPM = 112;
const beat = 60 / BPM;
const bar = beat * 4;
const total = Math.ceil(seconds * RATE);
const left = new Float32Array(total);
const right = new Float32Array(total);
const midi = n => 440 * 2 ** ((n - 69) / 12);

// C, G, Am, F (one bar each)
const chords = [[60, 64, 67], [55, 59, 62], [57, 60, 64], [53, 57, 60]];
const roots = [36, 31, 33, 29];

// Deterministic noise so every render is identical.
let seed = 1234567;
const noise = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2147483648 - 1; };

function add(startSec, lengthSec, render, pan = 0) {
  const start = Math.floor(startSec * RATE);
  const length = Math.floor(lengthSec * RATE);
  const l = Math.cos((pan + 1) * Math.PI / 4);
  const r = Math.sin((pan + 1) * Math.PI / 4);
  for (let i = 0; i < length && start + i < total; i++) {
    const v = render(i / RATE, i);
    left[start + i] += v * l;
    right[start + i] += v * r;
  }
}

const bars = Math.ceil(seconds / bar);
for (let b = 0; b < bars; b++) {
  const t0 = b * bar;
  const chord = chords[b % 4];
  const intro = b < 2; // first two bars: pad and arp only, the beat drops in after

  // Warm pad: a few soft harmonics per note, slow swell, slightly detuned stereo.
  for (const [k, note] of chord.entries()) {
    const f = midi(note);
    add(t0, bar + 0.4, t => {
      const env = Math.min(1, t / 0.35) * Math.min(1, (bar + 0.4 - t) / 0.4);
      const tone = Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(2 * Math.PI * f * 2.003 * t) + 0.12 * Math.sin(2 * Math.PI * f * 3.01 * t);
      return 0.055 * env * tone;
    }, k === 0 ? -0.4 : k === 2 ? 0.4 : 0);
  }

  // Plucky arpeggio in eighth notes, alternating sides.
  const pattern = [0, 1, 2, 1, 0, 2, 1, 2].map(i => chord[i] + 12);
  pattern.forEach((note, i) => {
    const f = midi(note);
    add(t0 + i * beat / 2, beat * 0.9, t => {
      const env = Math.exp(-t * 9);
      const tri = 2 / Math.PI * Math.asin(Math.sin(2 * Math.PI * f * t));
      return 0.09 * env * (tri + 0.3 * Math.sin(4 * Math.PI * f * t));
    }, i % 2 ? 0.35 : -0.35);
  });

  if (intro) continue;

  // Bass on beats 1 and 3, plus a push on the "and" of 4.
  for (const [offset, length] of [[0, beat * 1.6], [beat * 2, beat * 1.3], [beat * 3.5, beat * 0.45]]) {
    const f = midi(roots[b % 4]);
    add(t0 + offset, length, t => 0.16 * Math.exp(-t * 2.2) * Math.min(1, t / 0.01) * (Math.sin(2 * Math.PI * f * t) + 0.25 * Math.sin(4 * Math.PI * f * t)));
  }

  for (let q = 0; q < 4; q++) {
    // Soft kick on every beat.
    add(t0 + q * beat, 0.35, t => {
      const f = 45 + 75 * Math.exp(-t * 28);
      return 0.33 * Math.exp(-t * 9) * Math.sin(2 * Math.PI * f * t);
    });
    // Off-beat closed hat (high-passed noise).
    let previous = 0;
    add(t0 + q * beat + beat / 2, 0.06, t => { const n = noise(); const hp = n - previous; previous = n; return 0.05 * Math.exp(-t * 60) * hp; }, 0.2);
    // Light clap on 2 and 4.
    if (q % 2) add(t0 + q * beat, 0.18, t => 0.07 * Math.exp(-t * 22) * noise(), -0.1);
  }
}

// Fade in/out, gentle soft clip, normalize.
const fadeIn = 1.5 * RATE;
const fadeOut = 3 * RATE;
let peak = 0;
for (let i = 0; i < total; i++) {
  const gain = Math.min(1, i / fadeIn) * Math.min(1, (total - i) / fadeOut);
  left[i] = Math.tanh(left[i] * gain * 1.2);
  right[i] = Math.tanh(right[i] * gain * 1.2);
  peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
}
const scale = 0.89 / (peak || 1);

const data = Buffer.alloc(total * 4);
for (let i = 0; i < total; i++) {
  data.writeInt16LE(Math.round(left[i] * scale * 32767), i * 4);
  data.writeInt16LE(Math.round(right[i] * scale * 32767), i * 4 + 2);
}
const header = Buffer.alloc(44);
header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * 4, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34);
header.write('data', 36); header.writeUInt32LE(data.length, 40);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, Buffer.concat([header, data]));
console.log(`saved ${output} (${seconds}s, ${BPM} BPM)`);
