#!/usr/bin/env node
// Development only: mint LiveKit tokens for the Media self-test against a local
// `livekit-server --dev` (key devkey, secret "secret"). No dependencies.
//   node mint-token.mjs publish   -> phone token, same grants as the exam server's
//                                     phone token (publish-only, camera source)
//   node mint-token.mjs subscribe -> hidden subscribe-only token for subscribe.py
// Options via env: LIVEKIT_API_KEY, LIVEKIT_API_SECRET, ROOM (default exam-test), TTL_S (600).
import {createHmac, randomBytes} from 'node:crypto';

const key = process.env.LIVEKIT_API_KEY || 'devkey';
const secret = process.env.LIVEKIT_API_SECRET || 'secret';
const room = process.env.ROOM || 'exam-test';
const ttl = Number(process.env.TTL_S || 600);
const kind = process.argv[2] || 'publish';
const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

const now = Math.floor(Date.now() / 1000);
const identity = kind === 'publish' ? 'self-test:phone' : `self-test:viewer:${randomBytes(3).toString('hex')}`;
const video = kind === 'publish'
  ? {room, roomJoin: true, canPublish: true, canSubscribe: false, canPublishData: false, canUpdateOwnMetadata: false, canPublishSources: ['camera']}
  : {room, roomJoin: true, canPublish: false, canSubscribe: true, canPublishData: false, hidden: true};
const claims = {iss: key, sub: identity, jti: `${identity}:${randomBytes(6).toString('hex')}`, nbf: now - 5, iat: now, exp: now + ttl, video};
const head = b64({alg: 'HS256', typ: 'JWT'});
const body = b64(claims);
process.stdout.write(`${head}.${body}.${createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')}\n`);
