import RNFS from 'react-native-fs';
import {NativeModules} from 'react-native';

export function normalizeApiBase(value, development = false) {
  const url = new URL(String(value || '').trim());
  const localHttp = development && url.protocol === 'http:' && ['localhost','127.0.0.1','10.0.2.2'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Enter an https:// server address without a path or credentials.');
  return url.origin;
}

export async function pairPhone(apiBase, sessionId, token, signal) {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('Enter the session ID provided by your invigilator.');
  const response = await fetch(`${apiBase}/api/v1/sessions/${encodeURIComponent(sessionId)}/phone-pair`, {method:'POST',signal,headers:{'content-type':'application/json'},body:JSON.stringify({token})});
  const result = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(response.status===409?'This pairing code was already used. Ask your invigilator for a new code.':response.status===401||response.status===403?'This code is invalid, expired or revoked. Ask your invigilator for a new code.':'The exam server could not pair your phone. Try again or contact your invigilator.');
  if (result.session_id!==sessionId || result.kind!=='phone' || result.can_register_agent!==false || !result.device_credential_id || !result.refresh_token) throw new Error('The server returned an unsupported pairing credential. Sharing has not started.');
  return result;
}

const CLEANUP_FAILED = 'Sharing stopped because a temporary camera image could not be removed. Close the app and contact your invigilator.';

export class PhoneSession {
  constructor(){this.generation=0;this.controller=null;this.cleanupFailed=false;}
  start({apiBase,credential,cameraRef,onStatus,onTerminal}){
    this.stop();
    this.onCleanupFailure=onTerminal;
    if(this.cleanupFailed){onTerminal(CLEANUP_FAILED);return;}
    const generation=this.generation;
    const current=()=>generation===this.generation;
    const headers={'content-type':'application/json','authorization':`Bearer ${credential.refresh_token}`,'x-device-credential-id':credential.device_credential_id};
    const loop=async()=>{
      if(!current())return;
      let original;let prepared;let requestTimeout;
      const timedRequest = (url, init) => {
        const controller = new AbortController();
        this.controller = controller;
        requestTimeout = setTimeout(() => controller.abort(), 15000);
        this.requestTimeout = requestTimeout;
        return fetch(url, {...init, signal:controller.signal});
      };
      try{
        const statusResponse=await timedRequest(`${apiBase}/api/v1/sessions/${encodeURIComponent(credential.session_id)}/phone-status`,{headers});
        const status=await statusResponse.json().catch(()=>({}));
        clearTimeout(requestTimeout);
        if(!current())return;
        if([401,403,404].includes(statusResponse.status)){this.stop();onTerminal('Your pairing is no longer authorized. Sharing stopped. Ask your invigilator for a new code.');return;}
        if(!statusResponse.ok)throw new Error('The exam status could not be verified. Camera sharing is paused.');
        if(status.desired==='ENDED'||status.observed==='ENDED'){this.stop();onTerminal('Your exam session has ended. Camera sharing has stopped.');return;}
        if(status.may_capture!==true||status.camera_enabled!==true){
          const message = status.camera_enabled === false ? 'Your exam policy has camera sharing turned off.'
            : status.desired === 'PAUSED' || status.observed === 'PAUSED' ? 'Your exam is paused. Camera sharing is off.'
            : status.storage_configured === false ? 'Evidence storage is unavailable. Camera sharing is off.'
            : status.laptop_ready === false ? 'Waiting for your laptop to reconnect and pass its camera checks.'
            : 'Waiting for your invigilator to start the exam. Camera sharing is off.';
          onStatus({state:'waiting',captureAllowed:false,message});return;
        }
        onStatus({state:'starting',captureAllowed:true});
        if(!NativeModules.EvidenceImage?.prepareImage){this.stop();onTerminal('This device build cannot prepare secure snapshots. Camera sharing is off. Ask your invigilator for a supported build.');return;}
        if(!cameraRef.current){onStatus({state:'starting',captureAllowed:true});return;}
        const capture=await cameraRef.current.capture({});
        original=capture?.uri?.replace('file://','');
        if(!original)throw new Error('The camera could not capture an image.');
        if(!current())return;
        const image=await NativeModules.EvidenceImage.prepareImage(original);
        prepared=image.path;
        if(!current())return;
        const stat=await RNFS.stat(prepared);
        if(Number(stat.size)>300000)throw new Error('The camera snapshot is too large. Ask your invigilator for help.');
        const sha256=await RNFS.hash(prepared,'sha256');
        const data_base64=await RNFS.readFile(prepared,'base64');
        if(!current())return;
        const response=await timedRequest(`${apiBase}/api/v1/sessions/${encodeURIComponent(credential.session_id)}/phone-snapshots`,{method:'POST',headers,body:JSON.stringify({content_type:'image/jpeg',sha256,data_base64})});
        const body=await response.json().catch(()=>({}));
        clearTimeout(requestTimeout);
        if(!current())return;
        if([401,403].includes(response.status)){
          this.stop();onTerminal('Your phone pairing expired or was revoked. Camera sharing has stopped. Ask your invigilator for a new code.');return;
        }
        if(response.status===409){onStatus({state:'waiting',captureAllowed:false,message:'Your exam state changed. Camera sharing is paused while the state is checked.'});return;}
        if(response.status!==201||body.stored!==true||!body.asset_id){
          const message=response.status===503?'The exam server cannot store snapshots. Waiting to retry.':response.status===429?'The server requested a slower upload. Waiting to retry.':response.status===413?'The snapshot was rejected as too large. Contact your invigilator.':'The snapshot was not accepted. Waiting to retry.';
          onStatus({state:'unavailable',captureAllowed:false,message});
        }else onStatus({state:'stored',captureAllowed:true,receivedAt:body.received_at,assetId:body.asset_id});
      }catch(error){if(current())onStatus({state:'unavailable',captureAllowed:false,message:error.name==='AbortError'?'The connection timed out. Camera sharing is paused.':error.message||'The snapshot could not be sent. Camera sharing is paused.'});}
      finally{
        clearTimeout(requestTimeout);
        let cleanupFailed = false;
        for(const file of new Set([original,prepared].filter(Boolean))){
          try{await RNFS.unlink(file);}catch(_){cleanupFailed = true;}
        }
        if(cleanupFailed && !this.cleanupFailed){
          this.cleanupFailed = true;
          this.stop();
          this.onCleanupFailure(CLEANUP_FAILED);
        }
        if(current())this.timer=setTimeout(loop,5000);
      }
    };
    onStatus({state:'starting'});this.timer=setTimeout(loop,700);
  }
  stop(){this.generation++;clearTimeout(this.timer);clearTimeout(this.requestTimeout);this.controller?.abort();this.controller=null;}
}
export default new PhoneSession();
