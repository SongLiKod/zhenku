/**
 * XChaCha20-Poly1305（RFC 8439 + draft-irtf-cfrg-xchacha）
 *
 * 纯 JS 实现，零依赖，供浏览器端对分片 / 图片 / 缩略图做认证加密。
 * 数据结构与 PRD 9.2 对齐：nonce(24B) / ciphertext / tag(16B) / aad。
 */

import { concatBytes, constantTimeEqual, randomBytes } from './util.js';

const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];
const P = (1n << 130n) - 5n;
const MASK128 = (1n << 128n) - 1n;

function rotl(value, shift) {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

function quarterRound(state, a, b, c, d) {
  state[a] = (state[a] + state[b]) >>> 0;
  state[d] = rotl(state[d] ^ state[a], 16);
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotl(state[b] ^ state[c], 12);
  state[a] = (state[a] + state[b]) >>> 0;
  state[d] = rotl(state[d] ^ state[a], 8);
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotl(state[b] ^ state[c], 7);
}

function doubleRound(state) {
  quarterRound(state, 0, 4, 8, 12);
  quarterRound(state, 1, 5, 9, 13);
  quarterRound(state, 2, 6, 10, 14);
  quarterRound(state, 3, 7, 11, 15);
  quarterRound(state, 0, 5, 10, 15);
  quarterRound(state, 1, 6, 11, 12);
  quarterRound(state, 2, 7, 8, 13);
  quarterRound(state, 3, 4, 9, 14);
}

function load32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function store32(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function initState(key, counter, nonce12) {
  if (key.length !== 32) throw new Error('XChaCha20 密钥必须为 32 字节');
  if (nonce12.length !== 12) throw new Error('ChaCha20 nonce 必须为 12 字节');
  const state = new Uint32Array(16);
  state[0] = SIGMA[0];
  state[1] = SIGMA[1];
  state[2] = SIGMA[2];
  state[3] = SIGMA[3];
  for (let i = 0; i < 8; i++) state[4 + i] = load32(key, i * 4);
  state[12] = counter >>> 0;
  state[13] = load32(nonce12, 0);
  state[14] = load32(nonce12, 4);
  state[15] = load32(nonce12, 8);
  return state;
}

function chachaBlock(key, counter, nonce12) {
  const initial = initState(key, counter, nonce12);
  const state = initial.slice();
  for (let i = 0; i < 10; i++) doubleRound(state);
  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i++) {
    store32(out, i * 4, (state[i] + initial[i]) >>> 0);
  }
  return out;
}

function hchacha20(key, nonce16) {
  if (key.length !== 32) throw new Error('HChaCha20 密钥必须为 32 字节');
  if (nonce16.length !== 16) throw new Error('HChaCha20 nonce 必须为 16 字节');
  const state = new Uint32Array(16);
  state[0] = SIGMA[0];
  state[1] = SIGMA[1];
  state[2] = SIGMA[2];
  state[3] = SIGMA[3];
  for (let i = 0; i < 8; i++) state[4 + i] = load32(key, i * 4);
  for (let i = 0; i < 4; i++) state[12 + i] = load32(nonce16, i * 4);
  for (let i = 0; i < 10; i++) doubleRound(state);
  const out = new Uint8Array(32);
  const words = [state[0], state[1], state[2], state[3], state[12], state[13], state[14], state[15]];
  for (let i = 0; i < 8; i++) store32(out, i * 4, words[i]);
  return out;
}

function chacha20Xor(key, nonce12, initialCounter, data) {
  const out = new Uint8Array(data.length);
  let counter = initialCounter >>> 0;
  for (let offset = 0; offset < data.length; offset += 64) {
    const block = chachaBlock(key, counter++, nonce12);
    const limit = Math.min(64, data.length - offset);
    for (let i = 0; i < limit; i++) out[offset + i] = data[offset + i] ^ block[i];
  }
  return out;
}

function leToBigInt(bytes, start, length) {
  let value = 0n;
  for (let i = length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[start + i]);
  }
  return value;
}

function le16ToBigInt(bytes, offset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 16);
  return BigInt(view.getUint32(0, true))
    | (BigInt(view.getUint32(4, true)) << 32n)
    | (BigInt(view.getUint32(8, true)) << 64n)
    | (BigInt(view.getUint32(12, true)) << 96n);
}

function poly1305(key, message) {
  if (key.length !== 32) throw new Error('Poly1305 密钥必须为 32 字节');
  const rBytes = key.slice(0, 16);
  rBytes[3] &= 15;
  rBytes[7] &= 15;
  rBytes[11] &= 15;
  rBytes[15] &= 15;
  rBytes[4] &= 252;
  rBytes[8] &= 252;
  rBytes[12] &= 252;
  const r = le16ToBigInt(rBytes, 0);
  const s = le16ToBigInt(key, 16);

  let acc = 0n;
  for (let offset = 0; offset < message.length; offset += 16) {
    const length = Math.min(16, message.length - offset);
    const n = length === 16
      ? le16ToBigInt(message, offset)
      : leToBigInt(message, offset, length);
    const hibit = 1n << BigInt(length * 8);
    acc = ((acc + n + hibit) * r) % P;
  }

  let tag = (acc + s) & MASK128;
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = Number(tag & 0xffn);
    tag >>= 8n;
  }
  return out;
}

function pad16(length) {
  const remainder = length & 15;
  return remainder === 0 ? 0 : 16 - remainder;
}

function aeadMacData(aad, ciphertext) {
  const aadPad = pad16(aad.length);
  const ctPad = pad16(ciphertext.length);
  const lengths = new Uint8Array(16);
  const view = new DataView(lengths.buffer);
  view.setBigUint64(0, BigInt(aad.length), true);
  view.setBigUint64(8, BigInt(ciphertext.length), true);
  return concatBytes(aad, new Uint8Array(aadPad), ciphertext, new Uint8Array(ctPad), lengths);
}

function xchachaSetup(key, nonce) {
  if (nonce.length !== 24) throw new Error('XChaCha20 nonce 必须为 24 字节');
  const subkey = hchacha20(key, nonce.subarray(0, 16));
  const nonce12 = new Uint8Array(12);
  nonce12.set(nonce.subarray(16, 24), 4);
  return { subkey, nonce12 };
}

export function xchachaEncrypt(key, plaintext, options = {}) {
  const nonce = options.nonce || randomBytes(24);
  const aad = options.aad || new Uint8Array(0);
  const { subkey, nonce12 } = xchachaSetup(key, nonce);
  const polyKey = chachaBlock(subkey, 0, nonce12).subarray(0, 32);
  const ciphertext = chacha20Xor(subkey, nonce12, 1, plaintext);
  const tag = poly1305(polyKey, aeadMacData(aad, ciphertext));
  return { nonce, ciphertext, tag };
}

export function xchachaDecrypt(key, nonce, ciphertext, tag, options = {}) {
  const aad = options.aad || new Uint8Array(0);
  const { subkey, nonce12 } = xchachaSetup(key, nonce);
  const polyKey = chachaBlock(subkey, 0, nonce12).subarray(0, 32);
  const expected = poly1305(polyKey, aeadMacData(aad, ciphertext));
  if (!constantTimeEqual(expected, tag)) {
    throw new Error('认证标签校验失败：密文可能被篡改，或密钥不匹配');
  }
  return chacha20Xor(subkey, nonce12, 1, ciphertext);
}

// 仅导出给测试使用
export const __test__ = { chachaBlock, hchacha20, poly1305 };
