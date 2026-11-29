// Single source for the demo video's narration: the voice over speaks these
// lines and the on-screen captions show exactly the same words.
// [[...]] highlights words in yellow, {{...}} in mint (captions only).
const script = [
  ['hook', 'Your email. {{On your own disk.}}'],
  ['backup', 'Bmail backs up every email as a [[real file]], right on your PC.'],
  ['search', 'Need something? Find it in {{seconds.}}'],
  ['replies', 'And it knows who is still [[waiting on your reply.]]'],
  ['charts', 'Top senders, hot topics, and mail sorted {{automatically.}}'],
  ['ai', 'Now just {{ask your email anything}}, with AI.'],
  ['local', 'It searches [[locally]], so your mail never leaves your PC.'],
  ['scheduler', 'Backups run {{automatically}}, every night.'],
  ['privacy', 'Read only. Private. [[Free]], and open source.'],
  ['cta', 'Bmail. Back up your email. {{Ask it anything.}}'],
];

const plain = markup => markup.replace(/\[\[|\]\]|\{\{|\}\}/g, '');

// Words with their highlight class, in spoken order.
function words(markup) {
  const out = [];
  const re = /\[\[(.+?)\]\]|\{\{(.+?)\}\}|(\S+)/g;
  let match;
  while ((match = re.exec(markup))) {
    if (match[3]) { out.push({ text: match[3], cls: '' }); continue; }
    const cls = match[1] ? 'hl' : 'mint';
    for (const word of (match[1] || match[2]).split(/\s+/)) out.push({ text: word, cls });
  }
  // Punctuation directly after a highlight ("real file]],") joins the last word.
  return out.reduce((list, word) => {
    if (/^[,.?!]+$/.test(word.text) && list.length) list[list.length - 1].text += word.text;
    else list.push(word);
    return list;
  }, []);
}

module.exports = { script, plain, words };
