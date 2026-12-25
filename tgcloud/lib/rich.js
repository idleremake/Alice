/** Helpers for Bot API 10.1–10.5 rich messages. */

export function paragraph(text) {
  return { type: 'paragraph', text };
}

export function heading(text, size = 2) {
  return { type: 'heading', text, size };
}

export function footer(text) {
  return { type: 'footer', text };
}

export function divider() {
  return { type: 'divider' };
}

export function bold(text) {
  return { type: 'bold', text };
}

export function italic(text) {
  return { type: 'italic', text };
}

export function spoiler(text) {
  return { type: 'spoiler', text };
}

export function expandableQuote(blocks, credit) {
  const block = { type: 'expandable_blockquote', blocks };
  if (credit) block.credit = credit;
  return block;
}

export function cell(text, { header = false, align = 'left' } = {}) {
  const c = { text, align, valign: 'middle' };
  if (header) c.is_header = true;
  return c;
}

export function table(rows, caption) {
  const block = {
    type: 'table',
    cells: rows,
    is_bordered: true,
    is_striped: true,
    is_compact: true,
  };
  if (caption) block.caption = caption;
  return block;
}

export function buttons(list, align = 'left') {
  return { type: 'buttons', buttons: list, align };
}

export function rich(blocks) {
  return { blocks };
}

export function callbackButton(text, data, style) {
  const btn = { text, callback_data: data };
  if (style) btn.style = style;
  return btn;
}

export function urlButton(text, url, style) {
  const btn = { text, url };
  if (style) btn.style = style;
  return btn;
}

export function disabledButton(text) {
  return { text, disabled: {}, callback_data: 'noop' };
}

export function inlineKeyboard(rows) {
  return { inline_keyboard: rows };
}

export function inlineButton(text, data, extra = {}) {
  return { text, callback_data: data, ...extra };
}
