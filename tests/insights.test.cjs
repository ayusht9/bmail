const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { mailInsights, categorize, topicTerms, normalizeSubject } = require('../engine/mail-insights.cjs');

const ME = 'me@acme.io';
const NOW = Date.parse('2026-11-29T12:00:00Z');

function eml({ from, to = ME, cc, subject, date, body, id, inReplyTo, headers = [] }) {
  return [`From: ${from}`, `To: ${to}`, cc ? `Cc: ${cc}` : null, `Subject: ${subject}`, `Date: ${date}`, `Message-ID: <${id}>`,
    inReplyTo ? `In-Reply-To: <${inReplyTo}>` : null, inReplyTo ? `References: <${inReplyTo}>` : null, ...headers,
    'Content-Type: text/plain; charset=utf-8', '', body].filter(line => line !== null).join('\r\n');
}

function backup(messages) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bmail-insights-'));
  const root = path.join(data, 'backups');
  fs.writeFileSync(path.join(data, 'backup-config.json'), JSON.stringify({ user: ME }));
  const folders = {};
  messages.forEach(([folder, message], index) => {
    const key = folder.toLowerCase();
    folders[key] ||= { name: folder, messages: {} };
    const bytes = Buffer.from(eml(message));
    const rel = `messages/${key}/${index}.eml`;
    fs.mkdirSync(path.join(root, 'messages', key), { recursive: true });
    fs.writeFileSync(path.join(root, rel), bytes);
    folders[key].messages[index + 1] = { file: rel, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), complete: true };
  });
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ version: 1, folders }));
  return data;
}

const day = n => new Date(NOW - n * 86400000).toUTCString();
const corpus = [
  ['INBOX', { from: 'Asha <asha@acme.io>', subject: 'Budget review for Q4', date: day(2), id: 'q1', body: 'Hi, could you share the revised budget numbers by Friday?' }],
  ['INBOX', { from: 'Omar <omar@acme.io>', subject: 'Server migration plan', date: day(5), id: 'm1', body: 'Can you approve the migration window?' }],
  ['Sent', { from: `Me <${ME}>`, to: 'omar@acme.io', subject: 'Re: Server migration plan', date: day(4), id: 'm2', inReplyTo: 'm1', body: 'Approved.' }],
  ['INBOX', { from: 'Omar <omar@acme.io>', subject: 'Server migration plan update', date: day(3), id: 'm3', body: 'FYI the migration is done.' }],
  ['INBOX', { from: 'Shop <deals@shop.example>', subject: 'Flash sale: 50% off everything', date: day(1), id: 's1', body: 'Shop now!', headers: ['List-Unsubscribe: <mailto:u@shop.example>'] }],
  ['INBOX', { from: 'Weekly <news@letter.example>', subject: 'The weekly digest #42', date: day(6), id: 'n1', body: 'Top stories this week?', headers: ['List-Id: <weekly.letter.example>'] }],
  ['INBOX', { from: 'Bank <alerts@bank.example>', subject: 'Your OTP for login is 482913', date: day(1), id: 'o1', body: 'Use 482913. Do not share it?' }],
  ['INBOX', { from: 'GitHub <noreply@github.com>', subject: 'Build report for main', date: day(1), id: 'g1', body: 'All checks passed.' }],
  ['INBOX', { from: 'LinkedIn <invitations@linkedin.com>', subject: 'Priya wants to connect', date: day(2), id: 'l1', body: 'Accept the invitation?' }],
  ['INBOX', { from: 'Store <orders@store.example>', subject: 'Your order #123 has shipped', date: day(3), id: 'f1', body: 'Track your package.' }],
  ['INBOX', { from: 'Asha <asha@acme.io>', subject: 'Re: Budget review for Q4', date: day(1), id: 'q2', inReplyTo: 'q1', cc: ME, to: 'team@acme.io', body: 'Adding a note about the budget review deadline.' }],
  ['Trash', { from: 'Old <old@acme.io>', subject: 'Can you call me?', date: day(1), id: 't1', body: 'Please call me back?' }],
  ['INBOX', { from: 'Asha <asha@acme.io>', subject: 'Budget review follow-up', date: day(60), id: 'q9', body: 'Did you get a chance to look?' }],
  ['INBOX', { from: 'Bank Team <team@bank.example>', subject: 'meet', date: day(2), id: 'u1',
    body: 'This email has been classified as Internal by Sender. Dear Alex, Please join https://teams.microsoft.com/meet/47?p=abc Thanks' }],
];

