import { createInterface } from 'node:readline/promises';
import { database, createUser } from './database.mjs';
import { resetAdministrator } from '../lib/store-sqlite.mjs';

function readPassword(label) {
  process.stdout.write(label);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    function read(chunk) {
      for (const char of chunk.toString()) {
        if (char === '\u0003') { cleanup(); reject(new Error('Cancelled')); return; }
        if (char === '\r' || char === '\n') { cleanup(); resolve(value); return; }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    }
    function cleanup() { process.stdin.off('data', read); process.stdin.setRawMode(false); process.stdin.pause(); process.stdout.write('\n'); }
    process.stdin.on('data', read);
  });
}

let prompt, db, prisma;
try {
  if (!process.stdin.isTTY) throw new Error('Run this command in an interactive terminal.');
  const reset = process.argv.includes('--reset');
  const hosted = process.argv.includes('--hosted');
  if (hosted) {
    if (!reset) throw new Error('Use --hosted together with --reset.');
    if (!process.env.DATABASE_URL) throw new Error('Load the hosted database settings with --env-file=.env.');
    const { PrismaClient } = await import('@prisma/client');
    prisma = new PrismaClient();
    const configuration = new URL(process.env.DATABASE_URL);
    const poolerProject = /^postgres\.(\w+)$/.exec(configuration.username)?.[1];
    console.log(`Resetting the hosted administrator in ${poolerProject || configuration.hostname}.`);
  }
  prompt = createInterface({ input: process.stdin, output: process.stdout });
  const name = reset ? undefined : await prompt.question('Administrator name: ');
  const email = (await prompt.question(reset ? 'New administrator sign-in email: ' : 'Email: ')).trim();
  prompt.close();
  const password = await readPassword(reset ? 'New password (6–256 characters, hidden): ' : 'Password (6–256 characters, hidden): ');
  if (reset && password !== await readPassword('Confirm new password (hidden): ')) throw new Error('The passwords do not match.');
  let user;
  if (hosted) {
    const { resetHostedAdministrator } = await import('../lib/store-prisma.mjs');
    user = await resetHostedAdministrator(prisma, { email, password });
  } else {
    db = database();
    user = reset ? resetAdministrator(db, { email, password }) : createUser(db, { name, email, password, role: 'admin' });
  }
  console.log(reset ? `Administrator sign-in updated for ${user.email}. Previous admin sessions were signed out.` : `Administrator created: ${user.email}`);
} catch (error) {
  // Prisma diagnostics can include database configuration. Keep terminal output minimal.
  console.error(prisma && !error.status ? `Hosted reset failed (${error.code || error.errorCode || error.name}).` : error.message);
  process.exitCode = 1;
} finally { prompt?.close(); db?.close(); await prisma?.$disconnect(); }
