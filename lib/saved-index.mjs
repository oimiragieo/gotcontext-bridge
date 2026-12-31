// Apps keep small JSONL indexes of their saved chats. They say what a chat is when the app itself does not.
import fs from 'node:fs';

/**
 * Map `idField` to `valueField` over the file's lines; the newest line wins. Nothing else is kept, since
 * these files also hold the user's prompts. Empty when the file is missing or has another format.
 */
export function readSavedIndex(file, idField, valueField, maxBytes = 16 * 1024 * 1024) {
  const found = new Map();
  let handle, text;
  try {
    handle = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(handle), length = Math.min(size, maxBytes), buffer = Buffer.alloc(length);
    text = buffer.toString('utf8', 0, fs.readSync(handle, buffer, 0, length, size - length));
  } catch { return found; }
  finally { if (handle !== undefined) fs.closeSync(handle); }
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; } // a cut first line or one still being written
    if (typeof row?.[idField] === 'string' && typeof row[valueField] === 'string' && row[valueField]) found.set(row[idField], row[valueField]);
  }
  return found;
}
