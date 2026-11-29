// Insights tab: mailbox analytics computed locally from the email index.
// Charts are single-series bars in the accent color; exact values are always
// printed beside each bar so nothing depends on reading the bar length alone.

const percent = share => `${Math.round(share * 100)}%`;

function barRows(items, { label, value, detail, title, escape, number }) {
  const max = Math.max(1, ...items.map(value));
  return `<ol class="insight-bars">${items.map(item => {
    const amount = value(item);
    return `<li title="${escape(title(item))}"><span class="insight-bar-label">${escape(label(item))}</span>`
      + `<span class="insight-bar-track" aria-hidden="true"><span class="insight-bar-fill" style="width:${Math.max(amount ? 2 : 0, amount / max * 100).toFixed(1)}%"></span></span>`
      + `<span class="insight-bar-value">${number(amount)}${detail ? `<small>${escape(detail(item))}</small>` : ''}</span></li>`;
  }).join('')}</ol>`;
}

function monthChart(months, escape, number) {
  const max = Math.max(1, ...months.map(month => month.count));
  const name = month => new Date(month.month + '-01T00:00:00Z').toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' });
  return `<div class="insight-months" role="list">${months.map(month => {
    const full = new Date(month.month + '-01T00:00:00Z').toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return `<div class="insight-month" role="listitem" title="${escape(`${full}: ${month.count} received`)}"><span class="insight-month-value">${month.count ? number(month.count) : ''}</span>`
      + `<span class="insight-month-track" aria-hidden="true"><span class="insight-month-fill" style="height:${(month.count / max * 100).toFixed(1)}%"></span></span>`
      + `<span class="insight-month-name">${escape(name(month))}</span><span class="sr-only">${escape(full)}: ${number(month.count)} received</span></div>`;
  }).join('')}</div>`;
}

const card = (title, body, wide = false, note = '') =>
  `<section class="insight-card${wide ? ' wide' : ''}"><header><h3>${title}</h3>${note ? `<p>${note}</p>` : ''}</header>${body}</section>`;

export function insightsView(state, escape, date, number) {
  const header = (subtitle, refreshing) => `<div class="insights-header"><div><h2>Insights</h2><p>${subtitle}</p></div>`
    + `<button type="button" data-action="refresh-insights" ${refreshing ? 'disabled aria-busy="true"' : ''}>${refreshing ? '<span class="spinner" aria-hidden="true"></span> Analysing…' : 'Refresh'}</button></div>`;
  if (state.loading && !state.data) {
    return `<div class="insights">${header('Analysing your saved mail. The first run builds a local index and can take up to a minute.', true)}`
      + `<div class="insights-loading" role="status"><span class="spinner" aria-hidden="true"></span> Reading saved emails…</div></div>`;
  }
  if (state.error && !state.data) {
    return `<div class="insights">${header('Insights could not be prepared.', false)}<aside class="notice error" role="alert">${escape(state.error)}</aside></div>`;
  }
  const data = state.data;
  if (!data || data.empty || !data.totals?.emails) {
    return `<div class="insights">${header(escape(data?.reason || 'Back up your mailbox to see insights.'), false)}</div>`;
  }
  const t = data.totals;
  const range = t.firstAt && t.lastAt ? `${date(t.firstAt)} – ${date(t.lastAt)}` : '';
  const tiles = [
    ['Emails received', number(t.received)], ['Sent by you', number(t.sent)],
    ['Different senders', number(t.senders)], ['Awaiting your reply', number(t.needsReply)],
  ].map(([label, value]) => `<div class="insight-tile"><span>${label}</span><strong>${value}</strong></div>`).join('');

  const replies = data.needsReply.length
    ? `<ul class="insight-list">${data.needsReply.map(item => `<li><button type="button" class="insight-mail" data-action="open-insight-mail" data-file="${escape(item.file || '')}" data-id="${escape(item.id)}">`
      + `<span class="insight-mail-top"><strong>${escape(item.subject)}</strong><span class="insight-age">${item.waitingDays === null ? '' : item.waitingDays === 0 ? 'Today' : `${item.waitingDays} day${item.waitingDays === 1 ? '' : 's'}`}</span></span>`
      + `<span class="insight-mail-meta">${escape(item.from)}${item.receivedAt ? ` · ${date(item.receivedAt)}` : ''} · ${escape(item.folder || '')}</span>`
      + (item.excerpt ? `<span class="insight-excerpt">${escape(item.excerpt)}</span>` : '')
      + `<span class="insight-reasons">${item.reasons.map(reason => `<span>${escape(reason)}</span>`).join('')}</span></button></li>`).join('')}</ul>`
    : '<p class="insight-empty">Nothing is waiting for your reply in the last 45 days.</p>';

  const senders = data.topSenders.length ? barRows(data.topSenders, { escape, number,
    label: item => item.name, value: item => item.count, detail: item => item.category,
    title: item => `${item.name}${item.address ? ` <${item.address}>` : ''}: ${item.count} emails${item.lastAt ? `, latest ${date(item.lastAt)}` : ''}` })
    : '<p class="insight-empty">No received mail yet.</p>';

  const categories = barRows(data.categories.filter(item => item.count), { escape, number,
    label: item => item.name, value: item => item.count, detail: item => percent(item.share),
    title: item => `${item.name}: ${item.count} emails (${percent(item.share)})` });

  const topics = data.topics.length
    ? `<ol class="insight-topics">${data.topics.map(item => `<li title="${escape(item.examples.join('\n'))}"><strong>${escape(item.topic)}</strong>`
      + `<span>${number(item.threads)} conversations · ${number(item.messages)} emails${item.lastAt ? ` · latest ${date(item.lastAt)}` : ''}</span>`
      + `<small>${escape(item.examples[0] || '')}</small></li>`).join('')}</ol>`
    : '<p class="insight-empty">Not enough conversations yet to find recurring topics.</p>';

  const threads = data.busiestThreads.length
    ? `<ul class="insight-list compact">${data.busiestThreads.map(item => `<li><button type="button" class="insight-mail" data-action="open-insight-mail" data-file="${escape(item.file || '')}" data-id="${escape(item.id)}">`
      + `<span class="insight-mail-top"><strong>${escape(item.subject)}</strong><span class="insight-age">${number(item.messages)} emails</span></span>`
      + `<span class="insight-mail-meta">${number(item.participants)} participant${item.participants === 1 ? '' : 's'}${item.lastAt ? ` · latest ${date(item.lastAt)}` : ''}</span></button></li>`).join('')}</ul>`
    : '<p class="insight-empty">No multi-message conversations yet.</p>';

  return `<div class="insights">${header(`${number(t.emails)} saved emails${range ? ` · ${range}` : ''}`, state.loading)}`
    + (state.error ? `<aside class="notice error" role="alert">${escape(state.error)}</aside>` : '')
    + `<div class="insight-tiles">${tiles}</div>`
    + `<div class="insight-grid">`
    + card('Awaiting your reply', replies, true, 'Recent mail from people, sent to you, that asks something and has no later reply from you.')
    + card('Top senders', senders)
    + card('Categories', categories, false, 'Received mail, sorted by local rules.')
    + card('Most discussed topics', topics, false, 'Recurring subject phrases across your conversations.')
    + card('Busiest conversations', threads)
    + card('Mail received per month', monthChart(data.months, escape, number), true)
    + `</div><p class="insights-footnote">Computed on this computer from your saved mail. Nothing is sent anywhere.</p></div>`;
}
