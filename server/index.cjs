const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readMail = require('../engine/read-mail.cjs');
const { atomicWrite } = require('../engine/backup.cjs');
const mcp = require('../engine/mcp-server.cjs');
const { mailInsights } = require('../engine/mail-insights.cjs');

const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const ENGINE_DIR = path.join(ROOT_DIR, 'engine');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

function resolveBaseRoot() {
  const configured = process.env.BMAIL_DATA_DIR || process.env.MAIL_VAULT_DATA_DIR;
  if (configured) return path.resolve(configured);
  if (fs.existsSync('/data')) return '/data';
  return ROOT_DIR;
}

const BASE_ROOT = resolveBaseRoot();
fs.mkdirSync(BASE_ROOT, { recursive: true });

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

let activeProcess = null;
let lastLaunchError = null;
let lastScheduleTickMinute = '';

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function inside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function sanitizeAccountName(email) {
  const normalized = String(email || '').trim().toLowerCase();
  let name = '';
  for (const byte of Buffer.from(normalized, 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (/[a-z0-9@._+-]/.test(ch)) name += ch;
    else name += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  if (name.endsWith('.')) name = name.slice(0, -1) + '%2E';
  return name || 'account';
}

function accountsDir() {
  return path.join(BASE_ROOT, 'accounts');
}

function accountFolder(email) {
  return path.join(accountsDir(), sanitizeAccountName(email));
}

function listAccounts() {
  const dir = accountsDir();
  if (!fs.existsSync(dir)) return [];
  const emails = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const cfg = readJson(path.join(dir, entry.name, 'backup-config.json'));
    if (cfg?.user) emails.push(cfg.user);
  }
  return emails.sort((a, b) => a.localeCompare(b));
}

function activeAccountEmail() {
  const settings = readJson(path.join(BASE_ROOT, 'app-settings.json'));
  if (settings?.activeAccount) return settings.activeAccount;
  const legacy = readJson(path.join(BASE_ROOT, 'active-account.json'));
  if (legacy?.email) return legacy.email;
  const accounts = listAccounts();
  return accounts[0] || null;
}

function setActiveAccount(email) {
  atomicWrite(
    path.join(BASE_ROOT, 'app-settings.json'),
    JSON.stringify({ activeAccount: email || null }, null, 2) + '\n'
  );
}

function resolveDataRoot() {
  const active = activeAccountEmail();
  if (active) {
    const dir = accountFolder(active);
    if (fs.existsSync(dir)) return dir;
  }
  if (fs.existsSync(path.join(BASE_ROOT, 'backup-config.json'))) return BASE_ROOT;
  return BASE_ROOT;
}

function backupRootOf(dataRoot) {
  const config = readJson(path.join(dataRoot, 'backup-config.json'), {});
  const dir = config?.backupDirectory || 'backups';
  return path.resolve(dataRoot, dir);
}

function processRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isBackupActive(backupRoot) {
  if (activeProcess && activeProcess.exitCode === null) return true;
  const lock = readJson(path.join(backupRoot, '.backup.lock'));
  if (lock?.pid && processRunning(lock.pid)) return true;
  const progressPath = path.join(backupRoot, 'progress.json');
  try {
    const stat = fs.statSync(progressPath);
    const ageMs = Date.now() - stat.mtimeMs;
    const progress = readJson(progressPath);
    return (
      ageMs < 20000 &&
      ['running', 'paused', 'stopping', 'retrying'].includes(progress?.state) &&
      processRunning(progress?.pid)
    );
  } catch {
    return false;
  }
}

function localStatistics(manifest) {
  let bytes = 0;
  let messages = 0;
  const folders = [];
  const recent = [];
  for (const folder of Object.values(manifest?.folders || {})) {
    const name = folder?.name || 'Unknown';
    let count = 0;
    let size = 0;
    for (const record of Object.values(folder?.messages || {})) {
      if (record?.complete === false) continue;
      count += 1;
      size += Number(record?.bytes || 0);
      if (record?.backedUpAt) {
        recent.push({
          folder: name,
          file: record.file,
          subject: record.subject,
          sender: record.sender,
          backedUpAt: record.backedUpAt,
        });
      }
    }
    bytes += size;
    messages += count;
    folders.push({ name, messages: count, bytes: size });
  }
  recent.sort((a, b) => String(b.backedUpAt).localeCompare(String(a.backedUpAt)));
  return { messages, bytes, folders, recent: recent.slice(0, 10) };
}

function latestLog(dataRoot) {
  const logsDir = path.join(dataRoot, 'logs');
  if (!fs.existsSync(logsDir)) return null;
  const entries = fs
    .readdirSync(logsDir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.log'))
    .map(e => {
      const full = path.join(logsDir, e.name);
      return { name: e.name, full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => a.mtime - b.mtime);
  const latest = entries.pop();
  if (!latest) return null;
  const content = fs.readFileSync(latest.full, 'utf8');
  const lines = content.split(/\r?\n/).slice(-80).join('\n');
  return { name: latest.name, tail: lines };
}

function getCredentials(dataRoot) {
  const credPath = path.join(dataRoot, '.private', 'credentials.json');
  return readJson(credPath);
}

function saveCredentials(dataRoot, user, password) {
  const privDir = path.join(dataRoot, '.private');
  fs.mkdirSync(privDir, { recursive: true, mode: 0o700 });
  const credPath = path.join(privDir, 'credentials.json');
  atomicWrite(credPath, JSON.stringify({ user, password }, null, 2) + '\n');
  try {
    fs.chmodSync(credPath, 0o600);
  } catch { /* chmod may be a no-op on Windows */ }
}

function desktopPreferences() {
  const prefs = readJson(path.join(BASE_ROOT, 'desktop-settings.json'), {});
  return {
    closeToTray: false,
    scheduledBackupsEnabled: prefs?.scheduledBackupsEnabled !== false,
    cloudBackupsEnabled: prefs?.cloudBackupsEnabled !== false,
  };
}

function saveDesktopPreferences(prefs) {
  const next = {
    closeToTray: Boolean(prefs?.closeToTray),
    scheduledBackupsEnabled: prefs?.scheduledBackupsEnabled !== false,
    cloudBackupsEnabled: prefs?.cloudBackupsEnabled !== false,
  };
  atomicWrite(path.join(BASE_ROOT, 'desktop-settings.json'), JSON.stringify(next, null, 2) + '\n');
  return next;
}

function getDashboard() {
  const dataRoot = resolveDataRoot();
  const config = readJson(path.join(dataRoot, 'backup-config.json'), {});
  const user = config?.user || 'Set up your mailbox';
  const backupRoot = backupRootOf(dataRoot);
  const manifest = readJson(path.join(backupRoot, 'manifest.json'));
  const folders = manifest?.folders || {};
  const totalMessages = Object.values(folders).reduce(
    (sum, folder) => sum + Object.keys(folder?.messages || {}).length,
    0
  );
  const mailboxStatus = readJson(path.join(backupRoot, 'mailbox-status.json'));
  if (mailboxStatus?.folders && Array.isArray(mailboxStatus.folders)) {
    mailboxStatus.folders = mailboxStatus.folders.map(({ uids, newUids, ...rest }) => rest);
  }
  const historyPath = path.join(backupRoot, 'history.json');
  const history = readJson(historyPath, []);
  const creds = getCredentials(dataRoot);
  const schedule = readJson(path.join(dataRoot, 'backup-schedule.json'));
  let mailIndexStamp = null;
  try {
    const stat = fs.statSync(path.join(backupRoot, 'mail-index.json'));
    mailIndexStamp = `${stat.size}:${Math.trunc(stat.mtimeMs * 1e6)}`;
  } catch { /* no index yet */ }

  const lock = readJson(path.join(backupRoot, '.backup.lock'));
  const metadataCheck = lock?.kind === 'metadata';
  const backupRunning = !metadataCheck && isBackupActive(backupRoot);
  const launchError = lastLaunchError;
  lastLaunchError = null;

  return {
    cloudDrive: { connected: false, supported: false },
    cloudDropbox: { connected: false, supported: false },
    cloudIcloud: { connected: false, supported: false },
    mailIndexStamp,
    user,
    host: config?.host || 'imap.gmail.com',
    port: Number(config?.port || 993),
    credentialReady: Boolean(config?.user && creds?.password),
    scheduleInstalled: Boolean(schedule && schedule.enabled !== false),
    schedule: schedule || null,
    hasManifest: Boolean(manifest),
    totalMessages,
    folderCount: Object.keys(folders).length,
    localStats: localStatistics(manifest),
    mailboxStatus: mailboxStatus || null,
    lastRun: readJson(path.join(backupRoot, 'last-run.json')),
    history: Array.isArray(history) ? history : [],
    historyError: null,
    latestLog: latestLog(dataRoot),
    progress: readJson(path.join(backupRoot, 'progress.json')),
    backupRunning,
    launchError,
    backupOptions: config?.backupOptions || {
      folders: [],
      dateFrom: null,
      dateTo: null,
      maxMessages: null,
    },
    mailboxes: readJson(path.join(backupRoot, 'mailboxes.json')),
    controlRequest: readJson(path.join(backupRoot, 'control.json')),
    accounts: listAccounts(),
    dataDirectory: dataRoot,
    migrationNotice: null,
  };
}

function configureMailbox(settings) {
  const user = String(settings?.user || '').trim();
  const host = String(settings?.host || '').trim();
  const port = Number(settings?.port || 993);
  const password = String(settings?.password || '').trim();
  if (!user || !user.includes('@')) throw new Error('Enter your complete email address.');
  if (!host) throw new Error('Enter a valid IMAP server hostname.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a TLS port between 1 and 65535.');
  if (/gmail\.com$/i.test(host) && port !== 993) throw new Error('Gmail requires TLS port 993. Port 25 cannot receive Gmail backups.');
  if (/mail\.me\.com$/i.test(host) && port !== 993) throw new Error('iCloud Mail requires TLS port 993.');
  if (!password) throw new Error('Enter your application-specific password. Spaces between Google app-password groups are accepted.');

  const root = accountFolder(user);
  fs.mkdirSync(root, { recursive: true });
  const existing = readJson(path.join(root, 'backup-config.json'), {});
  if (existing?.user && existing.user.toLowerCase() !== user.toLowerCase()) {
    throw new Error('These settings belong to a different mailbox. Add a separate account to keep existing backups safe.');
  }
  const config = {
    ...existing,
    user,
    host,
    port,
    backupDirectory: existing?.backupDirectory || 'backups',
    backupOptions: existing?.backupOptions || {
      folders: [],
      dateFrom: null,
      dateTo: null,
      maxMessages: null,
    },
  };
  atomicWrite(path.join(root, 'backup-config.json'), JSON.stringify(config, null, 2) + '\n');
  saveCredentials(root, user, password);
  setActiveAccount(user);
  return 'Mailbox saved. You can start your first backup.';
}

function spawnEngine(dataRoot, engineArgs = [], extraEnv = {}) {
  const config = readJson(path.join(dataRoot, 'backup-config.json'));
  if (!config?.user) throw new Error('Configure your mailbox before starting a backup.');
  const creds = getCredentials(dataRoot);
  if (!creds?.password && !engineArgs.includes('--verify') && !engineArgs.includes('--organize')) {
    throw new Error('Mailbox credentials are missing. Save your app password in Account settings.');
  }
  const backupRoot = backupRootOf(dataRoot);
  if (isBackupActive(backupRoot)) {
    throw new Error('A backup or verification is already running.');
  }
  const logsDir = path.join(dataRoot, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logStream = fs.createWriteStream(path.join(logsDir, `${stamp}.log`), { flags: 'a' });

  const child = spawn(process.execPath, [path.join(ENGINE_DIR, 'backup.cjs'), ...engineArgs], {
    cwd: dataRoot,
    env: {
      ...process.env,
      MAIL_VAULT_DATA_DIR: dataRoot,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  if (creds?.password) {
    child.stdin.write(JSON.stringify({ user: creds.user || config.user, password: creds.password }));
  }
  child.stdin.end();
  return child;
}

function runEngineAndWait(dataRoot, engineArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawnEngine(dataRoot, engineArgs);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.on('error', err => reject(err));
    child.on('close', code => {
      const lines = output.trim().split(/\r?\n/).filter(Boolean);
      const lastLine = lines.at(-1) || '';
      if (code === 0) resolve(lastLine || 'Done.');
      else reject(new Error(lastLine || 'Action failed. Check logs for details.'));
    });
  });
}

function startBackup(message) {
  const dataRoot = resolveDataRoot();
  const extraEnv = {};
  if (message) {
    extraEnv.BMAIL_BACKUP_MESSAGE = JSON.stringify(message);
  }
  const child = spawnEngine(dataRoot, [], extraEnv);
  activeProcess = child;
  child.on('close', code => {
    if (activeProcess === child) activeProcess = null;
    if (code !== 0) lastLaunchError = 'Backup exited with an error. Check the latest log.';
  });
  return 'Backup started. Progress will appear here.';
}

async function runAction(action) {
  const dataRoot = resolveDataRoot();
  const map = {
    folders: '--list-folders',
    stats: '--check-mailbox',
    'new-mail': '--new-mail',
    verify: '--verify',
    organize: '--organize',
  };
  const flag = map[action];
  if (!flag) throw new Error(`Unknown action: ${action}`);
  const result = await runEngineAndWait(dataRoot, [flag]);
  if (action === 'new-mail') {
    const snapshot = readJson(path.join(backupRootOf(dataRoot), 'new-mail-status.json'));
    if (!snapshot) throw new Error('Mailbox check produced no result.');
    return JSON.stringify({
      checkedAt: snapshot.checkedAt,
      folders: Array.isArray(snapshot.folders)
        ? snapshot.folders.map(folder => ({ name: folder.name, newMessages: folder.newMessages }))
        : [],
    });
  }
  return result;
}

function saveBackupOptions(options) {
  const dataRoot = resolveDataRoot();
  const configPath = path.join(dataRoot, 'backup-config.json');
  const config = readJson(configPath);
  if (!config) throw new Error('Configure your mailbox first.');
  config.backupOptions = options;
  atomicWrite(configPath, JSON.stringify(config, null, 2) + '\n');
  return 'Backup options saved.';
}

function controlBackup(command, runId) {
  const dataRoot = resolveDataRoot();
  const backupRoot = backupRootOf(dataRoot);
  fs.mkdirSync(backupRoot, { recursive: true });
  atomicWrite(
    path.join(backupRoot, 'control.json'),
    JSON.stringify({ runId, command, updatedAt: new Date().toISOString() }, null, 2) + '\n'
  );
  return `Backup ${command} requested.`;
}

function manageSchedule(action, schedule) {
  const dataRoot = resolveDataRoot();
  const schedulePath = path.join(dataRoot, 'backup-schedule.json');
  if (action === 'remove') {
    if (fs.existsSync(schedulePath)) fs.unlinkSync(schedulePath);
    return { installed: false, enabled: false };
  }
  if (action === 'pause' || action === 'resume') {
    const current = readJson(schedulePath);
    if (!current) throw new Error('No schedule is saved.');
    current.enabled = action === 'resume';
    atomicWrite(schedulePath, JSON.stringify(current, null, 2) + '\n');
    return current;
  }
  if (action === 'save') {
    const next = { ...schedule, enabled: true, updatedAt: new Date().toISOString() };
    atomicWrite(schedulePath, JSON.stringify(next, null, 2) + '\n');
    return next;
  }
  throw new Error(`Unsupported schedule action: ${action}`);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

async function handleInvoke(command, args = {}) {
  const dataRoot = resolveDataRoot();
  switch (command) {
    case 'finish_startup':
      return null;
    case 'get_desktop_preferences':
      return desktopPreferences();
    case 'save_desktop_preferences':
      return saveDesktopPreferences(args.preferences);
    case 'get_dashboard':
      return getDashboard();
    case 'configure_mailbox':
      return configureMailbox(args.settings);
    case 'switch_account':
      if (!listAccounts().includes(args.email)) throw new Error('That account has not been added to Bmail.');
      setActiveAccount(args.email);
      return null;
    case 'remove_mailbox': {
      const target = accountFolder(args.email);
      if (!fs.existsSync(target)) throw new Error('That mailbox has already been removed.');
      if (isBackupActive(backupRootOf(target))) throw new Error('Finish or stop the current backup before removing this mailbox.');
      const retired = path.join(BASE_ROOT, 'retired-accounts', `${sanitizeAccountName(args.email)}-${Date.now()}`);
      fs.mkdirSync(path.dirname(retired), { recursive: true });
      fs.renameSync(target, retired);
      const next = listAccounts().find(email => email !== args.email) || null;
      setActiveAccount(next);
      return `Mailbox removed. Local emails and account data are kept at ${retired}.`;
    }
    case 'save_backup_options':
      return saveBackupOptions(args.options);
    case 'start_backup':
      return startBackup(args.message || null);
    case 'run_action':
      return runAction(args.action);
    case 'control_backup':
      return controlBackup(args.command, args.runId);
    case 'get_mail_page':
      return readMail.handle(
        {
          kind: 'page',
          folder: args.folder ?? null,
          query: args.query ?? '',
          filters: args.filters ?? null,
          includeSenders: Boolean(args.includeSenders),
          page: args.page || 1,
          pageSize: args.pageSize || 50,
          sortColumn: args.sortColumn || 'sentAt',
          sortDirection: args.sortDirection || 'desc',
        },
        dataRoot
      );
    case 'get_mail_insights':
      return mailInsights(dataRoot);
    case 'get_saved_mail':
      return readMail.handle({ kind: 'list', folder: args.folder ?? null }, dataRoot);
    case 'get_saved_message':
      return readMail.handle({ kind: 'message', file: args.file }, dataRoot);
    case 'watch_mail':
      return readJson(path.join(backupRootOf(dataRoot), 'new-mail-status.json'));
    case 'manage_schedule':
      return manageSchedule(args.action, args.schedule);
    case 'set_mail_badge':
      return null;
    case 'test_notification':
      return 'Browser mode uses in-app notifications.';
    case 'get_microsoft_sign_in_status':
      return { configured: false, signedIn: false };
    case 'begin_outlook_sign_in':
      throw new Error('Microsoft OAuth sign-in is only available in the Windows desktop app.');
    case 'cloud_drive':
    case 'cloud_dropbox':
    case 'cloud_icloud':
      throw new Error('Cloud sync providers require the Windows desktop app. Backups in Docker are saved directly to your mounted /data folder.');
    case 'open_directory':
      throw new Error(`Files are stored directly on your host filesystem via the Docker volume mounted at ${dataRoot}.`);
    default:
      throw new Error(`Unsupported command: ${command}`);
  }
}

function handleExport(reqUrl, res) {
  const folder = reqUrl.searchParams.get('folder') || null;
  const file = reqUrl.searchParams.get('file') || null;
  if (Boolean(folder) === Boolean(file)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Choose an email or folder to download.' }));
    return;
  }
  const dataRoot = resolveDataRoot();
  const backupRoot = backupRootOf(dataRoot);
  const manifest = readJson(path.join(backupRoot, 'manifest.json'));
  if (!manifest) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No saved emails are available.' }));
    return;
  }
  const matched = [];
  for (const entry of Object.values(manifest.folders || {})) {
    if (folder && entry?.name !== folder) continue;
    for (const record of Object.values(entry?.messages || {})) {
      if (record?.complete === false || !record?.file) continue;
      if (file && record.file !== file) continue;
      const source = path.resolve(backupRoot, record.file);
      if (!inside(backupRoot, source) || !source.toLowerCase().endsWith('.eml') || !fs.existsSync(source)) continue;
      matched.push({ name: path.basename(source), source });
    }
  }
  if (!matched.length) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No saved emails are available to download.' }));
    return;
  }
  if (file) {
    const safeName = matched[0].name.replace(/[^a-zA-Z0-9._-]/g, '_');
    res.writeHead(200, {
      'Content-Type': 'message/rfc822',
      'Content-Disposition': `attachment; filename="${safeName}"`,
    });
    fs.createReadStream(matched[0].source).pipe(res);
    return;
  }
  const zip = buildZip(matched.map(item => ({ name: item.name, data: fs.readFileSync(item.source) })));
  const safeFolder = folder.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'emails';
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${safeFolder}.zip"`,
    'Content-Length': zip.length,
  });
  res.end(zip);
}

function serveStatic(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const candidate = path.resolve(DIST_DIR, '.' + cleanPath);
  const filePath = candidate.startsWith(DIST_DIR) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
    ? candidate
    : path.join(DIST_DIR, 'index.html');
  if (!fs.existsSync(filePath)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Frontend build not found. Run npm run build.');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function startScheduler() {
  const timer = setInterval(() => {
    const prefs = desktopPreferences();
    if (!prefs.scheduledBackupsEnabled) return;
    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const minuteKey = `${now.toISOString().slice(0, 10)}T${hhmm}`;
    if (minuteKey === lastScheduleTickMinute) return;
    lastScheduleTickMinute = minuteKey;

    const dataRoot = resolveDataRoot();
    const schedule = readJson(path.join(dataRoot, 'backup-schedule.json'));
    if (!schedule || schedule.enabled === false || schedule.time !== hhmm) return;
    const backupRoot = backupRootOf(dataRoot);
    if (isBackupActive(backupRoot)) return;
    try {
      const child = spawnEngine(dataRoot, ['--scheduled']);
      activeProcess = child;
      child.on('close', () => {
        if (activeProcess === child) activeProcess = null;
      });
    } catch (err) {
      console.error('Scheduled backup failed to start:', err.message);
    }
  }, 15000);
  timer.unref();
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (reqUrl.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, dataDir: BASE_ROOT }));
    return;
  }
  if (reqUrl.pathname === '/api/export' && req.method === 'GET') {
    handleExport(reqUrl, res);
    return;
  }
  if (reqUrl.pathname === '/api/invoke' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const { command, args } = JSON.parse(raw || '{}');
      const result = await handleInvoke(command, args);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: error?.message || 'Command failed.' }));
    }
    return;
  }
  if (reqUrl.pathname === '/mcp' && mcpHttp) {
    mcpHttp(req, res).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
    return;
  }
  serveStatic(reqUrl.pathname, res);
});

// Email RAG + MCP: indexes saved mail in the background and keeps it current
// as backups add mail. Disable with BMAIL_MCP=off.
let mcpHttp = null;
if (process.env.BMAIL_MCP !== 'off') {
  const knowledge = mcp.createKnowledge(BASE_ROOT);
  mcpHttp = mcp.createHttpHandler(mcp.createMcpHandler(knowledge), mcp.loadToken(BASE_ROOT));
}

startScheduler();
server.listen(PORT, HOST, () => {
  console.log(`Bmail web server listening on http://${HOST}:${PORT} (data: ${BASE_ROOT})`);
  if (mcpHttp) console.log(`MCP endpoint: http://${HOST}:${PORT}/mcp (bearer token in ${process.env.BMAIL_MCP_TOKEN ? 'BMAIL_MCP_TOKEN' : path.join(BASE_ROOT, 'mcp-token.txt')})`);
});
