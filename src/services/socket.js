/* Each proxy closes over its socket: old callbacks cannot affect a replacement. */
let current = null;
function normalizeAddress(address, allowInsecure = false) {
  const value = String(address || '').trim();
  if (!value) throw new Error('Enter your laptop server address.');
  const explicitScheme = value.includes('://');
  const url = new URL(explicitScheme ? value : `ws://${value}`);
  if (!explicitScheme && !url.port) url.port = '5000';
  if (!['ws:', 'wss:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash || url.search) throw new Error('Enter a WebSocket address without credentials or query parameters.');
  if (url.protocol === 'ws:' && !allowInsecure) throw new Error('A secure wss:// connection is required.');
  return url.toString();
}
function connectSocket(address, options = {}) {
  const url = normalizeAddress(address, options.allowInsecure === true);
  disconnectSocket();
  const native = new WebSocket(url);
  const handlers = new Map();
  let timeout;
  const emit = (event, value) => (handlers.get(event) || []).forEach(fn => fn(value));
  const proxy = {
    on(event, fn) { handlers.set(event, [...(handlers.get(event) || []), fn]); return proxy; },
    destroy() { clearTimeout(timeout); native.close(); },
    send(data) { if (native.readyState !== 1) return false; native.send(data); return true; },
    write(data) { return proxy.send(data); },
    get readyState() { return native.readyState; },
    get bufferedAmount() { return native.bufferedAmount || 0; },
  };
  native.onopen = () => { clearTimeout(timeout); emit('connect'); };
  native.onclose = event => { clearTimeout(timeout); if (current === proxy) current = null; emit('close', event); };
  native.onerror = () => emit('error', new Error('Connection failed. Check the server address and network.'));
  native.onmessage = event => emit('data', event.data);
  timeout = setTimeout(() => { emit('error', new Error('Connection timed out after 12 seconds.')); native.close(); }, 12000);
  current = proxy;
  return proxy;
}
function disconnectSocket() { const previous = current; current = null; if (previous) previous.destroy(); }
function sendTcpMessage(type, data) { return current ? current.send(JSON.stringify({type, data})) : false; }
function getSocket() { return current; }
module.exports = {normalizeAddress, connectSocket, disconnectSocket, sendTcpMessage, getSocket};
