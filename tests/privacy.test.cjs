const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const babel=require('@babel/core');
function load(file,mocks,globals={}){
  const source=babel.transformSync(fs.readFileSync(require.resolve(file),'utf8'),{babelrc:false,configFile:false,plugins:['@babel/plugin-transform-modules-commonjs']}).code;
  const module={exports:{}};
  vm.runInNewContext(source,{module,exports:module.exports,require:name=>mocks[name],console,WebSocket:{OPEN:1},setTimeout,clearTimeout,...globals});
  return module.exports;
}
test('a frame captured before stop is deleted without sending after stop',async()=>{
  let finishCapture;const sent=[];const deleted=[];
  const {WSFrameService}=load('../src/services/WSFrameService.js',{'react-native-fs':{readFile:async()=> 'private-frame',unlink:async path=>deleted.push(path)}});
  const service=new WSFrameService();service.isCapturing=true;service.generation=1;
  service.socket={readyState:1,bufferedAmount:0,send:data=>sent.push(data)};
  service.cameraRef={current:{capture:()=>new Promise(resolve=>finishCapture=resolve)}};
  const capture=service._captureAndSend(1);service.stop();finishCapture({uri:'file:///private/frame.jpg'});await capture;
  assert.deepEqual(sent,[]);assert.deepEqual(deleted,['/private/frame.jpg']);
});
test('capture files are deleted when reading fails',async()=>{
  const deleted=[];
  const {WSFrameService}=load('../src/services/WSFrameService.js',{'react-native-fs':{readFile:async()=>{throw new Error('disk read');},unlink:async path=>deleted.push(path)}});
  const service=new WSFrameService();service.isCapturing=true;service.generation=1;
  service.socket={readyState:1,send:()=>{throw new Error('must not send');}};service.cameraRef={current:{capture:async()=>({uri:'file:///private/frame.jpg'})}};
  await service._captureAndSend(1);assert.deepEqual(deleted,['/private/frame.jpg']);assert.equal(service.capturing,false);
});
test('microphone granted after stop immediately closes all new tracks',async()=>{
  let grant;let stopped=0;let released=0;
  const {WebRTCService}=load('../src/services/WebRTCService.js',{'react-native-webrtc':{mediaDevices:{getUserMedia:()=>new Promise(resolve=>grant=resolve)}}});
  const service=new WebRTCService();const starting=service.start({});service.stop();
  grant({getTracks:()=>[{stop:()=>stopped++}],release:()=>released++});await starting;
  assert.equal(stopped,1);assert.equal(released,1);assert.equal(service.localStream,null);
});
test('failed private file cleanup stops capture and exposes the failure',async()=>{
  const statuses=[];
  const {WSFrameService}=load('../src/services/WSFrameService.js',{'react-native-fs':{readFile:async()=> 'frame',unlink:async()=>{throw new Error('denied');}}});
  const service=new WSFrameService();service.isCapturing=true;service.generation=1;service.onStatus=s=>statuses.push(s);
  service.socket={readyState:1,send:()=>{}};service.cameraRef={current:{capture:async()=>({uri:'file:///private/frame.jpg'})}};
  await service._captureAndSend(1);assert.equal(service.isCapturing,false);assert.equal(statuses.at(-1),'cleanup-failed');
});
test('remote pairing enforces HTTPS and strips unsafe URL inputs',()=>{
  const {normalizeApiBase}=load('../src/services/PhoneSession.js',{'react-native-fs':{},'react-native':{NativeModules:{}}},{URL});
  assert.equal(normalizeApiBase('https://exams.example'),'https://exams.example');
  assert.equal(normalizeApiBase('http://10.0.2.2:8080',true),'http://10.0.2.2:8080');
  for(const address of ['http://exams.example','http://10.0.2.2:8080','https://user:secret@exams.example','https://exams.example/private','https://exams.example?token=secret'])assert.throws(()=>normalizeApiBase(address));
});
test('remote phone does not capture while controller says READY or camera disabled',async()=>{
  const timers=[];const statuses=[];let captured=0;
  const {PhoneSession}=load('../src/services/PhoneSession.js',{'react-native-fs':{},'react-native':{NativeModules:{EvidenceImage:{prepareImage:async()=>{throw new Error('must not prepare');}}}}},{AbortController,setTimeout:fn=>{timers.push(fn);return timers.length;},clearTimeout:()=>{},fetch:async()=>({ok:true,status:200,json:async()=>({desired:'READY',observed:'READY',may_capture:false,camera_enabled:true})})});
  const service=new PhoneSession();service.start({apiBase:'https://exams.example',credential:{session_id:'session',device_credential_id:'device',refresh_token:'private'},cameraRef:{current:{capture:async()=>{captured++;}}},onStatus:s=>statuses.push(s),onTerminal:()=>{throw new Error('must remain paired');}});
  await timers.shift()();assert.equal(captured,0);assert.equal(statuses.at(-1).state,'waiting');assert.equal(statuses.at(-1).captureAllowed,false);service.stop();
});
test('phone upload reports stored only after server acknowledges a stored asset',async()=>{
  const timers=[];const statuses=[];const deleted=[];const requests=[];
  const {PhoneSession}=load('../src/services/PhoneSession.js',{'react-native-fs':{stat:async()=>({size:100}),hash:async()=> 'a'.repeat(64),readFile:async()=> 'base64-data',unlink:async p=>deleted.push(p)},'react-native':{NativeModules:{EvidenceImage:{prepareImage:async()=>({path:'/cache/prepared.jpg'})}}}},{AbortController,setTimeout:fn=>{timers.push(fn);return timers.length;},clearTimeout:()=>{},fetch:async(url,options)=>{requests.push({url,options});return url.endsWith('phone-status')?{ok:true,status:200,json:async()=>({desired:'IN_EXAM',observed:'IN_EXAM',may_capture:true,camera_enabled:true})}:{ok:true,status:201,json:async()=>({stored:true,asset_id:'asset',received_at:'now'})};}});
  const service=new PhoneSession();service.start({apiBase:'https://exams.example',credential:{session_id:'session',device_credential_id:'device',refresh_token:'private'},cameraRef:{current:{capture:async()=>({uri:'file:///cache/original.jpg'})}},onStatus:s=>statuses.push(s),onTerminal:()=>{throw new Error('must stay paired');}});
  await timers.shift()();assert.equal(statuses.at(-1).state,'stored');assert.equal(requests[1].options.headers.authorization,'Bearer private');assert.deepEqual(deleted,['/cache/original.jpg','/cache/prepared.jpg']);service.stop();
});

