const fs = require('node:fs');
const path = require('node:path');
const { FLAGS, openIndex, syncIndex } = require('./rag-index.cjs');

// Mailbox insights computed from the local retrieval index: top senders,
// categories, recurring topics, busy threads and mail that awaits a reply.
// Everything is derived locally with transparent rules; nothing leaves the PC.
const DAY = 86400000;
const CATEGORIES = ['Work', 'Personal', 'Marketing', 'Newsletter', 'OTP & security', 'Finance & orders', 'Notifications', 'Social'];
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'zoho.com', 'rediffmail.com', 'gmx.com', 'yandex.com']);
const SOCIAL = /(^|\.)(linkedin\.com|facebookmail\.com|facebook\.com|instagram\.com|twitter\.com|x\.com|quora\.com|reddit\.com|redditmail\.com|youtube\.com|pinterest\.com|discord\.com|whatsapp\.com|snapchat\.com|tiktok\.com)$/;
const OTP = /\b(otp|one[- ]time (pass(word|code)|code|pin)|verification code|verify your|security code|login code|sign[- ]?in code|2fa|two[- ]factor|passcode|authentication code|confirm your (email|account)|password reset|reset your password|new (sign[- ]?in|login)|two[- ]step|security info|security alert|account security)\b/i;
const NOREPLY = /(no-?reply|do-?not-?reply|donotreply|mailer-daemon|notifications?|alerts?|bounces?)/i;
const FINANCE = /\b(invoice|receipt|payment|paid|order (confirmed|placed|#|no)|your order|transaction|statement|debited|credited|refund|bill|emi|upi|purchase|shipped|delivered|out for delivery|subscription renew|salary|payslip)\b/i;
const PROMO = /(\d+\s?% off|\bsale\b|\boffers?\b|\bdiscount|\bdeals?\b|\bcoupon|limited time|\bshop now|\bbuy now|\bexclusive\b|free shipping|\bsave (up to )?(rs|₹|\$|\d)|cashback|last chance|\bhurry\b|\bwebinar\b|\bregister now|\bfree trial|\bupgrade (now|to)\b)/i;
const NEWSLETTER = /\b(newsletter|digest|weekly|monthly|edition|issue #?\d+|roundup|bulletin|what's new|this week in)\b/i;
const AUTOMATED_SUBJECT = /\b(alert|notification|report|reminder|automated|auto-generated|system generated|status|scheduled|monitoring)\b/i;
const QUESTION = /\?|\b((please|kindly|pls) (confirm|share|send|let|update|revert|reply|respond|review|approve|check|provide|advise|clarify|suggest)|could you|can you|would you|will you|let me know|let us know|revert|confirm|awaiting|waiting for your|request you|need your|your (input|feedback|approval|response|confirmation|inputs)|share (the|your)|send (me|us|the)|update (me|us)|any update|follow(ing)? up)\b/i;
const SKIP_FOLDERS = /^(trash|deleted|bin|spam|junk|\[gmail\]\/(trash|spam|bin))/i;
const SENT_FOLDERS = /(^|\/)(sent|sent items|sent mail|sent messages)$/i;
const STOP = new Set(('a an and are as at be but by can for from has have how i if in into is it its me my of on or our so that the their them '
  + 'there these they this to was we were what when where which who why will with you your about after all also any been before being both '
  + 'did do does dear hi hello regards thanks thank team mail email emails message please kindly fw fwd re reg ref sub subject your new get '
  + 'via per day days today tomorrow week month year am pm dated date no not one two three out up off more most just only now very well '
  + 'shall should would could may might must need needs here than then too own same other such some each every').split(' '));

const lower = value => String(value || '').toLowerCase();
const domainOf = address => lower(address).split('@')[1] || '';
const normalizeSubject = subject => String(subject || '').replace(/^\s*((re|fw|fwd|aw|sv|wg|tr)\s*(\[\d+\])?\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim();
const displayName = sender => String(sender || '').replace(/<[^>]*>/g, '').replace(/"/g, '').trim();

// Body text without links, divider lines and classification/disclaimer
// banners, so a "?" in a URL never counts as a question.
function readableText(text) {
  return String(text || '')
    .replace(/<?\b(https?:\/\/|www\.)\S+>?/gi, ' ')
    .replace(/\[cid:[^\]]*\]/gi, ' ')
    .replace(/[_=\-*~]{4,}/g, ' ')
    .replace(/\?{2,}/g, ' ')
    .replace(/\bneed help\?/gi, ' ')
    .replace(/[^.\n]*\bclassified as (internal|public|confidential|restricted)\b[^.\n]*\.?/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}

function backupRoot(data) {
  let config = {};
  try { config = JSON.parse(fs.readFileSync(path.join(data, 'backup-config.json'), 'utf8').trimStart()); } catch { /* defaults */ }
  return { root: path.resolve(data, config.backupDirectory || 'backups'), self: lower(config.user) };
}

function categorize(doc, text, self) {
  const subject = doc.subject || '';
  const domain = domainOf(doc.from_addr);
  const flags = (doc.flags || 0) | (NOREPLY.test(lower(doc.from_addr).split('@')[0]) ? FLAGS.noreply : 0);
  const head = subject + '\n' + text.slice(0, 1500);
  if (OTP.test(subject) || (/\bcode\b/i.test(subject) && /\b\d{4,8}\b/.test(head))) return 'OTP & security';
  if (SOCIAL.test(domain)) return 'Social';
  if (FINANCE.test(subject)) return 'Finance & orders';
  const bulk = flags & (FLAGS.list | FLAGS.bulk);
  if (bulk) return PROMO.test(head) && !NEWSLETTER.test(subject) ? 'Marketing' : 'Newsletter';
  if (flags & (FLAGS.auto | FLAGS.noreply)) return AUTOMATED_SUBJECT.test(subject) || !PROMO.test(head) ? 'Notifications' : 'Marketing';
  if (PROMO.test(subject)) return 'Marketing';
  const selfDomain = domainOf(self);
  if (selfDomain && !FREE_MAIL.has(selfDomain)) return 'Work';
  return domain && !FREE_MAIL.has(domain) && AUTOMATED_SUBJECT.test(subject) ? 'Notifications' : 'Personal';
}

function topicTerms(subject, exclude = new Set()) {
  const words = (lower(normalizeSubject(subject)).replace(/\[[^\]]*\]/g, ' ').match(/[\p{L}][\p{L}\p{N}&'-]*/gu) || [])
    .map(word => word.replace(/^['-]+|['-]+$/g, ''))
    .filter(word => word.length > 2 && !STOP.has(word) && !exclude.has(word) && !/^\d/.test(word));
  const terms = new Set(words);
  for (let i = 0; i + 1 < words.length; i++) terms.add(words[i] + ' ' + words[i + 1]);
  return terms;
}

function topTopics(threads, limit = 10) {
  const counts = new Map();
  for (const thread of threads) {
    for (const term of thread.terms) {
      const entry = counts.get(term) || { term, threads: 0, messages: 0, last: 0, examples: [] };
      entry.threads++; entry.messages += thread.messages; entry.last = Math.max(entry.last, thread.last);
      if (entry.examples.length < 3) entry.examples.push(thread.subject);
      counts.set(term, entry);
    }
  }
  const ranked = [...counts.values()].filter(entry => entry.threads >= 2)
    .map(entry => ({ ...entry, score: entry.threads * (entry.term.includes(' ') ? 1.6 : 1) + entry.messages * 0.1 }))
    .sort((a, b) => b.score - a.score);
  const chosen = [];
  for (const entry of ranked) {
    // Skip a word already covered by a chosen phrase (or vice versa) with similar reach.
    if (chosen.some(other => (other.term.includes(entry.term) || entry.term.includes(other.term)) && other.threads >= entry.threads * 0.7)) continue;
    // Phrases that share a word and come from the same conversations are one topic.
    const words = new Set(entry.term.split(' '));
    if (chosen.some(other => other.threads === entry.threads && other.examples[0] === entry.examples[0] && other.term.split(' ').some(word => words.has(word)))) continue;
    chosen.push(entry);
    if (chosen.length === limit) break;
  }
  return chosen.map(({ term, threads, messages, last, examples }) => ({ topic: term, threads, messages, lastAt: last ? new Date(last).toISOString() : null, examples }));
}

function computeInsights(root, self, { now = Date.now() } = {}) {
  const db = openIndex(root);
  let docs;
  try {
    docs = db.prepare(`SELECT d.*, (SELECT text FROM chunks c WHERE c.doc_id=d.id ORDER BY ord LIMIT 1) AS first_text FROM docs d`).all();
  } finally { db.close(); }
  const fromMe = doc => !!self && lower(doc.from_addr) === self;
  const visible = docs.filter(doc => !SKIP_FOLDERS.test(doc.folder || ''));
  const received = visible.filter(doc => !fromMe(doc) && !SENT_FOLDERS.test(doc.folder || ''));
  const sent = docs.filter(doc => fromMe(doc) || SENT_FOLDERS.test(doc.folder || ''));
  for (const doc of docs) doc.category = fromMe(doc) ? null : categorize(doc, doc.first_text || '', self);

  // Senders
  const senders = new Map();
  for (const doc of received) {
    const key = lower(doc.from_addr) || lower(displayName(doc.sender)) || 'unknown';
    const entry = senders.get(key) || { address: doc.from_addr || '', name: displayName(doc.sender) || doc.from_addr || 'Unknown sender', count: 0, lastAt: 0, categories: new Map() };
    entry.count++; entry.lastAt = Math.max(entry.lastAt, doc.sent_at || 0);
    entry.categories.set(doc.category, (entry.categories.get(doc.category) || 0) + 1);
    senders.set(key, entry);
  }
  const topSenders = [...senders.values()].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt).slice(0, 10)
    .map(entry => ({ name: entry.name, address: entry.address, count: entry.count, lastAt: entry.lastAt ? new Date(entry.lastAt).toISOString() : null,
      category: [...entry.categories].sort((a, b) => b[1] - a[1])[0][0] }));

  // Categories
  const categoryCounts = new Map(CATEGORIES.map(name => [name, 0]));
  for (const doc of received) categoryCounts.set(doc.category, categoryCounts.get(doc.category) + 1);
  const categories = [...categoryCounts].map(([name, count]) => ({ name, count, share: received.length ? count / received.length : 0 }))
    .sort((a, b) => b.count - a.count);

  // Threads (conversation key, falling back to the normalized subject)
  const threadOf = doc => doc.thread_key || 'subject:' + lower(normalizeSubject(doc.subject));
  const threads = new Map();
  for (const doc of visible.concat(sent.filter(doc => SKIP_FOLDERS.test(doc.folder || '')))) {
    const key = threadOf(doc);
    const entry = threads.get(key) || { key, subject: normalizeSubject(doc.subject) || 'No subject', docs: [], people: new Set() };
    entry.docs.push(doc); entry.people.add(lower(doc.from_addr));
    threads.set(key, entry);
  }
  // Your own name appears throughout your mail and is never a topic.
  const ownNames = new Set([self.split('@')[0], ...sent.map(doc => displayName(doc.sender))].join(' ').toLowerCase().match(/\p{L}{3,}/gu) || []);
  const conversational = new Set(['Work', 'Personal', null]);
  const discussion = [...threads.values()].filter(thread => thread.docs.some(doc => conversational.has(doc.category)))
    .map(thread => ({ subject: thread.subject, messages: thread.docs.length, terms: topicTerms(thread.subject, ownNames),
      last: Math.max(...thread.docs.map(doc => doc.sent_at || 0)) }));
  const topics = topTopics(discussion);
  const busiestThreads = [...threads.values()].filter(thread => thread.docs.length >= 2)
    .sort((a, b) => b.docs.length - a.docs.length || Math.max(...b.docs.map(d => d.sent_at || 0)) - Math.max(...a.docs.map(d => d.sent_at || 0)))
    .slice(0, 8).map(thread => {
      const latest = thread.docs.reduce((a, b) => ((b.sent_at || 0) > (a.sent_at || 0) ? b : a));
      return { subject: thread.subject, messages: thread.docs.length, participants: thread.people.size,
        lastAt: latest.sent_at ? new Date(latest.sent_at).toISOString() : null, id: latest.id, file: latest.file };
    });

  // Awaiting your reply: the latest message from a person in a thread you
  // have not answered since, sent to you directly, that asks for something.
  const needsReply = [];
  if (self) {
    for (const thread of threads.values()) {
      const ordered = thread.docs.slice().sort((a, b) => (a.sent_at || 0) - (b.sent_at || 0));
      const latest = ordered[ordered.length - 1];
      if (!latest || fromMe(latest) || SKIP_FOLDERS.test(latest.folder || '') || SENT_FOLDERS.test(latest.folder || '')) continue;
      if (!['Work', 'Personal'].includes(latest.category)) continue;
      const ageDays = latest.sent_at ? (now - latest.sent_at) / DAY : Infinity;
      if (ageDays > 45) continue;
      const direct = lower(latest.to_addrs).split(/\s+/).includes(self);
      const copied = lower(latest.cc_addrs).split(/\s+/).includes(self);
      if (!direct && !copied) continue;
      const text = readableText(latest.first_text).slice(0, 2000);
      const asks = QUESTION.test(normalizeSubject(latest.subject) + '\n' + text);
      if (!asks) continue;
      const question = /\?/.test(text);
      const reasons = [question ? 'Asks a question' : 'Makes a request', direct ? 'Sent to you directly' : 'You are in Cc', 'No reply from you yet'];
      const score = (direct ? 2 : 0.5) + (question ? 1 : 0) + Math.max(0, 1 - ageDays / 45);
      needsReply.push({ id: latest.id, file: latest.file, subject: latest.subject || 'No subject', from: displayName(latest.sender) || latest.from_addr,
        address: latest.from_addr, folder: latest.folder, receivedAt: latest.sent_at ? new Date(latest.sent_at).toISOString() : null,
        waitingDays: Number.isFinite(ageDays) ? Math.max(0, Math.floor(ageDays)) : null, reasons, score,
        excerpt: text.slice(0, 220) });
    }
    needsReply.sort((a, b) => b.score - a.score || (b.receivedAt || '').localeCompare(a.receivedAt || ''));
  }

  // Monthly received volume, last 12 months
  const months = [];
  const cursor = new Date(now); cursor.setUTCDate(1); cursor.setUTCHours(0, 0, 0, 0);
  for (let i = 11; i >= 0; i--) {
    const start = Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() - i, 1);
    const end = Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() - i + 1, 1);
    months.push({ month: new Date(start).toISOString().slice(0, 7), count: received.filter(doc => doc.sent_at >= start && doc.sent_at < end).length });
  }

  const dates = docs.map(doc => doc.sent_at).filter(Boolean);
  return {
    account: self || null,
    generatedAt: new Date(now).toISOString(),
    totals: { emails: docs.length, received: received.length, sent: sent.length, senders: senders.size, needsReply: needsReply.length,
      firstAt: dates.length ? new Date(Math.min(...dates)).toISOString() : null, lastAt: dates.length ? new Date(Math.max(...dates)).toISOString() : null },
    topSenders, categories, topics, busiestThreads, needsReply: needsReply.slice(0, 15).map(({ score, ...item }) => item), months,
  };
}

// Brings the index up to date (keyword-only if no model), then reuses cached
// insights until the index changes.
async function mailInsights(data, { now } = {}) {
  const { root, self } = backupRoot(data);
  if (!fs.existsSync(path.join(root, 'manifest.json'))) return { empty: true, reason: 'No emails have been backed up yet.' };
  await syncIndex(root);
  const cacheFile = path.join(root, '.cache', `insights.${process.platform}.json`);
  // The index revision changes whenever mail is added or removed; the date
  // keeps "waiting N days" current.
  const db = openIndex(root);
  let revision;
  try { revision = db.prepare("SELECT value FROM meta WHERE key='revision'").get()?.value || ''; } finally { db.close(); }
  const stamp = `${revision}:${self}:${new Date(now || Date.now()).toISOString().slice(0, 10)}`;
  try { const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (cached.stamp === stamp) return cached.insights; } catch { /* rebuild */ }
  const insights = computeInsights(root, self, { now: now || Date.now() });
  try { fs.writeFileSync(cacheFile, JSON.stringify({ stamp, insights })); } catch { /* cache is optional */ }
  return insights;
}

if (require.main === module) {
  const { dataDirectory } = require('./paths.cjs');
  mailInsights(dataDirectory()).then(result => process.stdout.write(JSON.stringify(result)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { mailInsights, computeInsights, readableText, categorize, topicTerms, topTopics, normalizeSubject, CATEGORIES };
