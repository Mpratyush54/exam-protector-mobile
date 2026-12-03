import React, {useEffect, useState} from 'react';
import NetInfo from '@react-native-community/netinfo';
import {Wifi} from 'lucide-react-native';
import {Chip, Row} from './ui';
import {useTheme} from '../theme';

export function networkSummary(network) {
  if (!network) return {tone: 'neutral', label: 'Checking…'};
  if (network.isConnected === false) return {tone: 'error', label: 'Offline'};
  if (network.isConnected === null) return {tone: 'neutral', label: 'Unknown'};
  const label = network.type === 'wifi' ? 'Wi-Fi' : network.type === 'cellular' ? 'Mobile data' : network.type === 'ethernet' ? 'Ethernet' : 'Online';
  return {tone: 'ok', label};
}

export default function NetworkStatus() {
  const t = useTheme();
  const [network, setNetwork] = useState(null);
  useEffect(() => NetInfo.addEventListener(setNetwork), []);
  const {tone, label} = networkSummary(network);
  return <Row icon={Wifi} iconColor={t.icon.purple} title="Network" accessibilityLabel={`Network, ${label}`} accessory={<Chip tone={tone} label={label}/>}/>;
}
