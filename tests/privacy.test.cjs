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
test('consent and help disclose live video, both cameras, live viewing and what is kept', () => {
  const pair = fs.readFileSync(require.resolve('../src/screens/PairScreen.js'), 'utf8');
  const help = fs.readFileSync(require.resolve('../src/screens/HelpScreen.js'), 'utf8');
  const consent = /export const CONSENT = '([^']+)'/.exec(pair)[1];
  for (const phrase of [/live video from both cameras/, /front camera/, /look through it at random moments/, /small grey picture/, /random times/, /Invigilators can see them live/, /not recorded except during the start-of-exam checks and in a short clip/, /Snapshots are stored/]) assert.match(consent, phrase);
  for (const phrase of [/streams live video from its back camera/, /front camera/, /see them live/, /Live video is not recorded, except for the checks before the exam and when an automatic check flags a moment/]) assert.match(help, phrase);
  // #107 / #115: help says exactly what is recorded: clips start at the flag, stills of the flag, and how long it is all kept.
  for (const phrase of [/short clip \(usually 30 seconds, at most 2 minutes\) that starts at the flag/, /Nothing before the flag is recorded/, /kept as a still photo/,
    /room scan, desk and floor check, ear check and phone placement are recorded on video/, /one year after the exam closes/, /about 90 days/, /appeal or a legal reason/]) assert.match(help, phrase);
  assert.doesNotMatch(help, /clips around moments flagged/, 'clips never cover the time before a flag');
  // Pre-exam checks: consent and help say live video runs for checks and that they are recorded and may be redone.
  assert.match(consent, /Before the exam starts, live video is shared only while I do a pre-exam check, and those checks are recorded\./);
  for (const phrase of [/Before your exam/, /recorded on video and kept as evidence/, /may ask you to redo a check/, /live video is on only while you do a pre-exam check/]) assert.match(help, phrase);
  const app = fs.readFileSync(require.resolve('../App.js'), 'utf8');
  // Consent (#104): the server's notice text is shown verbatim and gates Pair; the record is sent after pairing.
  assert.match(pair, /fetchConsentNotices\(/);
  assert.match(pair, /const ready = consent && noticesReady && /);
  assert.match(pair, /notices\.notices\.map\(n => <Text key=\{n\.id\}[^>]*>\{n\.text\}<\/Text>\)/);
  assert.match(app, /if\(!\(await recordAnswer\(options\.consent\)\)\)return;/, 'consent is recorded before sharing starts (#123)');
  // The self-test is development-only and must be required behind __DEV__.
  assert.match(app, /const MediaSelfTest = __DEV__ \? require\('\.\/src\/screens\/MediaSelfTestScreen'\)\.default : null;/);
  assert.doesNotMatch(app, /import .*MediaSelfTestScreen/);
});
