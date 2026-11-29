// Voice over for the demo video (smallest.ai TTS), kept in sync with captions.
//
//   node scripts/demo-voiceover.cjs --prepare
//     Generates one clip per line of scripts/demo-script.cjs (cached in
//     media/voice/), measures when each word is spoken from the pauses in the
//     audio, and writes media/voice/timeline.json for the recorder.
//   node scripts/demo-voiceover.cjs
//     Mixes the clips onto media/bmail-demo.mp4 at the exact moments the
//     recorder showed each caption (media/scenes.json), plus optional ducked
//     background music. Output: media/bmail-demo-voiceover.mp4.
//
// Needs SMALLEST_API_KEY (prepare only) and the jrottenberg/ffmpeg Docker image.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { script, plain, words } = require('./demo-script.cjs');

const media = path.resolve(process.env.BMAIL_VIDEO_OUTPUT || 'media');
const VOICE = process.env.BMAIL_VOICE || 'johnny';
const MODEL = 'lightning_v3.1_pro';
const SPEED = Number(process.env.BMAIL_VOICE_SPEED || 1.05);
const FFMPEG_IMAGE = 'jrottenberg/ffmpeg:6.0-ubuntu';

const docker = (args, options = {}) => execFileSync('docker', ['run', '--rm', '-v', `${media}:/w`, ...args],
  { env: { ...process.env, MSYS_NO_PATHCONV: '1' }, ...options });
const duration = file => Number(docker(['--entrypoint', 'ffprobe', FFMPEG_IMAGE, '-v', 'error', '-show_entries', 'format=duration',
  '-of', 'csv=p=0', `/w/${file}`]).toString().trim());

async function speak(text, file) {
  const response = await fetch('https://api.smallest.ai/waves/v1/tts', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.SMALLEST_API_KEY}`, 'Content-Type': 'application/json', Accept: 'audio/wav' },
    body: JSON.stringify({ text, voice_id: VOICE, model: MODEL, sample_rate: 44100, speed: SPEED, output_format: 'wav' }),
  });
  if (!response.ok) throw new Error(`smallest.ai returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
  fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
}

// Speech segments (between pauses) in a clip.
function speech(file, length, minPause) {
  const result = spawnSync('docker', ['run', '--rm', '-v', `${media}:/w`, FFMPEG_IMAGE, '-hide_banner', '-i', `/w/${file}`,
    '-af', `silencedetect=noise=-38dB:d=${minPause}`, '-f', 'null', '-'], { env: { ...process.env, MSYS_NO_PATHCONV: '1' }, encoding: 'utf8' });
  const log = (result.stdout || '') + (result.stderr || '');
  const silences = [];
  let open = null;
  for (const line of log.split('\n')) {
    const start = /silence_start: ([\d.]+)/.exec(line);
    const end = /silence_end: ([\d.]+)/.exec(line);
    if (start) open = Number(start[1]);
    if (end) { silences.push([open ?? 0, Number(end[1])]); open = null; }
  }
  if (open !== null) silences.push([open, length]);
  const segments = [];
  let cursor = 0;
  for (const [s, e] of silences) { if (s - cursor > 0.05) segments.push([cursor, s]); cursor = e; }
  if (length - cursor > 0.05) segments.push([cursor, length]);
  return segments;
}

// Word start times: phrases (split at punctuation) are matched to the speech
// segments between pauses; words inside a phrase are spread by length.
function timeWords(file, length, markup) {
  const list = words(markup);
  const phrases = [];
  let current = [];
  list.forEach(word => { current.push(word); if (/[,.?!]$/.test(word.text)) { phrases.push(current); current = []; } });
  if (current.length) phrases.push(current);
  const spread = (group, start, end) => {
    const weight = word => word.text.replace(/[^\p{L}\p{N}]/gu, '').length + 2;
    const total = group.reduce((sum, word) => sum + weight(word), 0);
    let acc = 0;
    for (const word of group) { word.t = Number((start + (acc / total) * (end - start)).toFixed(3)); acc += weight(word); }
  };
  for (const minPause of [0.12, 0.09, 0.16, 0.22, 0.3, 0.07]) {
    const segments = speech(file, length, minPause);
    if (segments.length === phrases.length) {
      phrases.forEach((group, i) => spread(group, segments[i][0], segments[i][1]));
      return { words: list, method: `${segments.length} pauses matched` };
    }
  }
  const segments = speech(file, length, 0.12);
  spread(list, segments[0]?.[0] || 0, segments.at(-1)?.[1] || length);
  return { words: list, method: 'proportional (pauses did not match phrases)' };
}

