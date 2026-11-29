// Records a horizontal (1920x1080) demo video of the built UI with reel-style
// captions. Uses the fictional demo mailbox from the README screenshots, so no
// real mailbox or personal data appears. Requires Microsoft Edge.
// Run `npm.cmd run build` first. Output: media/bmail-demo.webm (+ .mp4 if
// BMAIL_FFMPEG_DOCKER=1 and the jrottenberg/ffmpeg image is available).
const { chromium } = require('playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { paginateMail } = require('../engine/mail-page.cjs');
const { fixture, root } = require('./capture-readme-screenshots.cjs');

const out = path.resolve(process.env.BMAIL_VIDEO_OUTPUT || 'media');
const size = { width: 1920, height: 1080 };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Caption, cursor and assistant-panel overlay. Everything lives in one fixed
// layer above the app so the app itself is never modified.
const overlay = `
  #demo-layer { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; font-family: "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif; }
  #demo-caption { position: absolute; left: 50%; bottom: 84px; transform: translateX(-50%); width: min(1500px, 90vw); text-align: center; }
  #demo-caption .line { display: inline; font-size: 64px; line-height: 1.25; font-weight: 900; letter-spacing: -0.5px; color: #fff;
    -webkit-text-stroke: 10px #0b1416; paint-order: stroke fill; text-shadow: 0 8px 24px rgb(0 0 0 / .45); }
  #demo-caption .word { display: inline-block; opacity: 0; transform: translateY(18px) scale(.7); animation: pop .32s cubic-bezier(.2,1.6,.4,1) forwards; margin: 0 .14em; }
  #demo-caption .hl { color: #0b1416; -webkit-text-stroke: 0; background: #ffd84d; padding: 0 .22em; border-radius: 14px; text-shadow: none; box-shadow: 0 8px 24px rgb(0 0 0 / .35); }
  #demo-caption .mint { color: #0b1416; -webkit-text-stroke: 0; background: #4fe0c3; padding: 0 .22em; border-radius: 14px; text-shadow: none; box-shadow: 0 8px 24px rgb(0 0 0 / .35); }
  @keyframes pop { to { opacity: 1; transform: none; } }
  #demo-caption.out .word { animation: fade .18s ease-in forwards; }
  @keyframes fade { to { opacity: 0; transform: translateY(-10px) scale(.95); } }
  #demo-cursor { position: absolute; width: 34px; height: 34px; margin: -6px 0 0 -6px; left: 960px; top: 540px; transition: left .7s cubic-bezier(.45,0,.2,1), top .7s cubic-bezier(.45,0,.2,1); filter: drop-shadow(0 4px 8px rgb(0 0 0 / .35)); }
  #demo-cursor.click::after { content: ""; position: absolute; left: -14px; top: -14px; width: 62px; height: 62px; border-radius: 50%; border: 4px solid #4fe0c3; animation: ring .45s ease-out forwards; }
  @keyframes ring { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.3); opacity: 0; } }
  #demo-card { position: absolute; inset: 0; display: grid; place-items: center; background: radial-gradient(circle at 50% 40%, #12494f, #0a1d20 70%); opacity: 0; transition: opacity .45s ease; }
  #demo-card.show { opacity: 1; }
  #demo-card .inner { text-align: center; color: #fff; }
  #demo-card img { width: 150px; height: 150px; filter: drop-shadow(0 18px 40px rgb(0 0 0 / .5)); }
  #demo-card h1 { margin: 34px 0 10px; font-size: 104px; font-weight: 900; letter-spacing: -2px; }
  #demo-card h1 em { font-style: normal; color: #4fe0c3; }
  #demo-card p { margin: 0; font-size: 38px; color: #b8d4d1; font-weight: 600; }
  #demo-card .url { margin-top: 34px; display: inline-block; padding: 14px 30px; border-radius: 999px; background: #4fe0c3; color: #0a1d20; font-size: 34px; font-weight: 800; }
  #demo-chat { position: absolute; right: 70px; top: 120px; width: 760px; border-radius: 22px; background: #fff; color: #1b2430; box-shadow: 0 30px 80px rgb(0 0 0 / .45);
    overflow: hidden; opacity: 0; transform: translateX(60px); transition: opacity .4s ease, transform .5s cubic-bezier(.2,1,.3,1); font-size: 24px; }
  #demo-chat.show { opacity: 1; transform: none; }
  #demo-chat header { padding: 20px 26px; background: #0f3d43; color: #fff; font-weight: 700; display: flex; justify-content: space-between; align-items: center; }
  #demo-chat header small { font-weight: 500; color: #9fd6cd; font-size: 18px; }
  #demo-chat .body { padding: 24px 26px 28px; display: grid; gap: 18px; }
  #demo-chat .q { justify-self: end; max-width: 85%; background: #e6f4f1; border-radius: 18px 18px 4px 18px; padding: 14px 18px; }
  #demo-chat .tool { justify-self: start; font-size: 18px; font-family: Consolas, monospace; color: #2b6c64; background: #eef6f5; border: 1px solid #cfe6e2; border-radius: 10px; padding: 8px 12px; opacity: 0; transition: opacity .3s; }
  #demo-chat .tool.show { opacity: 1; }
  #demo-chat .a { line-height: 1.45; min-height: 3em; }
  #demo-chat .a b { color: #0f3d43; }
`;

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const timelineFile = path.join(out, 'voice', 'timeline.json');
  if (!fs.existsSync(timelineFile)) throw new Error('Run node scripts/demo-voiceover.cjs --prepare first.');
  const timeline = JSON.parse(fs.readFileSync(timelineFile, 'utf8'));
  const server = http.createServer((request, response) => {
    const file = path.resolve(root, '.' + new URL(request.url, 'http://localhost').pathname);
    if (file !== root && !file.startsWith(root + path.sep)) { response.writeHead(403).end(); return; }
    const target = file === root ? path.join(root, 'index.html') : file;
    response.setHeader('Content-Type', target.endsWith('.js') ? 'text/javascript' : target.endsWith('.css') ? 'text/css' : target.endsWith('.svg') ? 'image/svg+xml' : target.endsWith('.png') ? 'image/png' : 'text/html');
    fs.createReadStream(target).on('error', () => response.writeHead(404).end()).pipe(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const logo = 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, '..', 'src-tauri', 'icons', 'app.svg')).toString('base64');

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, colorScheme: 'light', timezoneId: 'Europe/London', locale: 'en-GB',
    recordVideo: { dir: out, size } });
  const recordingStarted = Date.now();
  const page = await context.newPage();
  page.on('pageerror', error => console.error('page error:', error.message));
  await page.exposeFunction('fixtureMailPage', (rows, options) => paginateMail(rows, options));
  await page.addInitScript(fx => {
    if (window.top !== window) return;
    localStorage.setItem('bmail-pane-sizes', JSON.stringify({ mailRatio: 0.56 }));
    const data = fx.data; data.schedule = fx.schedule; data.scheduleInstalled = true;
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }, invoke: async (name, args) => {
      if (name.startsWith('plugin:')) return;
      switch (name) {
        case 'get_dashboard': return structuredClone(data);
        case 'get_mail_page': return window.fixtureMailPage(data.localStats.recent.filter(m => !args.folder || m.folder === args.folder), args);
        case 'get_saved_mail': return data.localStats.recent.filter(m => m.backedUp && (!args.folder || m.folder === args.folder));
        case 'get_saved_message': return fx.message;
        case 'get_mail_insights': return structuredClone(fx.insights);
        case 'get_desktop_preferences': return { closeToTray: true, scheduledBackupsEnabled: true, cloudBackupsEnabled: true };
        case 'get_microsoft_sign_in_status': return { available: false };
        case 'manage_schedule': return structuredClone(fx.schedule);
        case 'cloud_dropbox': return { ...data.cloudDropbox };
        case 'cloud_drive': return { ...data.cloudDrive };
        case 'cloud_icloud': return { ...data.cloudIcloud };
        case 'run_action': return args.action === 'new-mail' ? JSON.stringify({ folders: [{ name: 'INBOX', newMessages: 1 }] }) : 'ok';
        default: return;
      }
    } };
  }, fixture);

  await page.goto(url);
  await page.locator('.app-logo').waitFor();
  await page.evaluate(({ css, logo }) => {
    const style = document.createElement('style'); style.textContent = css; document.head.append(style);
    const layer = document.createElement('div'); layer.id = 'demo-layer';
    layer.innerHTML = `<div id="demo-card"><div class="inner"></div></div><div id="demo-chat"></div><div id="demo-caption"></div>
      <svg id="demo-cursor" viewBox="0 0 24 24"><path d="M3 2l17 9-7 2-3 7z" fill="#fff" stroke="#0b1416" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
    document.body.append(layer);
    window.__demoLogo = logo;
  }, { css: overlay, logo });

  // Narration: every line is spoken by the voice over and shown as a caption
  // with the same words, each word popping in when it is spoken. The moment a
  // line starts is recorded so the mixer places its audio at the same time.
  const marks = {}; let trimStart = 0;
  const now = () => (Date.now() - recordingStarted) / 1000 - trimStart;
  const say = async (name, { caption = true } = {}) => {
    const line = timeline[name];
    if (!line) throw new Error(`No voice line "${name}". Run: node scripts/demo-voiceover.cjs --prepare`);
    marks[name] = Number(now().toFixed(3));
    if (caption) await page.evaluate(words => {
      const box = document.querySelector('#demo-caption');
      (window.__captionTimers || []).forEach(clearTimeout);
      window.__captionTimers = [];
      // Reel-style chunks: at most 5 words, breaking after punctuation.
      const chunks = [];
      let chunk = [];
      words.forEach(word => { chunk.push(word); if (chunk.length === 5 || /[,.?!]$/.test(word.text)) { chunks.push(chunk); chunk = []; } });
      if (chunk.length) chunks.push(chunk);
      const start = performance.now();
      const at = (seconds, fn) => window.__captionTimers.push(setTimeout(fn, Math.max(0, seconds * 1000 - (performance.now() - start))));
      chunks.forEach(group => at(group[0].t, () => {
        box.className = '';
        box.innerHTML = '<span class="line">' + group.map(word => `<span class="word ${word.cls}" style="animation-play-state:paused">${word.text}</span>`).join('') + '</span>';
        box.querySelectorAll('.word').forEach((element, i) => at(group[i].t, () => { element.style.animationPlayState = 'running'; }));
      }));
    }, line.words);
    return wait(line.duration * 1000 + 250);
  };
  const clearCaption = async () => { await page.evaluate(() => document.querySelector('#demo-caption').classList.add('out')); await wait(220); };
  const point = async (locator, click = true) => {
    const box = await locator.boundingBox();
    if (!box) throw new Error('Nothing to point at');
    await page.evaluate(({ x, y }) => { const c = document.querySelector('#demo-cursor'); c.style.left = x + 'px'; c.style.top = y + 'px'; }, { x: box.x + Math.min(box.width / 2, 120), y: box.y + box.height / 2 });
    await wait(780);
    if (click) {
      await page.evaluate(() => { const c = document.querySelector('#demo-cursor'); c.classList.remove('click'); void c.offsetWidth; c.classList.add('click'); });
      await locator.click();
    }
  };
  const card = async (html, show = true) => page.evaluate(({ html, show }) => {
    const el = document.querySelector('#demo-card');
    if (html) el.querySelector('.inner').innerHTML = html.replace('%LOGO%', window.__demoLogo);
    el.classList.toggle('show', show);
    document.querySelector('#demo-cursor').style.visibility = show ? 'hidden' : 'visible';
  }, { html, show });
  const tab = async name => { await point(page.getByRole('tab', { name, exact: true })); await page.getByRole('tabpanel', { name, exact: true }).waitFor(); await wait(500); };
  const scrollWorkspace = async (to, steps = 24) => {
    for (let i = 1; i <= steps; i++) { await page.evaluate(([t, k, n]) => { const p = document.querySelector('.mail-workspace'); p.scrollTop = p.scrollTop + (t - p.scrollTop) * (k / n); }, [to, i, steps]); await wait(28); }
  };

  // Sync marker: a brief solid magenta screen. Finding it in the recording gives
  // the exact offset between this script's clock and video time, so captions
  // and voice line up to the frame.
  await page.evaluate(() => { const s = document.createElement('div'); s.id = 'demo-sync'; s.style.cssText = 'position:fixed;inset:0;background:#ff00ff;z-index:2147483647'; document.body.append(s); });
  await wait(600);
  // The recording can begin while the marker is already showing, so its end
  // (the switch away from magenta) is the edge that gets timed.
  await page.evaluate(() => { document.querySelector('#demo-sync').remove(); return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  const syncWall = (Date.now() - recordingStarted) / 1000;

  // 1. Hook (the title card shows the narrated words)
  await card('<img src="%LOGO%" alt=""><h1>Your email.<br><em>On your own disk.</em></h1><p>Free, open-source email backup for Windows</p>');
  trimStart = (Date.now() - recordingStarted) / 1000;
  await wait(300);
  await say('hook', { caption: false });
  await wait(300);
  await card(null, false);
  await wait(400);

  // 2. Backup + reader
  const backup = say('backup');
  await point(page.locator('.folder-row', { hasText: 'INBOX' }).first());
  await point(page.getByText('Flight confirmation: LHR → SFO').first());
  await page.getByRole('region', { name: 'Email preview' }).waitFor();
  await backup;
  await clearCaption();

  // 3. Search
  await page.keyboard.press('Control+k');
  await wait(300);
  const search = say('search');
  await point(page.locator('.search-filters [data-filter="mails"]'));
  await page.locator('#universal-search-input').focus();
  for (const ch of 'invoice') { await page.keyboard.type(ch); await wait(90); }
  await search;
  await wait(500);
  await page.keyboard.press('Escape');
  await clearCaption();

  // 4. Insights: awaiting reply
  await tab('Insights');
  await page.locator('.insight-tiles').waitFor();
  const replies = say('replies');
  await point(page.locator('.insight-mail').first(), false);
  await point(page.locator('.insight-mail').nth(1), false);
  await replies;
  await wait(300);
  await clearCaption();

  // 5. Insights: charts
  const charts = say('charts');
  const target = await page.evaluate(() => { const p = document.querySelector('.mail-workspace'); const c = document.querySelector('.insight-grid .insight-card:nth-child(2)'); return c.getBoundingClientRect().top - p.getBoundingClientRect().top + p.scrollTop - 64; });
  await scrollWorkspace(target);
  await point(page.locator('.insight-bars li').nth(2), false);
  await point(page.locator('.insight-bars').nth(1).locator('li').first(), false);
  await charts;
  await wait(300);
  await clearCaption();
  await scrollWorkspace(0, 12);

  // 6. Ask your email with AI (neutral MCP client panel, demo answer)
  await page.evaluate(() => {
    const chat = document.querySelector('#demo-chat');
    chat.innerHTML = `<header><span>Your AI assistant</span><small>connected to Bmail via MCP</small></header>
      <div class="body"><div class="q">What did Sam ask me about quarterly planning?</div>
      <div class="tool">⚙ bmail · search_emails("quarterly planning")</div><div class="a"></div></div>`;
    chat.classList.add('show');
  });
  const ai = say('ai');
  await wait(900);
  await page.evaluate(() => document.querySelector('#demo-chat .tool').classList.add('show'));
  await wait(500);
  const answer = 'Sam Carter emailed you on <b>19 Nov</b> asking you to <b>review the draft roadmap</b> and <b>confirm the Q1 priorities</b> before Thursday’s meeting. You haven’t replied yet.';
  const tokens = answer.split(/(\s+)/);
  for (let i = 1; i <= tokens.length; i += 2) {
    await page.evaluate(html => { document.querySelector('#demo-chat .a').innerHTML = html; }, tokens.slice(0, i).join(''));
    await wait(45);
  }
  await ai;
  await clearCaption();
  await say('local');
  await clearCaption();
  await page.evaluate(() => document.querySelector('#demo-chat').classList.remove('show'));
  await wait(400);

  // 7. Scheduler
  await tab('Scheduler');
  await say('scheduler');
  await wait(200);
  await clearCaption();

  // 8. Dark mode + privacy
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await tab('Home');
  await say('privacy');
  await wait(200);
  await clearCaption();

  // 9. Call to action (the end card shows the narrated words)
  await card('<img src="%LOGO%" alt=""><h1>Bmail</h1><p>Back up your email. Ask it anything.</p><div class="url">github.com/ayusht9/bmail</div>');
  await wait(400);
  await say('cta', { caption: false });
  await wait(1400);

  const video = page.video();
  await context.close();
  await browser.close();
  server.close();
  const webm = path.join(out, 'bmail-demo.webm');
  fs.renameSync(await video.path(), webm);
  fs.writeFileSync(path.join(out, 'scenes.json'), JSON.stringify(marks, null, 2));
  console.log('saved', webm, 'trim start', trimStart.toFixed(2) + 's', 'scenes', JSON.stringify(marks));

  if (process.env.BMAIL_FFMPEG_DOCKER === '1') {
    // Find where the magenta sync marker ends (the first frame after a
    // strongly magenta one, high U and V) to convert script time to video time.
    const probe = spawnSync('docker', ['run', '--rm', '-v', `${out}:/w`, 'jrottenberg/ffmpeg:6.0-ubuntu', '-hide_banner', '-t', '15', '-i', '/w/bmail-demo.webm',
      '-vf', 'signalstats,metadata=print:file=-', '-an', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    let marker = null;
    let time = null;
    let u = 0;
    let seen = false;
    for (const line of (probe.stdout || '').split('\n')) {
      const frame = /pts_time:([\d.]+)/.exec(line);
      if (frame) { time = Number(frame[1]); continue; }
      const uavg = /signalstats\.UAVG=([\d.]+)/.exec(line);
      if (uavg) { u = Number(uavg[1]); continue; }
      const vavg = /signalstats\.VAVG=([\d.]+)/.exec(line);
      if (!vavg) continue;
      const magenta = u > 190 && Number(vavg[1]) > 200;
      if (magenta) seen = true;
      else if (seen) { marker = time; break; }
    }
    if (marker === null) throw new Error('Sync marker not found in the recording.');
    const offset = marker - syncWall;
    const cut = trimStart + offset;
    console.log(`sync marker at ${marker.toFixed(3)}s of video; clock offset ${offset.toFixed(3)}s; cutting at ${cut.toFixed(3)}s`);
    // H.264 MP4 for social platforms, trimmed to start on the title card.
    execFileSync('docker', ['run', '--rm', '-v', `${out}:/w`, 'jrottenberg/ffmpeg:6.0-ubuntu', '-y', '-loglevel', 'error',
      '-ss', cut.toFixed(3), '-i', '/w/bmail-demo.webm', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-r', '30', '-movflags', '+faststart', '/w/bmail-demo.mp4'], { stdio: 'inherit', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    console.log('saved', path.join(out, 'bmail-demo.mp4'));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
