/**
 * Print fresh secrets for a hosted DevSync Cloud, as environment variables to paste into the host's settings
 * (Render, Fly, ...). Hosts with a disk that is wiped on restart need them: otherwise the cloud makes new ones on every
 * start and everyone is signed out. Run it on your own machine and keep the output secret.
 */
import { randomBytes } from 'node:crypto';
import { generateSigningKeyPair } from '@devsync/crypto';

const k = generateSigningKeyPair();
process.stdout.write([
  `DEVSYNC_CLOUD_JWT_PRIVATE_KEY=${k.privateKey.toString('base64')}`,
  `DEVSYNC_CLOUD_JWT_PUBLIC_KEY=${k.publicKey}`,
  `DEVSYNC_CLOUD_IP_SALT=${randomBytes(32).toString('base64url')}`,
  '',
].join('\n'));