async function prepare() {
  if (!process.env.SMALLEST_API_KEY) throw new Error('Set SMALLEST_API_KEY first.');
  fs.mkdirSync(path.join(media, 'voice'), { recursive: true });
  const timeline = {};
  for (const [name, markup] of script) {
    const text = plain(markup);
    const hash = crypto.createHash('sha1').update([VOICE, MODEL, SPEED, text].join('|')).digest('hex').slice(0, 10);
    const file = `voice/${name}-${hash}.wav`;
    if (!fs.existsSync(path.join(media, file))) { process.stdout.write(`generating ${name}… `); await speak(text, path.join(media, file)); console.log('done'); }
    const length = duration(file);
    const { words: timed, method } = timeWords(file, length, markup);
    timeline[name] = { file, duration: Number(length.toFixed(3)), words: timed };
    console.log(`${name.padEnd(9)} ${length.toFixed(2)}s  ${method}`);
  }
  fs.writeFileSync(path.join(media, 'voice', 'timeline.json'), JSON.stringify(timeline, null, 2));
  console.log('saved', path.join(media, 'voice', 'timeline.json'));
}

function mix() {
  const timeline = JSON.parse(fs.readFileSync(path.join(media, 'voice', 'timeline.json'), 'utf8'));
  const starts = JSON.parse(fs.readFileSync(path.join(media, 'scenes.json'), 'utf8'));
  const clips = Object.entries(timeline).filter(([name]) => starts[name] !== undefined)
    .map(([name, line]) => ({ name, file: line.file, start: starts[name], length: line.duration }));
  for (const clip of clips) console.log(`${clip.name.padEnd(9)} at ${clip.start.toFixed(2)}s for ${clip.length.toFixed(2)}s`);
  const inputs = clips.flatMap(clip => ['-i', `/w/${clip.file}`]);
  const chains = clips.map((clip, i) => `[${i + 1}:a]aresample=44100,adelay=${Math.round(clip.start * 1000)}:all=1[v${i}]`);
  const voice = `${clips.map((_, i) => `[v${i}]`).join('')}amix=inputs=${clips.length}:normalize=0`;
  let filter;
  const bgm = process.env.BMAIL_BGM || 'bgm.wav';
  if (process.env.BMAIL_BGM !== 'off' && fs.existsSync(path.join(media, bgm))) {
    // Background music well under the voice, ducked further while speech plays.
    const level = Number(process.env.BMAIL_BGM_LEVEL || 0.06);
    inputs.push('-i', `/w/${bgm}`);
    filter = `${chains.join(';')};${voice},asplit=2[vo][key];`
      + `[${clips.length + 1}:a]aresample=44100,volume=${level}[bg];`
      + `[bg][key]sidechaincompress=threshold=0.02:ratio=4:attack=15:release=450:makeup=1[bgd];`
      + `[vo][bgd]amix=inputs=2:normalize=0:duration=first,loudnorm=I=-14:TP=-1.5:LRA=11,apad[aout]`;
    console.log(`background music: ${bgm} at volume ${level}, ducked under speech`);
  } else {
    filter = `${chains.join(';')};${voice},loudnorm=I=-14:TP=-1.5:LRA=11,apad[aout]`;
  }
  docker([FFMPEG_IMAGE, '-y', '-loglevel', 'error', '-i', '/w/bmail-demo.mp4', ...inputs, '-filter_complex', filter,
    '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', '/w/bmail-demo-voiceover.mp4'], { stdio: 'inherit' });
  console.log('saved', path.join(media, 'bmail-demo-voiceover.mp4'));
}

(process.argv.includes('--prepare') ? prepare() : Promise.resolve().then(mix))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
