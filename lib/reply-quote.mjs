// reply-quote.mjs — render a Discord reply's referenced message as a prompt line.
//
// When the user uses Discord's Reply on one of the bot's (or their own) earlier
// messages, the bridge prepends this line to the message text so the model can
// see what is being replied to. Pure function so it can be unit-tested.

const MENTION_RE = /<@!?\d+>/g;

export function formatReplyQuote({ fromBot = false, authorName = '', content = '', attachmentCount = 0, maxChars = 600 } = {}) {
  let text = String(content ?? '').replace(MENTION_RE, '').trim();
  const who = fromBot ? '你先前' : ((String(authorName).trim() || '用戶') + '先前');
  if (text) {
    if (text.length > maxChars) text = text.slice(0, maxChars) + `…（原句共 ${text.length} 字，已截短）`;
    return `〔回覆${who}那句：「${text}」〕`;
  }
  if (attachmentCount > 0) return `〔回覆${who}那條訊息（${attachmentCount} 個附件，無文字）〕`;
  return null;
}
