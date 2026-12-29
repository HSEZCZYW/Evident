export const REPLY_FOLD_THRESHOLD = 1200

// 仅决定界面显示前段还是全文；不读取也不修改任何截断/证据旗标。
export function foldReplyText(text, expanded = false, threshold = REPLY_FOLD_THRESHOLD) {
  const full = String(text ?? '')
  const foldable = full.length > threshold
  const folded = foldable && !expanded
  return {
    text: folded ? full.slice(0, threshold) : full,
    folded,
    foldable,
    fullLength: full.length,
  }
}
