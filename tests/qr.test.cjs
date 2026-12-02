'use strict';
// 二维码生成：和 python-qrcode 8.2（纠错等级 M、字节模式、指定掩模）生成的图样逐个模块对比。
// rows 是参考图样，每行一个十六进制数，最高位是最左边的模块。
const test = require('node:test'), assert = require('node:assert/strict');
const {qrMatrix, qrSVG} = require('../src/renderer/qr.js');

const REFERENCE = [
  {text: "a", mask: 0, version: 1, rows: '1fc17f 105d41 17465d 17495d 17555d 104d41 1fd57f 300 154a12 cbc46 2d111 101844 10d155 12ab 1fc2ef 104bb8 1752ed 174046 175111 104c46 1fd957'},
  {text: "http://192.168.1.20:34567/?k=AbCdEfGhIjKlMnOpQrStUvWx", mask: 3, version: 4, rows: '1fd53af7f 105058241 1746c075d 175905c5d 17401ad5d 1045b7541 1fd55557f 193a100 16ee6bf4b d3b8abec 1cc89533b 17b7380ea bdf535ba 3a448f62 879068b8 29023abc 46dc095c c242425b 1cc634156 82a7d1b2 d583321e 18af33e4d 6722430f fb523108 13e39d3f6 1567319 1fdccef50 105f9ed15 17423cff5 175f53989 1757785e8 1048cc291 1fd91be84'},
  {text: 'm'.repeat(122), mask: 5, version: 7, rows: '1fc6b925597f 105baab73a41 17530f3f9a5d 17507c2ffb5d 174373f8e75d 104619173041 1fd55555557f 156f1d9e00 105f8df8e0ce 1ba9028ffff8 e6639353f5e 7836ebd9ede 6ec65855658 1db863caeba9 17ec99353f5e d978ff88a8f 1576fee8e083 1b18e3caeba9 107a72588985 4137ebd9ede bf61ff8e1f3 1b1f511fff18 95b0b553f5e 1717ef1d9d1e 1ff40ff555f8 1707c76ae8a9 9d201453f8e 1320b0f88a2c 1676f238e0f1 1312cb6ae8a9 106432288955 1003ddbd9e7e 1bf64e38e0f3 a0e2a2ffcf8 152a9453f8e f03fdbd9e7e 134195f557f8 1a391aeb19 1fcef3553d5e 104aa7188b1f 1746c9f8e3f3 1743fabae8db 174d20888955 1047f1cd9fac 1fdae238e252'},
  {text: 'e'.repeat(213), mask: 7, version: 10, rows: '1fce5f3fffff67f 104f9b45e85e241 174bbdd85e8565d 1742a130000025d 174bc97fdb6da5d 105981245e85c41 1fd55555555557f dc4c57a1400 12defbe7edb6ea0 c20c0c00000003 54085b617a17ad 17964727a17a279 16cc7243ffffcf3 c8482c92492491 8f2ee5ba17a176 1400aec33333030 1ee0900adb6d861 33e7ba4924924a b60a23f333333f 1d8029ca17a14a2 12dd40a76db6eba 7123a800000003 1ac83f7617a17ad 80bf5a7a17a279 1e710583ffffcf3 e06a5c92492491 17fd2b17e17a1f6 d19b5847333310 757d7cd5b6db51 1d1106a4524911a 5ff92bff3331ff 131ec7c1d7a1552 9d10c246db6e8a 13834f8c0000300 fdf0032d7a156c 1e90bcec617a38b cc386c0ffffcc1 1ca70d452492791 269fe9f617a3b6 190ef208f3331c0 4611c09db6d851 111fd5e8924914a 16fcb8bbf3331ff a56041d7a1552 175ca646db6e8a c1898cc0000303 14da67f2d7a156d 1f30382c617a389 44574fffffdf3 1db6846492511 1fcdfcdd617a356 1051814c7333110 174075c7db6d9f1 175b6d6b924917b 174f95fff3333fd 104d934917a1490 1fd2ecabadb6d7a'}
];
const hex = row => BigInt('0b' + row.map(Number).join('')).toString(16);

test('版本 1、4、7、10 的图样和参考实现逐模块一致（单块、多块、带版本信息）', () => {
  for (const item of REFERENCE) {
    const modules = qrMatrix(item.text, {mask: item.mask});
    assert.equal(modules.length, 17 + 4 * item.version, 'version of ' + item.text.slice(0, 12));
    assert.deepEqual(modules.map(hex), item.rows.split(' '), 'modules of ' + item.text.slice(0, 12));
  }
});

test('自动选掩模得到的仍是同一份数据的合法图样；超过 213 个字节明确拒绝', () => {
  const text = 'http://192.168.1.20:34567/?k=AbCdEfGhIjKlMnOpQrStUvWx';
  const chosen = qrMatrix(text).map(hex).join(' ');
  const all = Array.from({length: 8}, (_, mask) => qrMatrix(text, {mask}).map(hex).join(' '));
  assert.equal(all.filter(rows => rows === chosen).length, 1, 'one of the eight masks');
  assert.equal(new Set(all).size, 8);
  assert.equal(qrMatrix('中文地址').length, 21);
  assert.throws(() => qrMatrix('e'.repeat(214)), /内容太长/);
});

test('SVG 带四格留白，深色模块数和图样一致', () => {
  const text = 'a', modules = qrMatrix(text), svg = qrSVG(text, {scale: 3});
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 29 29" width="87" height="87"/);
  assert.equal(svg.match(/M\d+ \d+h1v1h-1z/g).length, modules.flat().filter(Boolean).length);
  assert(svg.includes('M4 4h1v1h-1z'), 'the top-left finder corner sits after the quiet zone');
  // 应用的全局样式给所有 svg 加了图标用的描边，会被子元素继承；两个形状都要自己声明没有描边。
  assert.equal(svg.match(/ stroke="none"/g).length, 2);
});
