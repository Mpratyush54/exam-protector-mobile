const test = require('node:test');
const assert = require('node:assert/strict');
const {normalizeAddress,connectSocket,disconnectSocket,getSocket}=require('../src/services/socket');
class FakeSocket {
  static OPEN=1;
  constructor(url){this.url=url;this.readyState=0;this.sent=[];FakeSocket.instances.push(this);}
  open(){this.readyState=1;this.onopen?.();}
  close(){this.readyState=3;this.onclose?.({code:1000});}
  send(value){this.sent.push(value);}
  static instances=[];
}
global.WebSocket=FakeSocket;
test('release transport rejects plaintext and URL credentials',()=>{
  for(const url of ['ws://exam.example:5000','wss://alice:password@example.com','https://example.com','wss://example.com?token=secret','']) assert.throws(()=>normalizeAddress(url));
  assert.equal(normalizeAddress('wss://exam.example/phone'),'wss://exam.example/phone');
  assert.equal(normalizeAddress('192.168.1.20',true),'ws://192.168.1.20:5000/');
  assert.equal(normalizeAddress('192.168.1.20:5100',true),'ws://192.168.1.20:5100/');
});
test('old proxy never sends to or closes replacement socket',()=>{
  const a=connectSocket('wss://a.example');const nativeA=FakeSocket.instances.at(-1);nativeA.open();
  const b=connectSocket('wss://b.example');const nativeB=FakeSocket.instances.at(-1);nativeB.open();
  assert.equal(a.send('private frame'),false);assert.deepEqual(nativeB.sent,[]);
  nativeA.onclose({code:1000});assert.equal(getSocket(),b);
  a.destroy();assert.equal(nativeB.readyState,1);
  b.send('new frame');assert.deepEqual(nativeB.sent,['new frame']);disconnectSocket();
});
test('multiple listeners survive and disconnected sends are rejected',()=>{
  const a=connectSocket('wss://exam.example');const native=FakeSocket.instances.at(-1);let calls=0;
  a.on('connect',()=>calls++).on('connect',()=>calls++);native.open();assert.equal(calls,2);
  disconnectSocket();assert.equal(getSocket(),null);assert.equal(a.send('frame'),false);
});
