'use strict';
// 二维码生成（给「手机访问」的地址用）：字节模式、纠错等级 M、版本 1–10（最多 213 个字节），不依赖任何外部库。
// qrMatrix(text) 返回方阵：true 为深色模块，不含四周留白。qrSVG(text) 返回带留白的 SVG 字符串。
const QR = (() => {
  // 纠错等级 M：各版本的码字总数、每块纠错码字数、块数。
  const VERSIONS = [null, [26, 10, 1], [44, 16, 1], [70, 26, 1], [100, 18, 2], [134, 24, 2], [172, 16, 4], [196, 18, 4], [242, 22, 4], [292, 22, 5], [346, 26, 5]];
  const ALIGNMENT = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  // GF(256)，本原多项式 x^8 + x^4 + x^3 + x^2 + 1。
  const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  const multiply = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
  function generator(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) { next[j] ^= poly[j]; next[j + 1] ^= multiply(poly[j], EXP[i]); }
      poly = next;
    }
    return poly;
  }
  function remainder(data, degree) {
    const poly = generator(degree), result = new Array(degree).fill(0);
    for (const byte of data) {
      const factor = byte ^ result.shift();
      result.push(0);
      for (let i = 0; i < degree; i++) result[i] ^= multiply(poly[i + 1], factor);
    }
    return result;
  }
  const dataCapacity = version => VERSIONS[version][0] - VERSIONS[version][1] * VERSIONS[version][2];
  function codewords(bytes, version) {
    const [, ecLength, blocks] = VERSIONS[version], capacity = dataCapacity(version), bits = [];
    const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1); };
    put(4, 4);
    put(bytes.length, version < 10 ? 8 : 16);
    for (const byte of bytes) put(byte, 8);
    put(0, Math.min(4, capacity * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((value, bit) => (value << 1) | bit, 0));
    for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
    // 分块：前面的块短，后面的块多一个数据码字；数据和纠错码字各自按列交错输出。
    const short = Math.floor(capacity / blocks), longBlocks = capacity % blocks, parts = [];
    for (let i = 0, offset = 0; i < blocks; i++) {
      const length = short + (i >= blocks - longBlocks ? 1 : 0), chunk = data.slice(offset, offset + length);
      offset += length;
      parts.push({data: chunk, ec: remainder(chunk, ecLength)});
    }
    const out = [];
    for (let i = 0; i <= short; i++) for (const part of parts) if (i < part.data.length) out.push(part.data[i]);
    for (let i = 0; i < ecLength; i++) for (const part of parts) out.push(part.ec[i]);
    return out;
  }
  // BCH 余数：value 左移后除以 poly。
  function bch(value, poly, shift) {
    let rest = value << shift;
    const top = 31 - Math.clz32(poly);
    while (rest && 31 - Math.clz32(rest) >= top) rest ^= poly << (31 - Math.clz32(rest) - top);
    return (value << shift) | rest;
  }
  const MASKS = [
    (r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0, (r, c) => ((r * c) % 3 + (r + c) % 2) % 2 === 0
  ];
  function build(version, words, mask) {
    const size = 17 + 4 * version;
    const modules = Array.from({length: size}, () => new Array(size).fill(false));
    const fixed = Array.from({length: size}, () => new Array(size).fill(false));
    const set = (r, c, dark) => { modules[r][c] = dark; fixed[r][c] = true; };
    const finder = (row, col) => {
      for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
        const y = row + r, x = col + c;
        if (y < 0 || y >= size || x < 0 || x >= size) continue;
        set(y, x, r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)));
      }
    };
    finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
    for (const row of ALIGNMENT[version]) for (const col of ALIGNMENT[version]) {
      if (fixed[row][col]) continue;
      for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) set(row + r, col + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
    }
    for (let i = 8; i < size - 8; i++) { if (!fixed[6][i]) set(6, i, i % 2 === 0); if (!fixed[i][6]) set(i, 6, i % 2 === 0); }
    // 格式信息：纠错等级 M（00）加掩模号，BCH(15,5)，再异或固定图样。
    const format = bch(mask, 0x537, 10) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const dark = ((format >> i) & 1) === 1;
      if (i < 6) set(i, 8, dark); else if (i < 8) set(i + 1, 8, dark); else set(size - 15 + i, 8, dark);
      if (i < 8) set(8, size - 1 - i, dark); else if (i < 9) set(8, 15 - i, dark); else set(8, 14 - i, dark);
    }
    set(size - 8, 8, true);
    if (version >= 7) {
      const info = bch(version, 0x1f25, 12);
      for (let i = 0; i < 18; i++) {
        const dark = ((info >> i) & 1) === 1, a = Math.floor(i / 3), b = i % 3 + size - 11;
        set(a, b, dark); set(b, a, dark);
      }
    }
    // 数据从右下角开始，两列一组向上、向下折返，跳过第 6 列的定位图形。
    let index = 0;
    for (let col = size - 1, upward = true; col > 0; col -= 2, upward = !upward) {
      if (col === 6) col--;
      for (let step = 0; step < size; step++) {
        const row = upward ? size - 1 - step : step;
        for (const x of [col, col - 1]) {
          if (fixed[row][x]) continue;
          const bit = index < words.length * 8 ? (words[index >> 3] >> (7 - (index & 7))) & 1 : 0;
          index++;
          modules[row][x] = (bit === 1) !== MASKS[mask](row, x);
        }
      }
    }
    return modules;
  }
  // 掩模评分（越低越好）：连续同色、2×2 同色块、类似定位图形的序列、深浅比例。
  function penalty(modules) {
    const size = modules.length;
    let score = 0, dark = 0;
    const lines = [];
    for (let i = 0; i < size; i++) { lines.push(modules[i]); lines.push(modules.map(row => row[i])); }
    for (const line of lines) {
      for (let i = 0, run = 1; i < size; i++) {
        if (i + 1 < size && line[i + 1] === line[i]) { run++; continue; }
        if (run >= 5) score += run - 2;
        run = 1;
      }
      for (let i = 0; i + 10 < size; i++) {
        const a = line.slice(i, i + 11).map(Number).join('');
        if (a === '10111010000' || a === '00001011101') score += 40;
      }
    }
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
      if (modules[r][c]) dark++;
      if (r + 1 < size && c + 1 < size && modules[r][c] === modules[r][c + 1] && modules[r][c] === modules[r + 1][c] && modules[r][c] === modules[r + 1][c + 1]) score += 3;
    }
    return score + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
  }
  function matrix(text, options = {}) {
    const bytes = [...new TextEncoder().encode(String(text))];
    let version = 1;
    while (version <= 10 && bytes.length > dataCapacity(version) - (version < 10 ? 2 : 3)) version++;
    if (version > 10) throw Error('内容太长，无法生成二维码');
    const words = codewords(bytes, version);
    if (Number.isInteger(options.mask)) return build(version, words, options.mask);
    let best = null, bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const candidate = build(version, words, mask), score = penalty(candidate);
      if (score < bestScore) { best = candidate; bestScore = score; }
    }
    return best;
  }
  function svg(text, {scale = 4, margin = 4, title = '二维码'} = {}) {
    const modules = matrix(text), size = modules.length + margin * 2;
    let path = '';
    modules.forEach((row, r) => row.forEach((dark, c) => { if (dark) path += `M${c + margin} ${r + margin}h1v1h-1z`; }));
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size * scale}" height="${size * scale}" role="img" aria-label="${title}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff" stroke="none"/><path d="${path}" fill="#000" stroke="none"/></svg>`;
  }
  return {matrix, svg};
})();
const qrMatrix = QR.matrix, qrSVG = QR.svg;
if (typeof module === 'object' && module.exports) module.exports = {qrMatrix, qrSVG};
