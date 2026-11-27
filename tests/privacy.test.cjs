const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const babel=require('@babel/core');
function load(file,mocks,globals={}){
  const source=babel.transformSync(fs.readFileSync(require.resolve(file),'utf8'),{babelrc:false,configFile:false,plugins:['@babel/plugin-transform-modules-commonjs']}).code;
  const module={exports:{}};
  vm.runInNewContext(source,{module,exports:module.exports,require:name=>mocks[name],console,setTimeout,clearTimeout,...globals});
  return module.exports;
}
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