test('subject normalization and topic terms', () => {
  assert.equal(normalizeSubject('RE: Fwd: Re: Budget review'), 'Budget review');
  const terms = topicTerms('Re: Request for the Budget Review [External]');
  assert.ok(terms.has('budget review'));
  assert.ok(terms.has('budget') && terms.has('request'));
  assert.ok(!terms.has('for') && !terms.has('the') && !terms.has('external'));
  assert.ok(!topicTerms('Alex budget', new Set(['alex'])).has('alex'), 'own name excluded');
});

test('categorize uses headers, sender and subject rules', () => {
  const doc = (over = {}) => ({ subject: '', from_addr: 'x@acme.io', flags: 0, ...over });
  assert.equal(categorize(doc({ subject: 'Your OTP is 1234' }), '', ME), 'OTP & security');
  assert.equal(categorize(doc({ subject: 'Action required for two-step verification', from_addr: 'account-security-noreply@microsoft.com' }), '', ME), 'OTP & security');
  assert.equal(categorize(doc({ from_addr: 'a@linkedin.com', subject: 'New connection' }), '', ME), 'Social');
  assert.equal(categorize(doc({ subject: 'Invoice 42 attached' }), '', ME), 'Finance & orders');
  assert.equal(categorize(doc({ subject: 'Big sale today', flags: 1 }), '', ME), 'Marketing');
  assert.equal(categorize(doc({ subject: 'Monthly newsletter', flags: 1 }), '', ME), 'Newsletter');
  assert.equal(categorize(doc({ subject: 'Build report', from_addr: 'noreply@ci.example' }), '', ME), 'Notifications');
  assert.equal(categorize(doc({ subject: 'Lunch?' }), '', ME), 'Work', 'company mailbox: people mail is Work');
  assert.equal(categorize(doc({ subject: 'Lunch?', from_addr: 'friend@gmail.com' }), '', 'me@gmail.com'), 'Personal');
});

test('insights: senders, categories, topics, threads and replies awaited', async () => {
  const data = backup(corpus);
  const insights = await mailInsights(data, { now: NOW });
  assert.equal(insights.account, ME);
  assert.equal(insights.totals.emails, corpus.length);
  assert.equal(insights.totals.sent, 1);
  assert.equal(insights.topSenders[0].address, 'asha@acme.io');
  assert.equal(insights.topSenders[0].count, 3);

  const count = name => insights.categories.find(item => item.name === name).count;
  assert.equal(count('Marketing'), 1);
  assert.equal(count('Newsletter'), 1);
  assert.equal(count('OTP & security'), 1);
  assert.equal(count('Social'), 1);
  assert.equal(count('Finance & orders'), 1);
  assert.equal(count('Notifications'), 1);
  assert.equal(count('Work'), 6);

  assert.ok(insights.topics.some(topic => /budget|migration/.test(topic.topic)));
  assert.equal(insights.busiestThreads[0].messages, 2);

  // Budget thread: latest message Cc's me and is not a question -> no.
  // Original budget question is superseded by the later message in its thread.
  // Migration was answered; the "update" is FYI only; Trash, bulk, OTP and
  // anything older than 45 days are ignored.
  assert.deepEqual(insights.needsReply.map(item => item.subject), []);

  // A fresh direct question with no reply is detected.
  const data2 = backup([...corpus, ['INBOX', { from: 'Kiran <kiran@acme.io>', subject: 'Access to staging', date: day(1), id: 'k1', body: 'Can you grant me staging access?' }]]);
  const second = await mailInsights(data2, { now: NOW });
  assert.deepEqual(second.needsReply.map(item => item.subject), ['Access to staging']);
  assert.deepEqual(second.needsReply[0].reasons, ['Asks a question', 'Sent to you directly', 'No reply from you yet']);
  assert.equal(second.needsReply[0].waitingDays, 1);
  assert.equal(second.months.length, 12);
  assert.equal(second.months.at(-1).count + second.months.at(-2).count, second.totals.received - 1, 'all but the 60-day-old email fall in the last two months');
});

test('insights report an empty backup clearly', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bmail-insights-empty-'));
  fs.writeFileSync(path.join(data, 'backup-config.json'), JSON.stringify({ user: ME }));
  assert.equal((await mailInsights(data)).empty, true);
});

test('links, banners and plain "please" do not count as asking for a reply', () => {
  const { readableText } = require('../engine/mail-insights.cjs');
  assert.equal(readableText('This email has been classified as Internal by Sender. Hi, join https://x.example/m?p=1 ____ ok'), 'Hi, join ok');
  assert.equal(readableText('Microsoft Teams meeting Join: Meeting ID: 1 2 Need help? | System reference'), 'Microsoft Teams meeting Join: Meeting ID: 1 2 | System reference');
  assert.equal(readableText('Disclaimer: "??????: ?? ????"'), 'Disclaimer: " : "', 'mis-encoded text is not a question');
});