test('a canceled phone capture reports cleanup failure and blocks a new pairing', async () => {
  const timers = [];
  const notices = [];
  let finishCapture;
  const capture = new Promise(resolve => { finishCapture = resolve; });
  const {PhoneSession} = load('../src/services/PhoneSession.js', {
    'react-native-fs': {unlink: async () => { throw new Error('denied'); }},
    'react-native': {NativeModules: {EvidenceImage: {prepareImage: async () => assert.fail('canceled capture must not be prepared')}}},
  }, {
    AbortController,
    setTimeout: fn => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    fetch: async () => ({ok: true, status: 200, json: async () => ({desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: true, camera_enabled: true})}),
  });
  const service = new PhoneSession();
  let began;
  const started = new Promise(resolve => { began = resolve; });
  const options = {apiBase: 'https://exams.example', credential: {session_id: 'session', device_credential_id: 'device', refresh_token: 'private'},
    cameraRef: {current: {capture: () => { began(); return capture; }}}, onStatus: () => {}, onTerminal: notice => notices.push(notice)};
  service.start(options);
  const completed = timers.shift()();
  await started;
  service.stop();
  finishCapture({uri: 'file:///cache/private.jpg'});
  await completed;
  assert.match(notices[0], /temporary camera image could not be removed/);
  service.start(options);
  assert.match(notices[1], /temporary camera image could not be removed/);
});