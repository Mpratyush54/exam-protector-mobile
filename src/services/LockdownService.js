import {accelerometer, gyroscope, magnetometer, SensorTypes, setUpdateIntervalForType} from 'react-native-sensors';
import NetInfo from '@react-native-community/netinfo';
import {sendTcpMessage} from './socket';

// Observation only. This service cannot alter exam policy, change camera view,
// record microphone audio, or initiate an additional unauthenticated transport.
class LockdownService {
  constructor() { this.subscriptions=[]; this.health={}; this.telemetry={}; this.generation=0; }
  startMonitoring({onStatus=()=>{}}={}) {
    this.stopMonitoring();
    const generation=this.generation;
    this.health={accelerometer:'starting',gyroscope:'starting',magnetometer:'starting'};
    this.telemetry={};
    const publish=()=>onStatus({...this.health});
    for(const [name,source,key] of [['accelerometer',accelerometer,'acc'],['gyroscope',gyroscope,'gyro'],['magnetometer',magnetometer,'mag']]) {
      try {
        setUpdateIntervalForType(SensorTypes[name],500);
        this.subscriptions.push(source.subscribe({
          next:({x,y,z})=>{
            if(generation!==this.generation)return;
            this.telemetry[key]={x,y,z};
            if(this.health[name]!=='live'){this.health[name]='live';publish();}
          },
          error:()=>{if(generation===this.generation){this.health[name]='unavailable';publish();}},
        }));
      }catch(_){this.health[name]='unavailable';}
    }
    this.networkUnsubscribe=NetInfo.addEventListener(state=>{
      if(generation===this.generation)this.telemetry.networkState={type:state.type,isConnected:state.isConnected};
    });
    this.packetInterval=setInterval(()=>{
      if(generation!==this.generation)return;
      sendTcpMessage('TELEMETRY',{...this.telemetry,sensor_status:this.health,timestamp:Date.now()});
    },1000);
    this.readinessTimeout=setTimeout(()=>{
      if(generation!==this.generation)return;
      for(const name of Object.keys(this.health))if(this.health[name]==='starting')this.health[name]='unavailable';
      publish();
    },8000);
    publish();
  }
  stopMonitoring(){
    this.generation++;
    this.subscriptions.forEach(s=>s?.unsubscribe());this.subscriptions=[];
    if(this.packetInterval)clearInterval(this.packetInterval);
    if(this.readinessTimeout)clearTimeout(this.readinessTimeout);
    this.networkUnsubscribe?.();
    this.packetInterval=null;this.readinessTimeout=null;this.networkUnsubscribe=null;
    this.telemetry={};this.health={};
  }
}
export const lockdownService=new LockdownService();
