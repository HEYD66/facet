'use strict';
// 画面转发页面（src/renderer/lan-cast.js）的信令：画面连着重开时，属于上一次画面的应答和候选地址要被丢掉。
// 页面的脚本在这里用假的浏览器接口运行：假的取画面、假的 RTCPeerConnection，只记下对它们做了什么。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function page(getDisplayMedia) {
  const sent = [], connections = [];
  class FakeConnection {
    constructor() { this.calls = []; this.closed = false; this.connectionState = 'new'; connections.push(this); }
    addTrack() {}
    async createOffer() { return {type: 'offer', sdp: 'offer-' + connections.indexOf(this)}; }
    async setLocalDescription(value) { this.calls.push(['local', value.sdp]); }
    async setRemoteDescription(value) { this.calls.push(['remote', value.sdp]); }
    async addIceCandidate(value) { this.calls.push(['candidate', value.candidate]); }
    close() { this.closed = true; }
  }
  const track = () => ({stop() {}, addEventListener() {}});
  const context = vm.createContext({
    Map, Promise, console,
    RTCPeerConnection: FakeConnection,
    navigator: {mediaDevices: {getDisplayMedia: getDisplayMedia || (async () => ({getTracks: () => [track(), track()]}))}},
    window: {facetCast: {signal: (id, data) => sent.push([id, JSON.parse(JSON.stringify(data))]), ended: id => sent.push([id, 'ended'])}}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/renderer/lan-cast.js'), 'utf8') + '\n;globalThis.api = {castStart, castSignal, castStop, casts};', context);
  return {api: context.api, sent, connections};
}

test('关闭或重开时还在等待采集，晚到的流立即释放，不覆盖正在观看的画面', async () => {
  const pending = [];
  const {api, sent, connections} = page(() => new Promise(resolve => pending.push(resolve)));
  const makeStream = () => {
    const track = {stops: 0, stop() { this.stops++; }, addEventListener() {}};
    return {track, getTracks: () => [track]};
  };
  const old = api.castStart('phone', 400, 600, 15);
  const stopped = api.castStart('other', 500, 500, 16);
  api.castStop('other');
  const live = api.castStart('phone', 600, 400, 17);
  const before = makeStream(), gone = makeStream(), current = makeStream();
  pending[2](current);
  assert.equal(await live, true);
  pending[0](before);
  pending[1](gone);
  assert.deepEqual(await Promise.all([old, stopped]), [false, false]);
  assert.deepEqual([before.track.stops, gone.track.stops, current.track.stops], [1, 1, 0]);
  assert.equal(connections.length, 1);
  assert.equal(api.casts.size, 1);
  assert.equal(api.casts.get('phone').n, 17);
  assert.deepEqual(sent.map(([,data]) => data.n), [17]);
});

test('每次画面有自己的号；对不上号的应答和候选地址被丢掉，不带号的照旧接受', async () => {
  const {api, sent, connections} = page();
  assert.equal(await api.castStart('phone', 800, 600), true);
  const first = sent.at(-1)[1];
  assert.deepEqual(first, {description: {type: 'offer', sdp: 'offer-0'}, n: 1});
  // The picture is started again before the phone's answer to the first one arrives.
  assert.equal(await api.castStart('phone', 400, 600), true);
  assert.deepEqual(sent.at(-1)[1], {description: {type: 'offer', sdp: 'offer-1'}, n: 2});
  assert.equal(connections[0].closed, true);
  const now = connections[1];
  await api.castSignal('phone', {description: {type: 'answer', sdp: 'answer-to-first'}, n: 1});
  await api.castSignal('phone', {candidate: {candidate: 'from-first'}, n: 1});
  assert.deepEqual(now.calls, [['local', 'offer-1']], 'what belongs to the first picture does not touch the second');
  // The phone's candidates can come before its answer: they wait for it.
  await api.castSignal('phone', {candidate: {candidate: 'early'}, n: 2});
  await api.castSignal('phone', {description: {type: 'answer', sdp: 'answer-to-second'}, n: 2});
  await api.castSignal('phone', {candidate: {candidate: 'late'}, n: 2});
  assert.deepEqual(now.calls, [['local', 'offer-1'], ['remote', 'answer-to-second'], ['candidate', 'early'], ['candidate', 'late']]);
  // A phone page of an earlier version sends no number: accepted as before.
  await api.castSignal('phone', {candidate: {candidate: 'no number'}});
  assert.deepEqual(now.calls.at(-1), ['candidate', 'no number']);
  // Another phone has its own picture and its own number.
  await api.castStart('other', 800, 600);
  assert.equal(sent.at(-1)[0], 'other');
  assert.equal(sent.at(-1)[1].n, 3);
  await api.castSignal('other', {description: {type: 'answer', sdp: 'for-phone'}, n: 2});
  assert.deepEqual(connections[2].calls, [['local', 'offer-2']]);
  api.castStop('phone');
  assert.equal(now.closed, true);
  await api.castSignal('phone', {candidate: {candidate: 'after stop'}, n: 2});
  assert.equal(now.calls.length, 5);
});
