#!/usr/bin/env node
/**
 * Generates a PBKDF2-SHA256 passphrase hash compatible with Figuring's Cloudflare Worker auth:
 *   pbkdf2:sha256:100000:<saltHex>:<hashHex>
 *
 * Usage:
 *   node apps/web/worker/hash-passphrase.mjs "your-strong-passphrase"
 *   FIGURING_PASSPHRASE="your-strong-passphrase" node apps/web/worker/hash-passphrase.mjs
 *   printf '%s' "your-strong-passphrase" | node apps/web/worker/hash-passphrase.mjs
 */

import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';

const ITERATIONS = 100_000;
const KEY_LEN = 32;

function readPassphrase() {
  if (process.argv[2] && process.argv[2].length > 0) {
    return process.argv[2];
  }
  if (process.env.FIGURING_PASSPHRASE && process.env.FIGURING_PASSPHRASE.length > 0) {
    return process.env.FIGURING_PASSPHRASE;
  }
  if (!process.stdin.isTTY) {
    return fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  }
  return '';
}

const passphrase = readPassphrase();
if (!passphrase) {
  console.error('Usage: node apps/web/worker/hash-passphrase.mjs "<passphrase>"');
  console.error('   or: FIGURING_PASSPHRASE="<passphrase>" node apps/web/worker/hash-passphrase.mjs');
  process.exit(1);
}

const saltHex = process.env.FIGURING_SALT_HEX || randomBytes(16).toString('hex');
const salt = Buffer.from(saltHex, 'hex');
if (salt.length < 8) {
  console.error('FIGURING_SALT_HEX must be valid hex of at least 8 bytes.');
  process.exit(1);
}

const derived = pbkdf2Sync(passphrase, salt, ITERATIONS, KEY_LEN, 'sha256');
process.stdout.write(`pbkdf2:sha256:${ITERATIONS}:${salt.toString('hex')}:${derived.toString('hex')}\n`);
