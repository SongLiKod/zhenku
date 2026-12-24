import { randomBytes, toHex } from '../crypto/util.js';

const PINYIN_ANCHORS = ['阿', '八', '嚓', '哒', '妸', '发', '旮', '哈', '讥', '咔', '垃', '妈', '拿', '噢', '趴', '七', '然', '撒', '他', '哇', '昔', '压', '匝'];
const PINYIN_LETTERS = 'abcdefghjklmnopqrstwxyz';
let pinyinCollator = null;
let pinyinCollatorChecked = false;
let pinyinCollatorSupported = false;

function getPinyinCollator() {
  if (pinyinCollatorChecked) return pinyinCollatorSupported ? pinyinCollator : null;
  pinyinCollatorChecked = true;
  try {
    const collator = new Intl.Collator('zh-CN-u-co-pinyin');
    const ordered = collator.compare(PINYIN_ANCHORS[0], PINYIN_ANCHORS[1]) < 0
      && collator.compare(PINYIN_ANCHORS[1], PINYIN_ANCHORS[2]) < 0
      && collator.compare(PINYIN_ANCHORS[2], PINYIN_ANCHORS[3]) < 0;
    if (ordered) {
      pinyinCollator = collator;
      pinyinCollatorSupported = true;
      return collator;
    }
  } catch {
    /* 不支持拼音排序时走回退逻辑 */
  }
  return null;
}

function isHan(char) {
  const code = char.codePointAt(0) || 0;
  return (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0x20000 && code <= 0x2ebef);
}

function isAsciiAlnum(char) {
  return /^[a-z0-9]$/i.test(char);
}

export function pinyinInitial(char) {
  if (!char) return '';
  if (isHan(char)) {
    const collator = getPinyinCollator();
    if (!collator) return '';
    let matched = 0;
    for (let i = 0; i < PINYIN_ANCHORS.length; i++) {
      if (collator.compare(char, PINYIN_ANCHORS[i]) >= 0) matched = i;
      else break;
    }
    return PINYIN_LETTERS[matched] || '';
  }
  if (isAsciiAlnum(char)) return char.toLowerCase();
  return '';
}

/** 取原始文件名（去扩展名）前 count 个有效字符的拼音首字母/字母数字。 */
export function pinyinInitialsPrefix(fileName, count = 4) {
  const base = String(fileName || '').replace(/\.[^.]+$/, '');
  let out = '';
  for (const char of base) {
    if (out.length >= count) break;
    const initial = pinyinInitial(char);
    if (initial) out += initial;
  }
  return out || 'f';
}

/** 新上传加密素材的随机文件夹名：前4字首字母_16位随机十六进制。 */
export function createRemoteFolderName(fileName) {
  return `${pinyinInitialsPrefix(fileName, 4)}_${toHex(randomBytes(8))}`;
}
