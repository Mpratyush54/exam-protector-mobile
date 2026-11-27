import React,{useEffect,useState} from 'react';
import {Text,View,StyleSheet} from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import {Wifi} from 'lucide-react-native';
import {theme as t} from '../theme';
export default function NetworkStatus(){
  const [network,setNetwork]=useState(null);
  useEffect(()=>NetInfo.addEventListener(setNetwork),[]);
  return <View style={s.row}><Wifi size={19} color={t.blue}/><Text style={s.label}>Network</Text><Text accessibilityLiveRegion="polite" style={s.value}>{!network?'Checking…':network.isConnected===false?'Offline':network.isConnected===null?'Unknown':network.type==='wifi'?'Wi-Fi connected':network.type==='cellular'?'Mobile data':network.type==='ethernet'?'Ethernet':'Connected'}</Text></View>;
}
const s=StyleSheet.create({row:{paddingVertical:14,flexDirection:'row',alignItems:'center',gap:12,borderBottomColor:t.border,borderBottomWidth:1},label:{color:t.text,fontSize:13,flex:1},value:{color:t.muted,fontSize:12}});
